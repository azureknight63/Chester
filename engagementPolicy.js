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
 * Caps use rolling windows (an hour, 24 hours), so they need no time zone. Nothing here is
 * persisted: after a restart the counters start again from zero, which can only make him
 * quieter than the caps allow for a short while, never louder.
 *
 * The numbers are proposals for the first release; adjust them here.
 */

'use strict';

const { isValidTimeZone } = require('./engagement');

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** The behaviours a level can allow. */
const BEHAVIOURS = Object.freeze(['react', 'chime', 'start']);

/**
 * What each level allows. Every rung adds behaviours and loosens the caps:
 *   evalEveryMs              how often an active channel may be looked at (one LLM call)
 *   reactionsPerHour         per channel
 *   chimeCooldownMs          minimum gap between replies in one channel
 *   chimesPerDay             per server, rolling 24 hours
 *   starterSilenceMs         how long a channel must have been silent before he opens a topic
 *   startersPerChannelPerDay, startersPerDay
 */
const RULES = Object.freeze({
  off: Object.freeze({ react: false, chime: false, start: false }),
  quiet: Object.freeze({
    react: true, chime: false, start: false,
    evalEveryMs: 15 * MIN, reactionsPerHour: 6,
  }),
  friendly: Object.freeze({
    react: true, chime: true, start: false,
    evalEveryMs: 10 * MIN, reactionsPerHour: 8, chimeCooldownMs: 30 * MIN, chimesPerDay: 8,
  }),
  lively: Object.freeze({
    react: true, chime: true, start: true,
    evalEveryMs: 5 * MIN, reactionsPerHour: 12, chimeCooldownMs: 15 * MIN, chimesPerDay: 20,
    starterSilenceMs: 6 * HOUR, startersPerChannelPerDay: 1, startersPerDay: 3,
  }),
});

/** One line per level, for /engage and the docs. */
const LEVEL_BLURB = Object.freeze({
  off: 'does nothing',
  quiet: 'reacts to messages with an emoji',
  friendly: 'also replies when he has something worth adding',
  lively: 'also opens a conversation in a channel that has gone quiet',
});

const rulesFor = (level) => RULES[level] ?? RULES.off;
const levelAllows = (level, behaviour) => rulesFor(level)[behaviour] === true;

// ---------------------------------------------------------------------------
// Quiet hours
// ---------------------------------------------------------------------------

/** The hour of day (0-23) in a time zone; an invalid zone falls back to UTC. */
function localHour(date, tz) {
  const timeZone = isValidTimeZone(tz) ? tz : 'UTC';
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  return Number(parts.find((p) => p.type === 'hour').value);
}

/**
 * Whether `date` falls inside the server's quiet hours: from `start` up to (not including)
 * `end`, in its time zone, wrapping past midnight when start > end. start === end means the
 * server has no quiet hours.
 */
function inQuietHours({ tz, start, end }, date = new Date()) {
  if (start === end) return false;
  const h = localHour(date, tz);
  return start < end ? h >= start && h < end : h >= start || h < end;
}

const pad = (n) => String(n).padStart(2, '0');

/** "22:00-08:00 UTC", or "none". */
function describeQuietHours({ tz, start, end }) {
  return start === end ? 'none' : `${pad(start)}:00-${pad(end)}:00 ${tz}`;
}

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------

/** The few facts about a discord.js channel that the rules need. */
function channelInfo(channel) {
  const isThread = typeof channel.isThread === 'function' ? channel.isThread() : false;
  return {
    id: String(channel.id),
    isThread,
    parentId: channel.parentId ? String(channel.parentId) : null,
    nsfw: channel.nsfw === true,
    parentNsfw: channel.parent?.nsfw === true,
  };
}

/**
 * Why a channel is not eligible, or null when it is. A thread counts as its parent channel;
 * age-restricted channels are never eligible, even if someone put them on the list.
 * @returns {null|'channel'|'nsfw'}
 */
function channelVerdict(guild, info) {
  const target = info.isThread ? info.parentId : info.id;
  if (!target || !guild.channels.includes(target)) return 'channel';
  if (info.nsfw || (info.isThread && info.parentNsfw)) return 'nsfw';
  return null;
}

// ---------------------------------------------------------------------------
// The Governor: rate caps over rolling windows
// ---------------------------------------------------------------------------

class Governor {
  constructor() {
    this.events = [];             // { t, kind, guildId, channelId }
    this.evaluated = new Map();   // channelId -> time of its last evaluation
  }

  prune(now) {
    this.events = this.events.filter((e) => now - e.t < DAY);
    for (const [channelId, t] of this.evaluated) if (now - t >= DAY) this.evaluated.delete(channelId);
  }

  count(kind, now, window, where) {
    return this.events.filter((e) => e.kind === kind && now - e.t < window
      && (where.channelId === undefined || e.channelId === where.channelId)
      && (where.guildId === undefined || e.guildId === where.guildId)).length;
  }

