/**
 * engagementPolicy.js
 *
 * The rules of proactive engagement, with no Discord and no LLM in them:
 *
 *   - what each level lets Chester do, and the rate caps that go with it;
 *   - quiet hours in the server's own time zone;
 *   - whether a channel is eligible (on the allowlist, and not age-restricted);
 *   - the Governor, which remembers recent activity in memory and enforces the caps;
 *   - decide(), which combines all of that into one answer: may he do X here, now?
 *
 * Caps use rolling windows (an hour, 24 hours, and for conversation-starters a few days), so they
 * need no time zone. Nothing here is
 * persisted: after a restart the counters start again from zero, so for a while he may do
 * more than the caps would otherwise allow (every allowance is full again, and every channel
 * is due a look at once). Callers should spread that out rather than rely on these counters
 * across a restart.
 *
 * Everything that cannot be made sense of is a refusal: an unknown level, a channel described
 * only in part, a time that is not a time. When he cannot tell, he stays silent.
 *
 * The numbers are proposals for the first release; adjust them here.
 */

'use strict';

const { isValidTimeZone, isHour, DEFAULT_HOURS } = require('./engagement');
const { MINUTE_MS: MINUTE, HOUR_MS: HOUR, DAY_MS: DAY } = require('./engagementLimits');

/** The behaviours a level can allow. */
const BEHAVIOURS = Object.freeze(['react', 'chime', 'start']);

/**
 * What each level allows. Every rung adds behaviours and loosens the caps:
 *   evalEveryMs              how often an active channel may be looked at (one LLM call)
 *   reactionsPerHour         per channel
 *   chimeCooldownMs          minimum gap between replies in one channel
 *   chimesPerDay             per server, rolling 24 hours (a reply to someone who mentions him is
 *                            not a chime and is not counted)
 *   starterSilenceMs         how long a channel must have been silent before he opens a topic
 *                            (enforced by whoever starts conversations: decide() does not know
 *                            when a channel last had a message)
 *   starterEveryMs           the least time between two conversation-starters in one server,
 *                            whichever channel they are in (a rolling window, so it is also the
 *                            longest the Governor has to remember a starter: see retentionMs)
 *   starterLooksPerDay       how many times a day, per server, he may ask the model whether to
 *                            open a conversation (the usual answer is no, so this is a budget for
 *                            model calls and is higher than the number he may post; enforced by
 *                            the runner)
 */
const RULES = Object.freeze({
  off: Object.freeze({ react: false, chime: false, start: false }),
  quiet: Object.freeze({
    react: true, chime: false, start: false,
    evalEveryMs: 15 * MINUTE, reactionsPerHour: 6,
  }),
  friendly: Object.freeze({
    react: true, chime: true, start: false,
    evalEveryMs: 10 * MINUTE, reactionsPerHour: 8, chimeCooldownMs: 30 * MINUTE, chimesPerDay: 3,
  }),
  lively: Object.freeze({
    react: true, chime: true, start: true,
    evalEveryMs: 5 * MINUTE, reactionsPerHour: 12, chimeCooldownMs: 15 * MINUTE, chimesPerDay: 3,
    starterSilenceMs: 6 * HOUR, starterEveryMs: 3 * DAY, starterLooksPerDay: 12,
  }),
});

/**
 * How long the Governor must remember something: a day, or longer where a level's window is longer.
 * Derived from RULES, so a longer window cannot be set without the Governor remembering that long (it
 * would otherwise forget after a day and allow the next one early).
 */
const longestOf = (field) => Math.max(DAY, ...Object.values(RULES).map((rules) => rules[field] ?? 0));
const STARTER_MEMORY_MS = longestOf('starterEveryMs');
const CHIME_MEMORY_MS = longestOf('chimeCooldownMs');
const EVALUATION_MEMORY_MS = longestOf('evalEveryMs');
const retentionMs = (kind) => {
  if (kind === 'start') return STARTER_MEMORY_MS;
  return kind === 'chime' ? CHIME_MEMORY_MS : DAY;
};

/** One line per level, for /engage and the docs. */
const LEVEL_BLURB = Object.freeze({
  off: 'does nothing',
  quiet: 'reacts to messages with an emoji',
  friendly: 'also replies when he has something worth adding',
  lively: 'also opens a conversation in a channel that has gone quiet',
});

