const {
  SlashCommandBuilder, AttachmentBuilder, ActionRowBuilder, StringSelectMenuBuilder, StringSelectMenuOptionBuilder, MessageFlags,
} = require('discord.js');
const fs = require('fs');
const path = require('path');
const { firstLine } = require('../engagementLog');

const LIBRARY_DIR = path.join(__dirname, '..', 'library');

// Formats a book may be offered in, in the order we fall back to them.
const FORMATS = {
  pdf: { label: 'PDF', ext: '.pdf' },
  epub: { label: 'EPUB', ext: '.epub' },
  txt: { label: 'plain text', ext: '.txt' },
};
const DEFAULT_FORMAT = 'pdf';
// Discord's default upload ceiling for bots in unboosted servers.
const DEFAULT_UPLOAD_LIMIT = 10 * 1024 * 1024;

// Discord's limits: at most 25 autocomplete choices or select-menu options, each name, label and value at most 100 characters.
const MAX_CHOICES = 25;
const MAX_CHOICE_CHARS = 100;
const MAX_TITLE_INPUT = 100;    // the longest title is 60 characters, so a title picked from the suggestions always fits
const MAX_LISTED = 12;          // titles written out in the "several volumes" reply (the menu offers up to MAX_CHOICES)

// The menu that lets the person who asked pick one of several matching books. Its custom id is
// `library:v1:pick:<format>:<their user id>`: the version lets a later change of shape refuse old menus cleanly.
const COMPONENT_PREFIX = 'library:v1:';
const PICK_ID = `${COMPONENT_PREFIX}pick`;
// How long the menu may be used. Inside the 15 minutes an interaction's token lasts, so that the original
// reply can still be edited to take the menu away when the time is up.
const PICK_TTL_MS = 10 * 60_000;

const TEXT = {
  listHeader: 'Here are all of the titles on my shelves. Each comes as a PDF, an EPUB or plain text: '
    + 'ask for one with `/library` and its `title` (I suggest titles as you type), and choose a binding with `format`.\n\n',
  notFound: 'My deepest apologies, but I could not find the title you requested. Start typing in the `title` option and '
    + 'I will suggest what I have, or run `/library` on its own to see my full collection.',
  several: 'Several volumes answer to that description, and I cannot hand you all of them at once:',
  choose: 'Choose one from the menu below, or name it a little more exactly.',
  chooseFirst: (shown) => `The menu below holds the first ${shown}; or pray name the one you want a little more exactly.`,
  placeholder: 'Choose a volume',
  notYours: 'That menu was laid out for whoever asked for it. Run `/library` yourself and I will fetch you a copy of your own.',
  stale: 'This list has been put away, since it waited a while. Run `/library` again and I will lay it out afresh.',
  alreadyComing: 'That volume is already on its way.',
  gone: 'I can no longer find that volume on my shelves. Run `/library` on its own to see what I have.',
  unknownControl: 'I do not recognise that control any longer. Run `/library` again, if you would.',
  tooHeavy: (title) => `I have ${title} on my shelves, but every binding of it is too heavy for this room to carry.`,
  delivered: (title, note) => `Here is your requested copy of ${title}${note}!`,
  slipped: 'Alas, the volume slipped from my hands on the way to you. Pray try again in a moment.',
  allChoice: 'all - every title on my shelves',
};

/** Lower-case and strip punctuation so "whats wrong" matches "Whats_Wrong_With_The_World". */
function normalize(s) {
  return s.toLowerCase().replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Read the library directory: one sub-folder per book, each holding the book in one or more formats.
 * @returns {{folder:string, title:string, key:string, files:Object<string,string>}[]} sorted by title
 */
function loadLibrary(dir = LIBRARY_DIR) {
  const books = [];
  for (const folder of fs.readdirSync(dir)) {
    const full = path.join(dir, folder);
    if (!fs.statSync(full).isDirectory()) continue;
    const files = {};
    for (const f of fs.readdirSync(full)) {
      const ext = path.extname(f).toLowerCase();
      const fmt = Object.keys(FORMATS).find((k) => FORMATS[k].ext === ext);
      if (fmt && !files[fmt]) files[fmt] = path.join(full, f);
    }
    if (Object.keys(files).length === 0) continue;
    const title = folder.replace(/_/g, ' ');
    books.push({ folder, title, key: normalize(title), files });
  }
  return books.sort((a, b) => a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }));
}

/**
 * Find the books a search term refers to. An exact (normalised) title wins outright;
 * otherwise every title containing all of the words in the term is returned.
 */
function findMatches(books, term) {
  const q = normalize(term);
  if (!q) return [];
  const exact = books.filter((b) => b.key === q);
  if (exact.length) return exact;
  const words = q.split(' ');
  return books.filter((b) => words.every((w) => b.key.includes(w)));
}