  /** Is an active channel due another look (one LLM call) under this level's schedule? */
  evaluationDue({ channelId, level }, now = Date.now()) {
    const { evalEveryMs } = rulesFor(level);
    if (!evalEveryMs) return false;
    const last = this.evaluated.get(String(channelId));
    return last === undefined || now - last >= evalEveryMs;
  }

  markEvaluated({ channelId }, now = Date.now()) {
    this.evaluated.set(String(channelId), now);
  }

  /**
   * Would doing `behaviour` stay within this level's caps?
   * @returns {{ ok: true } | { ok: false, why: string }}
   */
  allow(behaviour, { guildId, channelId, level }, now = Date.now()) {
    this.prune(now);
    const r = rulesFor(level);
    const where = { guildId: String(guildId), channelId: String(channelId) };
    if (!levelAllows(level, behaviour)) return { ok: false, why: 'level' };

    switch (behaviour) {
      case 'react':
        if (this.count('react', now, HOUR, { channelId: where.channelId }) >= r.reactionsPerHour) {
          return { ok: false, why: `${r.reactionsPerHour} reactions an hour in this channel` };
        }
        return { ok: true };
      case 'chime':
        if (this.count('chime', now, r.chimeCooldownMs, { channelId: where.channelId }) > 0) {
          return { ok: false, why: `one reply per ${Math.round(r.chimeCooldownMs / MIN)} minutes in this channel` };
        }
        if (this.count('chime', now, DAY, { guildId: where.guildId }) >= r.chimesPerDay) {
          return { ok: false, why: `${r.chimesPerDay} replies a day in this server` };
        }
        return { ok: true };
      case 'start':
        if (this.count('start', now, DAY, { channelId: where.channelId }) >= r.startersPerChannelPerDay) {
          return { ok: false, why: `${r.startersPerChannelPerDay} conversation-starter a day in this channel` };
        }
        if (this.count('start', now, DAY, { guildId: where.guildId }) >= r.startersPerDay) {
          return { ok: false, why: `${r.startersPerDay} conversation-starters a day in this server` };
        }
        return { ok: true };
      default:
        return { ok: false, why: `unknown behaviour "${behaviour}"` };
    }
  }

  record(behaviour, { guildId, channelId }, now = Date.now()) {
    this.events.push({ t: now, kind: behaviour, guildId: String(guildId), channelId: String(channelId) });
  }

  /** What he has done in a server over the last 24 hours (for /engage status). */
  usage(guildId, now = Date.now()) {
    this.prune(now);
    const where = { guildId: String(guildId) };
    return {
      react: this.count('react', now, DAY, where),
      chime: this.count('chime', now, DAY, where),
      start: this.count('start', now, DAY, where),
    };
  }
}

let sharedGovernor = null;

/** The app-wide governor (its counters live in memory). */
function getGovernor() {
  sharedGovernor ??= new Governor();
  return sharedGovernor;
}

function _resetGovernor() {
  sharedGovernor = null;
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

/**
 * May Chester do `behaviour` in this channel right now? Checks, in order: the global gate,
 * the server's level, the channel allowlist (and age restriction), quiet hours, then the
 * rate caps. The first failure wins and is returned as the reason.
 *
 * It does not check member opt-outs: those belong to whoever the action is aimed at, so the
 * caller applies them per message.
 *
 * @param {object}   args
 * @param {boolean}  args.enabled     engagement.isEnabled()
 * @param {object}   args.guild       The server's settings (store.getGuild)
 * @param {string}   args.guildId
 * @param {object}   args.channel     channelInfo(channel)
 * @param {string}   args.behaviour   'react' | 'chime' | 'start'
 * @param {Governor} [args.governor]
 * @param {Date}     [args.date]
 * @returns {{ ok: true } | { ok: false, reason: 'disabled'|'level'|'channel'|'nsfw'|'quiet-hours'|'cap', detail?: string }}
 */
function decide({ enabled, guild, guildId, channel, behaviour, governor = getGovernor(), date = new Date() }) {
  if (!enabled) return { ok: false, reason: 'disabled' };
  if (!BEHAVIOURS.includes(behaviour) || !levelAllows(guild.level, behaviour)) return { ok: false, reason: 'level' };

  const verdict = channelVerdict(guild, channel);
  if (verdict) return { ok: false, reason: verdict };

  if (inQuietHours(guild.hours, date)) return { ok: false, reason: 'quiet-hours' };

  const target = channel.isThread ? channel.parentId : channel.id;
  const cap = governor.allow(behaviour, { guildId, channelId: target, level: guild.level }, date.getTime());
  if (!cap.ok) return { ok: false, reason: 'cap', detail: cap.why };
  return { ok: true };
}

module.exports = {
  BEHAVIOURS,
  RULES,
  LEVEL_BLURB,
  rulesFor,
  levelAllows,
  localHour,
  inQuietHours,
  describeQuietHours,
  channelInfo,
  channelVerdict,
  Governor,
  getGovernor,
  _resetGovernor,
  decide,
};
