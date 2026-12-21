'use strict';

const { buildChatPrompt, humanizeIds, readableText, displayNameOf, newNameBook, MAX_MEMBER_FETCHES } = require('../chatContext');

const BOT_ID = '1085593590882893886';
const ALEX_ID = '200000000000000001';
const BEA_ID = '200000000000000002';
const CAL_ID = '200000000000000003';

const SNOWFLAKE = /\d{17,20}/;

const user = (id, username, globalName = null, extra = {}) => ({
  id, username, globalName, displayName: globalName ?? username, bot: false, ...extra,
});
const member = (displayName) => ({ displayName });
const collection = (entries) => new Map(entries);

/** A guild whose member cache holds `cached` ({id: displayName}) and whose REST fetch knows `fetchable`. */
function makeGuild({ cached = {}, fetchable = {}, botNick = 'Chester' } = {}) {
  const cache = new Map(Object.entries(cached).map(([id, n]) => [id, member(n)]));
  return {
    members: {
      cache,
      me: member(botNick),
      fetch: jest.fn(async (id) => {
        if (!(id in fetchable)) throw new Error('Unknown Member');
        const m = member(fetchable[id]);
        cache.set(id, m);
        return m;
      }),
    },
    roles: { cache: new Map([['300000000000000001', { name: 'Scholars' }]]) },
    channels: { cache: new Map([['400000000000000001', { name: 'bot-playground' }]]) },
  };
}

function makeChannel(guild) {
  return {
    type: 0,
    guild,
    client: { users: { cache: new Map() }, channels: { cache: guild?.channels?.cache ?? new Map() } },
  };
}

/** A fake discord.js Message. */
function msg(guild, author, content, { memberName, mentions = [], webhookId = null } = {}) {
  return {
    guild,
    channel: makeChannel(guild),
    author,
    member: memberName ? member(memberName) : null,
    content,
    webhookId,
    mentions: {
      users: collection(mentions.map((u) => [u.id, u])),
      members: collection([]),
    },
  };
}

const botUser = user(BOT_ID, 'Chester', null, { bot: true });
const alex = user(ALEX_ID, 'alex_egbert', 'Alex Egbert');
const bea = user(BEA_ID, 'bea_99', 'Bea');
const cal = user(CAL_ID, 'cal', null);

describe('the caller is named, not numbered', () => {
  test("uses the caller's server nickname, not their account name", async () => {
    const guild = makeGuild();
    const m = msg(guild, alex, `<@${BOT_ID}> I just upgraded your library!`, { memberName: 'Alexander the Great' });
    const { promptLines, callerName } = await buildChatPrompt(m, [], botUser);
    expect(callerName).toBe('Alexander the Great');
    expect(promptLines[0]).toBe('Alexander the Great: I just upgraded your library!');
  });

  test("Chester's own mention is removed, so it cannot be mistaken for the speaker", async () => {
    const guild = makeGuild();
    const m = msg(guild, alex, `<@${BOT_ID}> hello <@!${BOT_ID}>there`, { memberName: 'Alex' });
    const { promptLines } = await buildChatPrompt(m, [], botUser);
    expect(promptLines[0]).toBe('Alex: hello there');
    expect(promptLines[0]).not.toMatch(SNOWFLAKE);
  });

  test('falls back to the global display name, then the username, when there is no nickname', async () => {
    const guild = makeGuild();   // fetch fails for everyone
    const a = await buildChatPrompt(msg(guild, alex, `<@${BOT_ID}> hi`), [], botUser);
    expect(a.callerName).toBe('Alex Egbert');
    const c = await buildChatPrompt(msg(guild, user(CAL_ID, 'cal_the_user'), `<@${BOT_ID}> hi`), [], botUser);
    expect(c.callerName).toBe('cal_the_user');
  });

  test('fetches the nickname from the server when the member is not cached', async () => {
    const guild = makeGuild({ fetchable: { [ALEX_ID]: 'Alex (server nick)' } });
    const { callerName } = await buildChatPrompt(msg(guild, alex, `<@${BOT_ID}> hi`), [], botUser);
    expect(callerName).toBe('Alex (server nick)');
    expect(guild.members.fetch).toHaveBeenCalledWith(ALEX_ID);
  });

  test('a bare mention still produces a sensible line for the caller', async () => {
    const guild = makeGuild();
    const { promptLines } = await buildChatPrompt(msg(guild, alex, `<@${BOT_ID}>`, { memberName: 'Alex' }), [], botUser);
    expect(promptLines[0]).toBe('Alex: (no message, only a mention of you)');
  });
});