/** A level's rules. An unknown level gets the rules of "off": nothing allowed. */
const rulesFor = (level) => (typeof level === 'string' && Object.hasOwn(RULES, level) ? RULES[level] : RULES.off);
const levelAllows = (level, behaviour) => rulesFor(level)[behaviour] === true;

/** A cap from a level's rules. A missing one is a mistake in RULES: fail loudly rather than let everything through. */
function capOf(rules, field) {
  const value = rules[field];
  if (!Number.isFinite(value) || value < 0) throw new Error(`engagementPolicy: this level has no valid "${field}" cap`);
  return value;
}

/** "1 reaction", "2 reactions", "1 reply", "2 replies". */
const plural = (n, noun, pluralNoun = `${noun}s`) => `${n} ${n === 1 ? noun : pluralNoun}`;

/** "day", "3 days": a window in whole days (never "1 days"). A window that is not a whole number of days is rounded up, so it is never understated. */
const describeDays = (ms) => {
  const days = Math.ceil(ms / DAY);
  return days === 1 ? 'day' : `${days} days`;
};

/** An id as a string, or null if there is none (so that `undefined` never becomes a server called "undefined"). */
const idOf = (value) => (value === undefined || value === null || value === '' ? null : String(value));

/** A time (epoch milliseconds) that can be counted with. */
const isTime = (t) => typeof t === 'number' && Number.isFinite(t);

// ---------------------------------------------------------------------------
// Quiet hours
// ---------------------------------------------------------------------------

const hourFormats = new Map();   // time zone -> its formatter (a handful of zones, built once each)

/** The hour of day (0-23) in a time zone; an invalid zone falls back to UTC. */
function localHour(date, tz) {
  const timeZone = isValidTimeZone(tz) ? tz : DEFAULT_HOURS.tz;
  if (!hourFormats.has(timeZone)) {
    hourFormats.set(timeZone, new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }));
  }
  const parts = hourFormats.get(timeZone).formatToParts(date);
  return Number(parts.find((p) => p.type === 'hour').value);
}

/** Whether the server has quiet hours at all: start === end means it has none. */
const hasQuietHours = ({ start, end }) => start !== end;

/**
 * Whether `date` falls inside the server's quiet hours: from `start` up to (not including)
 * `end`, in its time zone, wrapping past midnight when start > end. Hours, a time zone or a
 * date that make no sense count as quiet: when he cannot tell, he stays silent.
 */