/** The requested format if the book has it, otherwise the nearest alternative (never nothing). */
function pickFile(book, wanted, sizeLimit = DEFAULT_UPLOAD_LIMIT) {
  const order = [wanted, ...Object.keys(FORMATS).filter((f) => f !== wanted)];
  const tooBig = [];
  for (const fmt of order) {
    const file = book.files[fmt];
    if (!file) continue;
    if (fs.statSync(file).size > sizeLimit) { tooBig.push(fmt); continue; }
    return { fmt, file, substituted: fmt !== wanted };
  }
  return { fmt: null, file: null, substituted: false, tooBig };
}

const listBooks = (books) => books.map((b, i) => `${i + 1}: ${b.title}`);

// Discord caps a message at 2000 characters; split long listings on line boundaries.
function chunkLines(header, lines, max = 1900) {
  const chunks = [];
  let cur = header;
  for (const line of lines) {
    if ((cur + line + '\n').length > max) { chunks.push(cur.trimEnd()); cur = ''; }
    cur += line + '\n';
  }
  if (cur.trim()) chunks.push(cur.trimEnd());
  return chunks;
}

/** A known format, or the default: a custom id or an option is never trusted to name one. */
const formatOr = (fmt) => (Object.hasOwn(FORMATS, fmt) ? fmt : DEFAULT_FORMAT);

/** What the title option suggests as the person types: "all" while it could be what they mean, then the matching titles. */
function suggestions(books, typed) {
  const q = normalize(String(typed ?? ''));
  const choices = [];
  if (!q || 'all'.startsWith(q)) choices.push({ name: TEXT.allChoice, value: 'all' });
  for (const book of q ? findMatches(books, q) : books) {
    if (choices.length >= MAX_CHOICES) break;
    if (book.title.length > MAX_CHOICE_CHARS) continue;   // could not be sent back as a value
    choices.push({ name: book.title, value: book.title });
  }
  return choices;
}

/** The bindings a book has, for the menu: "PDF, EPUB, plain text". */
const bindingsOf = (book) => Object.keys(FORMATS).filter((f) => book.files[f]).map((f) => FORMATS[f].label).join(', ');

/** The menu of matching books, for the person who asked (their id is in its custom id). */
function pickerRow(matches, wanted, userId) {
  const options = matches
    .filter((b) => b.folder.length <= MAX_CHOICE_CHARS)
    .slice(0, MAX_CHOICES)
    .map((b) => new StringSelectMenuOptionBuilder()
      .setLabel(b.title.slice(0, MAX_CHOICE_CHARS))
      .setValue(b.folder)
      .setDescription(bindingsOf(b).slice(0, MAX_CHOICE_CHARS)));
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`${PICK_ID}:${wanted}:${userId}`)
    .setPlaceholder(TEXT.placeholder)
    .addOptions(options);
  return new ActionRowBuilder().addComponents(menu);
}

/** The reply that names the matching books and offers the menu. */
function severalReply(matches, wanted, userId) {
  const listed = matches.slice(0, MAX_LISTED).map((b) => `- ${b.title}`).join('\n');
  const more = matches.length > MAX_LISTED ? `\n...and ${matches.length - MAX_LISTED} more.` : '';
  const offered = Math.min(matches.length, MAX_CHOICES);
  const ask = matches.length > MAX_CHOICES ? TEXT.chooseFirst(offered) : TEXT.choose;
  return {
    content: `${TEXT.several}\n\n${listed}${more}\n\n${ask}`,
    components: [pickerRow(matches, wanted, userId)],
  };
}

/** An answer only the person who pressed sees. */
const privately = (content) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });

/** The reply that hands over a book, or says why it cannot. */
function deliveryReply(book, wanted, sizeLimit) {
  const choice = pickFile(book, wanted, sizeLimit);
  if (!choice.file) return { content: TEXT.tooHeavy(book.title) };
  const note = choice.substituted
    ? ` (I have no ${FORMATS[wanted].label} binding of it, so here is the ${FORMATS[choice.fmt].label} instead)`
    : ` (${FORMATS[choice.fmt].label})`;
  return { content: TEXT.delivered(book.title, note), files: [new AttachmentBuilder(choice.file)] };
}

/** Sends the book by editing the reply. A failure is logged as one line (a Discord error's url holds the interaction's token). */
async function deliver(interaction, book, wanted, extra = {}) {
  const reply = deliveryReply(book, wanted, interaction.attachmentSizeLimit || DEFAULT_UPLOAD_LIMIT);
  try {
    await interaction.editReply({ ...reply, ...extra });
  } catch (err) {
    console.error('[Library] A book could not be sent:', firstLine(err));
    await interaction.editReply({ content: TEXT.slipped, ...extra }).catch(() => { });
  }
}

let cached = null;
const getBooks = () => (cached || (cached = loadLibrary()));