describe('other people mentioned in a message', () => {
  test('are shown by their server nickname', async () => {
    const guild = makeGuild({ cached: { [BEA_ID]: 'Beatrice' } });
    const m = msg(guild, alex, `<@${BOT_ID}> what does <@${BEA_ID}> think?`, { memberName: 'Alex', mentions: [bea] });
    const { promptLines } = await buildChatPrompt(m, [], botUser);
    expect(promptLines[0]).toBe('Alex: what does @Beatrice think?');
  });

  test('uncached mentioned users are fetched, including the <@!id> nickname form', async () => {
    const guild = makeGuild({ fetchable: { [BEA_ID]: 'Beatrice' } });
    const m = msg(guild, alex, `<@${BOT_ID}> ask <@!${BEA_ID}>`, { memberName: 'Alex', mentions: [bea] });
    const { promptLines } = await buildChatPrompt(m, [], botUser);
    expect(promptLines[0]).toBe('Alex: ask @Beatrice');
  });

  test('a mention of someone Discord did not describe becomes @someone, never an id', async () => {
    const guild = makeGuild();
    const m = msg(guild, alex, `<@${BOT_ID}> is <@999999999999999999> here?`, { memberName: 'Alex' });
    const { promptLines } = await buildChatPrompt(m, [], botUser);
    expect(promptLines[0]).toBe('Alex: is @someone here?');
  });

  test('roles, channels and custom emoji are shown by name', async () => {
    const guild = makeGuild();
    const m = msg(guild, alex,
      `<@${BOT_ID}> <@&300000000000000001> meet in <#400000000000000001> <:smile:500000000000000001>`,
      { memberName: 'Alex' });
    const { promptLines } = await buildChatPrompt(m, [], botUser);
    expect(promptLines[0]).toBe('Alex: @Scholars meet in #bot-playground :smile:');
  });

  test('unresolvable roles and channels still never show an id', async () => {
    const guild = makeGuild();
    const m = msg(guild, alex, `<@${BOT_ID}> <@&311111111111111111> <#411111111111111111>`, { memberName: 'Alex' });
    const { promptLines } = await buildChatPrompt(m, [], botUser);
    expect(promptLines[0]).not.toMatch(SNOWFLAKE);
  });
});