function inQuietHours(hours, date = new Date()) {
  const { tz, start, end } = hours ?? {};
  if (!(date instanceof Date) || !isTime(date.getTime())) return true;
  if (!isHour(start) || !isHour(end) || !isValidTimeZone(tz)) return true;
  if (!hasQuietHours({ start, end })) return false;
  const hour = localHour(date, tz);
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

const pad = (n) => String(n).padStart(2, '0');

/** "22:00-08:00 UTC", or "none". */
function describeQuietHours({ tz, start, end }) {
  return hasQuietHours({ start, end }) ? `${pad(start)}:00-${pad(end)}:00 ${tz}` : 'none';
}

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------

/**
 * The few facts about a discord.js channel that the rules need. Anything it cannot tell is
 * taken to be the restricted answer: a channel without an age-restriction flag is treated as
 * age-restricted, and so is a thread whose parent cannot be seen.
 *
 * @typedef {object} ChannelInfo
 * @property {string}      id
 * @property {boolean}     isThread
 * @property {string|null} parentId
 * @property {boolean}     nsfw         age-restricted (a thread has no flag of its own: see parentNsfw)
 * @property {boolean}     parentNsfw   a thread's parent is age-restricted; false for anything else
 *
 * @returns {ChannelInfo}
 */
function channelInfo(channel) {
  const isThread = channel.isThread?.() === true;
  return {
    id: String(channel.id),
    isThread,
    parentId: channel.parentId ? String(channel.parentId) : null,
    nsfw: typeof channel.nsfw === 'boolean' ? channel.nsfw : !isThread,
    parentNsfw: isThread && (typeof channel.parent?.nsfw === 'boolean' ? channel.parent.nsfw : true),
  };
}

/** A channelInfo() result in full (and not, say, a raw discord.js channel, whose isThread is a function). */
const isChannelInfo = (c) => typeof c?.id === 'string' && typeof c.isThread === 'boolean'
  && typeof c.nsfw === 'boolean' && typeof c.parentNsfw === 'boolean'
  && (c.parentId === null || typeof c.parentId === 'string');

/**
 * The channel the allowlist and the caps are about: a thread counts as its parent. Anything
 * that records or schedules for a channel (Governor.record, markEvaluated, evaluationDue)
 * must use this id, or the per-channel caps would not apply in threads.
 * @param {ChannelInfo} info
 */
const governedChannelId = (info) => (info.isThread ? info.parentId : info.id);

/**
 * Why a channel is not eligible, or null when it is. A thread counts as its parent channel;
 * age-restricted channels are never eligible, even if someone put them on the list. Only an
 * explicit "not age-restricted" passes.
 * @param {{ channels?: string[] }} guild
 * @param {ChannelInfo} info
 * @returns {null|'channel'|'nsfw'}
 */
function channelVerdict(guild, info) {
  const target = governedChannelId(info);
  if (!target || !Array.isArray(guild?.channels) || !guild.channels.includes(target)) return 'channel';
  if (info.nsfw !== false || (info.isThread && info.parentNsfw !== false)) return 'nsfw';
  return null;
}

// ---------------------------------------------------------------------------
// The Governor: rate caps over rolling windows
// ---------------------------------------------------------------------------

/**
 * What he did in one server. `oldest` holds, for each kind, the time of the oldest event of that kind (Infinity
 * for a kind with none): all that prune() needs to know to tell, without looking at the events, that nothing in
 * the bucket has expired.
 *
 * @typedef {object} Bucket
 * @property {{ t: number, kind: string, channelId: string }[]} events
 * @property {Record<string, number>} oldest
 */

/** An empty bucket. @returns {Bucket} */
const newBucket = () => ({ events: [], oldest: Object.fromEntries(BEHAVIOURS.map((kind) => [kind, Infinity])) });

/** Adds an event to a bucket and keeps its `oldest` times right. */
function addEvent(bucket, event) {
  bucket.events.push(event);
  bucket.oldest[event.kind] = Math.min(bucket.oldest[event.kind], event.t);
}

/** Whether something of this kind done at `t` is past what the Governor must remember of it, as of `now`. */
const isForgotten = (now, t, kind) => !(now - t < retentionMs(kind));   // !(a < b), not (a >= b): keeps prune(NaN) forgetting every event, as it always has

/**
 * Remembers what he did and when, and says whether doing more would break a cap.
 * Times are epoch milliseconds, ids are compared as strings. The protocol is: ask with
 * allow() (or decide()), act, then record(): asking does not use up any allowance. A caller
 * that acts asynchronously must not let two asks overlap before the first has recorded, or
 * both pass.
 *
 * Asking is forgiving (anything it cannot make sense of is "no", or "not due"); recording is
 * strict (a mistake in what is recorded would silently stop a cap from ever filling, so it
 * throws).
 *
 * What he did is kept per server, in a bucket of its own, and every cap is about one server (a
 * channel belongs to one). A question (allow, usage, count with a server named) reads only the events of
 * the server it is about, so a busy server does not slow the others' questions down. A write (record,
 * markEvaluated) also runs prune(), which drops what has expired in any server's bucket: see there for
 * what that costs. footprint() shows how much is held.
 *
 * A per-channel cap counts by server AND channel, so the guildId given with a channel must always be that
 * channel's own server: given another, the channel would be counted against that server's events instead.
 */
class Governor {
  constructor() {
    // guildId -> Bucket
    this.buckets = new Map();
    // channelId -> time of its last evaluation, the longest ago first (markEvaluated moves a channel to the end)
    this.evaluated = new Map();
  }

  /**
   * Forgets what is older than the longest window that looks at it, so memory stays bounded. Runs on
   * every write, and a write drops what has expired in any server's bucket, after one cheap look at each
   * bucket's oldest times: the cost is O(servers) when nothing has expired, and otherwise also the events
   * of each bucket in which something has expired (each such bucket is walked once, to keep what is
   * still remembered and work out its new oldest times; one in which nothing has expired is not looked
   * into). A server whose events have all gone loses its bucket, so servers he has left do not pile up.
   *
   * The schedule is read from its oldest end only, up to the first channel that was evaluated recently
   * enough. That assumes marks do not go back in time: after a clock step backwards an out-of-order
   * entry may be kept a little longer than a day, which does no harm, as evaluationDue never reads
   * how old an entry is.
   */
  prune(now) {
    for (const [guildId, bucket] of this.buckets) {
      if (!BEHAVIOURS.some((kind) => isForgotten(now, bucket.oldest[kind], kind))) continue;
      const kept = newBucket();
      for (const e of bucket.events) {
        if (!isForgotten(now, e.t, e.kind)) addEvent(kept, e);
      }
      if (kept.events.length === 0) {
        this.buckets.delete(guildId);
      } else {
        bucket.events = kept.events;
        bucket.oldest = kept.oldest;
      }
    }
    for (const [channelId, t] of this.evaluated) {
      if (!(now - t >= EVALUATION_MEMORY_MS)) break;   // !(a >= b), not (a < b): keeps prune(NaN) leaving the schedule alone, as it always has
      this.evaluated.delete(channelId);
    }
  }

  /**
   * How many `kind` events in the last `windowMs`, optionally for one channel and/or one server. Naming
   * the server (scope.guildId) is what keeps this to that server's bucket; with no server named it counts
   * across every server, on purpose (the tests use it to see what is held; nothing in the bot asks that way).
   */
  count(kind, now, windowMs, scope) {
    const { guildId, channelId } = scope;
    const countIn = (bucket) => {
      let n = 0;
      for (const e of bucket.events) {
        if (e.kind === kind && now - e.t < windowMs && (channelId === undefined || e.channelId === channelId)) n += 1;
      }
      return n;
    };
    if (guildId !== undefined) {
      const bucket = this.buckets.get(guildId);
      return bucket === undefined ? 0 : countIn(bucket);
    }
    let n = 0;
    for (const bucket of this.buckets.values()) n += countIn(bucket);
    return n;
  }

  /** Is an active channel due another look (one LLM call) under this level's schedule? */
  evaluationDue({ channelId, level }, now = Date.now()) {
    const { evalEveryMs } = rulesFor(level);
    const channel = idOf(channelId);
    if (!evalEveryMs || channel === null || !isTime(now)) return false;
    const last = this.evaluated.get(channel);
    return last === undefined || now - last >= evalEveryMs;
  }

  /** Notes that a channel has just been looked at, so it is not due again until its level's pause has passed. */
  markEvaluated({ channelId }, now = Date.now()) {
    const channel = idOf(channelId);
    if (channel === null || !isTime(now)) throw new TypeError('markEvaluated needs a channel id and a time');
    this.evaluated.delete(channel);   // set() alone would leave a channel where it was: this puts it at the end, so the schedule stays oldest first
    this.evaluated.set(channel, now);
    this.prune(now);
  }

  /**
   * Would doing `behaviour` stay within this level's caps? Does not record anything.
   * @param {string} behaviour  'react' | 'chime' | 'start'
   * @param {{ guildId: string|number, channelId: string|number, level: string }} scope
   *        channelId is the governed channel (see governedChannelId), and guildId is that channel's own server
   * @returns {{ ok: true } | { ok: false, why: string }}
   */
  allow(behaviour, { guildId, channelId, level }, now = Date.now()) {
    if (!levelAllows(level, behaviour)) return { ok: false, why: 'not allowed at this level' };
    const guild = idOf(guildId);
    const channel = idOf(channelId);
    if (guild === null || channel === null) return { ok: false, why: 'no server or channel to count against' };
    if (!isTime(now)) return { ok: false, why: 'the time is unreadable' };
    const rules = rulesFor(level);
    const inChannel = { guildId: guild, channelId: channel };
    const inGuild = { guildId: guild };

    switch (behaviour) {
      case 'react': {
        const perHour = capOf(rules, 'reactionsPerHour');
        if (this.count('react', now, HOUR, inChannel) >= perHour) {
          return { ok: false, why: `${plural(perHour, 'reaction')} an hour in this channel` };
        }
        return { ok: true };
      }
      case 'chime': {
        const cooldown = capOf(rules, 'chimeCooldownMs');
        const perDay = capOf(rules, 'chimesPerDay');
        if (this.count('chime', now, cooldown, inChannel) > 0) {
          return { ok: false, why: `one reply per ${plural(Math.round(cooldown / MINUTE), 'minute')} in this channel` };
        }
        if (this.count('chime', now, DAY, inGuild) >= perDay) {
          return { ok: false, why: `${plural(perDay, 'reply', 'replies')} a day in this server` };
        }
        return { ok: true };
      }
      case 'start': {
        const every = capOf(rules, 'starterEveryMs');
        if (this.count('start', now, every, inGuild) > 0) {
          return { ok: false, why: `one conversation-starter every ${describeDays(every)} in this server` };
        }
        return { ok: true };
      }
      default:   // defensive: levelAllows() above only passes the behaviours handled here
        return { ok: false, why: `unknown behaviour "${behaviour}"` };
    }
  }

  /**
   * Counts something he did. Call it after acting (and before the next allow()). Throws on anything it cannot count.
   * The guildId is the channel's own server (see the class).
   */
  record(behaviour, { guildId, channelId }, now = Date.now()) {
    const guild = idOf(guildId);
    const channel = idOf(channelId);
    if (!BEHAVIOURS.includes(behaviour) || guild === null || channel === null || !isTime(now)) {
      throw new TypeError('record needs a known behaviour, a server id, a channel id and a time');
    }
    let bucket = this.buckets.get(guild);
    if (bucket === undefined) {
      bucket = newBucket();
      this.buckets.set(guild, bucket);
    }
    addEvent(bucket, { t: now, kind: behaviour, channelId: channel });
    this.prune(now);
  }

  /** What he has done in a server over the last 24 hours (for /engage status). */
  usage(guildId, now = Date.now()) {
    const where = { guildId: idOf(guildId) };
    return Object.fromEntries(BEHAVIOURS.map((behaviour) => [behaviour, this.count(behaviour, now, DAY, where)]));
  }

  /** How much is held in memory, to look at (tests, debugging): servers with a bucket, events in them, channels on the schedule. Changes nothing. */
  footprint() {
    let events = 0;
    for (const bucket of this.buckets.values()) events += bucket.events.length;
    return { guilds: this.buckets.size, events, channels: this.evaluated.size };
  }
}

let sharedGovernor = null;

/** The app-wide governor (its counters live in memory). */
function getGovernor() {
  sharedGovernor ??= new Governor();
  return sharedGovernor;
}

/** For tests: forget the shared governor. */
function _resetGovernor() {
  sharedGovernor = null;
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

/**
 * May Chester do `behaviour` in this channel right now? Checks, in order: the global gate,
 * the server's level, the channel allowlist (and age restriction), quiet hours, then the
 * rate caps. The first failure wins and is returned as the reason. Anything it cannot make
 * sense of is a refusal; a date that is not a real time counts as quiet hours.
 *
 * It does not record anything: after acting, the caller calls
 * `governor.record(behaviour, { guildId, channelId: governedChannelId(channel) })`, or the
 * caps never fill. It does not check member opt-outs (those belong to whoever the action is
 * aimed at, so the caller applies them per message), nor, for 'start', how long the channel
 * has been silent (see RULES.starterSilenceMs). It may throw if RULES is malformed; treat
 * that as a refusal too.
 *
 * @param {object}      args
 * @param {boolean}     args.enabled     engagement.isEnabled()
 * @param {object}      args.guild       The server's settings (store.getGuild)
 * @param {string}      args.guildId
 * @param {ChannelInfo} args.channel     channelInfo(channel)
 * @param {string}      args.behaviour   'react' | 'chime' | 'start' (anything else is refused as 'level')
 * @param {Governor}    [args.governor]
 * @param {Date}        [args.date]
 * @returns {{ ok: true } | { ok: false, reason: 'disabled'|'level'|'channel'|'nsfw'|'quiet-hours'|'cap', detail?: string }}
 */
function decide({ enabled, guild, guildId, channel, behaviour, governor = getGovernor(), date = new Date() }) {
  if (!enabled) return { ok: false, reason: 'disabled' };
  if (!guild || idOf(guildId) === null || !levelAllows(guild.level, behaviour)) return { ok: false, reason: 'level' };
  if (!isChannelInfo(channel)) return { ok: false, reason: 'channel' };

  const verdict = channelVerdict(guild, channel);
  if (verdict) return { ok: false, reason: verdict };

  if (inQuietHours(guild.hours, date)) return { ok: false, reason: 'quiet-hours' };   // also: a date that is not a time

  const cap = governor.allow(behaviour, { guildId, channelId: governedChannelId(channel), level: guild.level }, date.getTime());
  if (!cap.ok) return { ok: false, reason: 'cap', detail: cap.why };
  return { ok: true };
}

module.exports = {
  BEHAVIOURS,
  RULES,
  LEVEL_BLURB,
  rulesFor,
  levelAllows,
  retentionMs,
  plural,
  describeDays,
  localHour,
  hasQuietHours,
  inQuietHours,
  describeQuietHours,
  channelInfo,
  isChannelInfo,
  governedChannelId,
  channelVerdict,
  Governor,
  getGovernor,
  _resetGovernor,
  decide,
};