// This command deliberately keeps its OWN press and expiry state machine (the code below), apart from commandReply.js's controls:
//   - its reply is public and the press is slow: handleComponent must deferUpdate, and claim the menu before it, ahead of an
//     upload that can take a while, which commandReply's press wrapper (it answers by changing the message at once) does not do;
//   - its custom ids are laid out differently: `library:v1:pick:<format>:<user id>`, with the user id LAST, where commandReply's
//     are `<command>:v1:<action>:<user id>[:<more>]`. chester.js reads only the command name from either (commandReply.componentCommand).
// Moving it onto commandReply's controls is a follow-up, and would change its ids, so the menus already out would be refused once.
//
// The menus that are open or were used, by message id: `taken` stops a double click sending the book twice,
// `expiries` holds the timer that takes an unused menu away. Both are forgotten once a menu could no longer be used.
const taken = new Set();
const expiries = new Map();

function claim(key) {
  taken.add(key);
  clearTimeout(expiries.get(key));
  expiries.delete(key);
  setTimeout(() => taken.delete(key), PICK_TTL_MS).unref?.();
}

/** When the menu's time is up and nobody has used it (claim clears the timer), take it away (the original reply's token is still good). */
function scheduleExpiry(interaction, key) {
  const timer = setTimeout(() => {
    expiries.delete(key);   // (a menu that was used had its timer cleared by claim)
    interaction.editReply({ content: TEXT.stale, components: [] })
      .catch((err) => console.error('[Library] An old menu could not be put away:', firstLine(err)));
  }, PICK_TTL_MS);
  timer.unref?.();
  expiries.set(key, timer);
}

/**
 * Someone used the menu of matching books. Only the person who asked may, only while it is fresh, and only once.
 * The interaction is always answered at once (deferUpdate before the upload, which can take a while).
 */
async function handleComponent(interaction, { now = Date.now } = {}) {
  const [, , action, fmt, ownerId] = String(interaction.customId ?? '').split(':');
  if (action !== 'pick' || !ownerId || !interaction.isStringSelectMenu?.()) return interaction.reply(privately(TEXT.unknownControl));
  if (interaction.user?.id !== ownerId) return interaction.reply(privately(TEXT.notYours));
  const key = interaction.message?.id ?? interaction.id;
  if (taken.has(key)) return interaction.reply(privately(TEXT.alreadyComing));
  const sentAt = interaction.message?.createdTimestamp;
  if (!Number.isFinite(sentAt) || now() - sentAt > PICK_TTL_MS) return interaction.update({ content: TEXT.stale, components: [] });

  const book = getBooks().find((b) => b.folder === interaction.values?.[0]);
  if (!book) return interaction.update({ content: TEXT.gone, components: [] });
  claim(key);   // before anything is awaited, so a second click that arrives meanwhile is turned away
  try {
    await interaction.deferUpdate();
  } catch (err) {
    taken.delete(key);   // nothing was sent: a later click may try again
    throw err;
  }
  return deliver(interaction, book, formatOr(fmt), { components: [] });
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('library')
    .setDescription('Borrow one of Chesterton\'s books as a file, or see every title on my shelves.')
    .addStringOption((option) =>
      option.setName('title')
        .setDescription('The book you want (I suggest titles as you type), or "all" for the full list.')
        .setMaxLength(MAX_TITLE_INPUT)
        .setAutocomplete(true))
    .addStringOption((option) =>
      option.setName('format')
        .setDescription('The binding you prefer: PDF (the default), EPUB for e-readers, or plain text.')
        .addChoices(
          { name: 'PDF - typeset book', value: 'pdf' },
          { name: 'EPUB - for e-readers', value: 'epub' },
          { name: 'Plain text', value: 'txt' },
        )),

  async execute(interaction) {
    const books = getBooks();
    const title = (interaction.options.getString('title') ?? 'all').trim();
    const wanted = formatOr(interaction.options.getString('format') ?? DEFAULT_FORMAT);

    if (title.toLowerCase() === 'all') {
      const [first, ...rest] = chunkLines(TEXT.listHeader, listBooks(books));
      await interaction.reply(first);
      for (const more of rest) await interaction.followUp(more);
      return;
    }

    await interaction.deferReply();
    const matches = findMatches(books, title);

    if (matches.length === 0) {
      await interaction.editReply(TEXT.notFound);
      return;
    }
    if (matches.length > 1) {
      const sent = await interaction.editReply(severalReply(matches, wanted, interaction.user.id));
      scheduleExpiry(interaction, sent?.id ?? interaction.id);
      return;
    }
    await deliver(interaction, matches[0], wanted);
  },

  /** The title option's suggestions. Answered at once: it is all in memory after the first look at the shelves. */
  async autocomplete(interaction) {
    const focused = interaction.options.getFocused(true);
    return interaction.respond(focused?.name === 'title' ? suggestions(getBooks(), focused.value) : []);
  },

  handleComponent,
  COMPONENT_PREFIX,

  // exported for tests
  _internal: {
    normalize, loadLibrary, findMatches, pickFile, chunkLines, listBooks, suggestions, pickerRow, FORMATS, TEXT,
    PICK_ID, PICK_TTL_MS, MAX_CHOICES, MAX_CHOICE_CHARS, MAX_TITLE_INPUT, MAX_LISTED,
  },
};