describe('the context lines', () => {
  test("label each speaker with their server nickname and keep chronological order", async () => {
    const guild = makeGuild({ cached: { [BEA_ID]: 'Beatrice' } });
    const recent = [
      msg(guild, bea, 'Has anyone read Orthodoxy?'),
      msg(guild, alex, `<@${BOT_ID}> I have`, { memberName: 'Alex' }),
    ];
    const current = msg(guild, alex, `<@${BOT_ID}> I have`, { memberName: 'Alex' });
    const { promptLines } = await buildChatPrompt(current, recent, botUser);
    expect(promptLines).toEqual([
      'Alex: I have',
      'Context: Beatrice: Has anyone read Orthodoxy?',
      'Context: Alex: I have',
    ]);
  });

  test("Chester's own earlier messages are labelled with his server name", async () => {
    const guild = makeGuild({ botNick: 'G.K. Chesterton' });
    const recent = [msg(guild, botUser, 'A paradox, my dear fellow.')];
    const { promptLines } = await buildChatPrompt(msg(guild, alex, `<@${BOT_ID}> hi`, { memberName: 'Alex' }), recent, botUser);
    expect(promptLines[1]).toBe('Context: G.K. Chesterton: A paradox, my dear fellow.');
    expect(guild.members.fetch).not.toHaveBeenCalledWith(BOT_ID);
  });

  test('messages with no text (attachments only) are skipped', async () => {
    const guild = makeGuild();
    const recent = [msg(guild, bea, ''), msg(guild, bea, '   '), msg(guild, bea, 'Real words.')];
    const { promptLines } = await buildChatPrompt(msg(guild, alex, `<@${BOT_ID}> hi`, { memberName: 'Alex' }), recent, botUser);
    expect(promptLines).toHaveLength(2);
    expect(promptLines[1]).toMatch(/Real words\.$/);
  });

  test('each author is fetched at most once, however many messages they sent', async () => {
    const guild = makeGuild({ fetchable: { [BEA_ID]: 'Beatrice' } });
    const recent = Array.from({ length: 6 }, (_, i) => msg(guild, bea, `line ${i}`));
    await buildChatPrompt(msg(guild, alex, `<@${BOT_ID}> hi`, { memberName: 'Alex' }), recent, botUser);
    expect(guild.members.fetch.mock.calls.filter(([id]) => id === BEA_ID)).toHaveLength(1);
  });

  test('member fetches are capped so one mention cannot trigger a burst of REST calls', async () => {
    const guild = makeGuild();
    const strangers = Array.from({ length: MAX_MEMBER_FETCHES + 10 }, (_, i) => user(`6000000000000000${String(i).padStart(2, '0')}`, `stranger${i}`));
    const recent = strangers.map((u) => msg(guild, u, 'hello'));
    const { promptLines } = await buildChatPrompt(msg(guild, alex, `<@${BOT_ID}> hi`, { memberName: 'Alex' }), recent, botUser);
    expect(guild.members.fetch.mock.calls.length).toBeLessThanOrEqual(MAX_MEMBER_FETCHES);
    expect(promptLines.join('\n')).toContain(`Context: stranger${strangers.length - 1}: hello`);   // beyond the cap: still named, from the account name
  });

  test('webhook messages are never looked up as server members', async () => {
    const guild = makeGuild();
    const hook = user('700000000000000001', 'Some Webhook');
    const recent = [msg(guild, hook, 'Deploy finished', { webhookId: '700000000000000009' })];
    const { promptLines } = await buildChatPrompt(msg(guild, alex, `<@${BOT_ID}> hi`, { memberName: 'Alex' }), recent, botUser);
    expect(promptLines[1]).toBe('Context: Some Webhook: Deploy finished');
    expect(guild.members.fetch).not.toHaveBeenCalledWith('700000000000000001');
  });

  test('works in a DM, where there is no server', async () => {
    const dm = { guild: null, channel: { type: 1, client: { users: { cache: new Map() } } }, author: alex, member: null, content: `<@${BOT_ID}> hello`, mentions: { users: new Map() } };
    const { promptLines } = await buildChatPrompt(dm, [], botUser);
    expect(promptLines[0]).toBe('Alex Egbert: hello');
  });

  test('a realistic busy channel never leaks a numeric id to the model', async () => {
    const guild = makeGuild({ cached: { [BEA_ID]: 'Beatrice' }, fetchable: { [CAL_ID]: 'Cal' } });
    const recent = [
      msg(guild, bea, `<@${CAL_ID}> did you see this?`, { mentions: [cal] }),
      msg(guild, cal, `<@${BEA_ID}> yes! <@${BOT_ID}> what do you say?`, { mentions: [bea, botUser] }),
      msg(guild, botUser, `Ah, <@${CAL_ID}>, a good question.`, { mentions: [cal] }),
    ];
    const { promptLines } = await buildChatPrompt(
      msg(guild, cal, `<@${BOT_ID}> and <@${BEA_ID}> too`, { mentions: [botUser, bea] }), recent, botUser);
    expect(promptLines.join('\n')).not.toMatch(SNOWFLAKE);
    expect(promptLines[0]).toBe('Cal: and @Beatrice too');
  });
});

describe('readableText', () => {
  test('collapses the gaps left by a removed mention', async () => {
    const guild = makeGuild();
    const text = await readableText(msg(guild, alex, `hey <@${BOT_ID}>   what is up`), BOT_ID, { names: new Map(), fetches: 0 });
    expect(text).toBe('hey what is up');
  });

  test('a user the caller asks to hide shows as @someone, is never looked up, and is not added to the names; others are named as usual', async () => {
    const guild = makeGuild({ fetchable: { [BEA_ID]: 'Beatrice the Fetchable' } });
    const book = newNameBook();
    const message = msg(guild, alex, `hi <@${BEA_ID}> and <@${ALEX_ID}>`, { mentions: [bea, alex] });
    const text = await readableText(message, BOT_ID, book, { hide: (id) => id === BEA_ID });
    expect(text).toBe('hi @someone and @Alex Egbert');
    expect(guild.members.fetch).not.toHaveBeenCalledWith(BEA_ID);
    expect(book.names.has(BEA_ID)).toBe(false);
    expect(await readableText(message, BOT_ID, newNameBook())).toContain('@Bea');   // and without the option, she is named
  });
});

describe('a name cannot bring back someone who is hidden', () => {
  const sly = (displayName) => user(CAL_ID, 'cal', displayName);

  test('a nickname that is itself the mention of a hidden person does not name them', async () => {
    const guild = makeGuild({ cached: { [BEA_ID]: 'Beatrice the Cached' } });   // discord.js would turn a mention of her into this
    const message = msg(guild, alex, `hello <@${CAL_ID}>`, { mentions: [sly(`<@${BEA_ID}>`)] });
    const text = await readableText(message, BOT_ID, newNameBook(), { hide: (id) => id === BEA_ID });
    expect(text).not.toContain('Beatrice');
    expect(text).not.toContain('<');
    expect(text).toBe(`hello @@${BEA_ID}`);
  });

  test('and the same when the angle brackets are in two pieces, one in the name and one after it', async () => {
    const guild = makeGuild({ cached: { [BEA_ID]: 'Beatrice the Cached' } });
    const message = msg(guild, alex, `hello <@${CAL_ID}>@${BEA_ID}>`, { mentions: [sly('<')] });
    const text = await readableText(message, BOT_ID, newNameBook(), { hide: (id) => id === BEA_ID });
    expect(text).not.toContain('Beatrice');
  });

  test('a name is put in as it is, even one that a replacement string would treat as an instruction', async () => {
    const guild = makeGuild();
    const message = msg(guild, alex, `hello <@${CAL_ID}>`, { mentions: [sly('$&')] });
    expect(await readableText(message, BOT_ID, newNameBook())).toBe('hello @$&');
  });
});

describe('humanizeIds - safety net for the reply', () => {
  const names = new Map([[ALEX_ID, 'Alex'], [BEA_ID, 'Beatrice'], [BOT_ID, 'Chester']]);
  const ctx = { names, botId: BOT_ID, callerName: 'Alex' };

  test('turns known raw ids into names, in either form', () => {
    expect(humanizeIds(`Ah, @${BEA_ID}, and <@${ALEX_ID}>, and <@!${BEA_ID}>.`, ctx))
      .toBe('Ah, @Beatrice, and @Alex, and @Beatrice.');
  });

  test("the model addressing Chester's own id is redirected to the person speaking", () => {
    expect(humanizeIds(`My dear @${BOT_ID}, you tell me that you have upgraded my library.`, ctx))
      .toBe('My dear @Alex, you tell me that you have upgraded my library.');
  });

  test('unknown numbers are left alone - they may be legitimate', () => {
    expect(humanizeIds('The year 1909 and the number 12345678901234567890123.', ctx))
      .toBe('The year 1909 and the number 12345678901234567890123.');
    expect(humanizeIds('Id 999999999999999999 is unknown', ctx)).toBe('Id 999999999999999999 is unknown');
  });

  test('is a no-op without context or for non-strings', () => {
    expect(humanizeIds(`@${ALEX_ID}`)).toBe(`@${ALEX_ID}`);
    expect(humanizeIds(undefined, ctx)).toBeUndefined();
  });
});

describe('a name book that may not fetch (background work)', () => {
  test('starts with its fetch budget spent, so a name nobody has cached is never looked up', async () => {
    const guild = makeGuild({ fetchable: { [BEA_ID]: 'Beatrice the Fetchable' } });
    const book = newNameBook({ canFetch: false });
    expect(book.fetches).toBe(MAX_MEMBER_FETCHES);
    expect(await displayNameOf(guild, bea, null, book)).toBe('Bea');          // her account name, from the user object
    const text = await readableText(msg(guild, alex, `hello <@${BEA_ID}>`, { mentions: [bea] }), BOT_ID, book);
    expect(text).toBe('hello @Bea');
    expect(guild.members.fetch).not.toHaveBeenCalled();
  });

  test('still uses a member that is already cached', async () => {
    const guild = makeGuild({ cached: { [BEA_ID]: 'Beatrice (cached)' } });
    expect(await displayNameOf(guild, bea, null, newNameBook({ canFetch: false }))).toBe('Beatrice (cached)');
    expect(guild.members.fetch).not.toHaveBeenCalled();
  });

  test('the default book is unchanged: it fetches', async () => {
    const guild = makeGuild({ fetchable: { [BEA_ID]: 'Beatrice the Fetchable' } });
    const book = newNameBook();
    expect(book.fetches).toBe(0);
    expect(await displayNameOf(guild, bea, null, book)).toBe('Beatrice the Fetchable');
    expect(guild.members.fetch).toHaveBeenCalledTimes(1);
  });
});
