/**
 * dailyQuotes.js
 *
 * The daily quotation: which channels have asked for it (`/daily`), in which time zone, and the job
 * that sends it at 06:00 in each channel's own zone.
 *
 * The list lives in daily_list.json, whose shape is kept as it always was, so that nothing that read it
 * before is broken (an older version of the bot included):
 *
 *   { "<server id>": ["<channel id>", ...], ...,
 *     "channelSettings": [ { "channel": "<channel id>", "timeZone": "America/Chicago", "lastSent": "2026-12-20" }, ... ] }
 *
 * The server keys and their arrays of channel ids are what registers a channel. "channelSettings" is an
 * ARRAY (an older reader walks every key as a list of channel ids and finds no channel in it, rather than
 * failing on an object). A channel with no settings, as every channel registered before this existed,
 * uses DEFAULT_TIME_ZONE (what /daily has always promised: 6 am Eastern) and has never been sent one.
 *
 * When it is sent: the job runs every RUN_EVERY_MINUTES. A channel is due when, in its zone, it is 06:00
 * or later on a day it has not been sent one, and 06:00 was reached within the last hour of real time
 * (so a restart at 3 pm sends no stale "morning" quotation, and a day whose clocks jump over 06:00 still
 * gets one, just after the jump; a day on which the clocks go back across 06:00, so that 06:00 comes twice,
 * gets only one, since the day is remembered). The day is written to the file BEFORE the quotation is
 * sent, so for as long as a channel stays registered nothing is sent twice for one day of its own, even
 * across a restart: a send that then fails loses that day for that channel, and is logged. (Taking the
 * channel off the list forgets its days along with its zone, so that registering it again within the
 * hour after 06:00 sends one again.) Changing its zone is not forgetting: see toggleChannel.
 *
 * A channel that Discord says no longer exists (error 10003) is taken off the list; one that cannot be
 * reached for any other reason (no access, a network error) stays on it, since that may pass.
 */

'use strict';

const fs = require('node:fs');
const engagement = require('./engagement');
const { firstLine, createComplainer } = require('./engagementLog');
const { MINUTE_MS, HOUR_MS } = require('./engagementLimits');
const { splitMessageBySentence } = require('./utils');

const LIST_FILE = 'daily_list.json';
const QUOTES_FILE = 'quote_library.json';
const SETTINGS_KEY = 'channelSettings';
const DEFAULT_TIME_ZONE = 'America/New_York';
const SEND_AT_HOUR = 6;                        // the quotation goes out at 06:00 local time
const SEND_AT_MINUTES = SEND_AT_HOUR * 60;
const WINDOW_MS = HOUR_MS;                     // how long after 06:00 a quotation may still go out
// How often the job runs. It must divide 60: the cron schedule then falls on the same minutes of every hour, which is
// what nextDelivery assumes when it looks for the first run at which a channel is due. The window is a whole hour, so
// any interval up to an hour would still find a run inside it; 15 minutes (with every zone offset a multiple of 15
// minutes) only means that a run falls on 06:00 local time exactly, in every zone, and nobody waits for the next one.
const RUN_EVERY_MINUTES = 15;
const STEP_MS = RUN_EVERY_MINUTES * MINUTE_MS;
// How far ahead nextDelivery looks: two days and an hour. The longest wait for a 06:00 is about 25 hours (the day the
// clocks go back), or about 31 from midnight when today's is held back (see toggleChannel); null means there is none in all that time.
const MAX_SEARCH_MS = 49 * HOUR_MS;
const UNKNOWN_CHANNEL = 10003;                 // Discord's error code for a channel that does not exist

const formatters = new Map();
/** The local date ("2026-12-20") and minutes since local midnight, at `t`, in `timeZone`. */
function localClock(t, timeZone) {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    formatters.set(timeZone, format);
  }
  const p = Object.fromEntries(format.formatToParts(new Date(t)).map(({ type, value }) => [type, value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

/** localClock, remembered for as long as the returned function is kept: one run of the job asks again and again about the same two moments in the same zones. */
function memoizedClock() {
  const seen = new Map();
  return (at, timeZone) => {
    const key = `${at}|${timeZone}`;
    let clock = seen.get(key);
    if (!clock) {
      clock = localClock(at, timeZone);
      seen.set(key, clock);
    }
    return clock;
  };
}

/** Whether the local time of `clock` (what localClock returns) is 06:00 or later: on its own date, so the early hours of the next day are not. */
const sendTimeReached = (clock) => clock.minutes >= SEND_AT_MINUTES;

/**
 * Whether a channel in `timeZone`, last sent one on `lastSent` (a local date, or nothing), is due at `t`:
 * past 06:00 on a day it has not had one, and 06:00 came within the last WINDOW_MS (an hour ago it was
 * still before 06:00 that day, or another day). clock is localClock; the tests give a made-up one.
 */
function isDue(t, timeZone, lastSent, clock = localClock) {
  const nowClock = clock(t, timeZone);
  if (nowClock.date === lastSent || !sendTimeReached(nowClock)) return false;
  const before = clock(t - WINDOW_MS, timeZone);
  return before.date !== nowClock.date || !sendTimeReached(before);
}

/**
 * When the job will next send to a channel in `timeZone` last sent one on `lastSent` (none, for one registered now):
 * the first run at which it is due. Null if there is none within MAX_SEARCH_MS.
 */
function nextDelivery(t, timeZone, lastSent = null) {
  const first = Math.ceil(t / STEP_MS) * STEP_MS;
  for (let at = first; at - t <= MAX_SEARCH_MS; at += STEP_MS) {
    if (isDue(at, timeZone, lastSent)) return at;
  }
  return null;
}

/**
 * The zone a stored name stands for: itself if Intl knows it, else DEFAULT_TIME_ZONE. A channel with no zone stored is on
 * the default without a word; one with a name Intl rejects (the file was edited by hand) is on it too, and `rejected`
 * is told the name, so that it can be logged.
 */
function usableZone(stored, rejected) {
  if (stored === undefined || stored === null) return DEFAULT_TIME_ZONE;
  if (engagement.isValidTimeZone(stored)) return stored;
  rejected?.(stored);
  return DEFAULT_TIME_ZONE;
}

const settingsOf = (data) => (Array.isArray(data[SETTINGS_KEY]) ? data[SETTINGS_KEY] : []);

/** The settings entry of every channel, by channel id (of two entries for one channel the first counts, as it would to a search from the front). */
function settingsMap(data) {
  const byChannel = new Map();
  for (const s of settingsOf(data)) {
    if (s && typeof s === 'object' && typeof s.channel === 'string' && !byChannel.has(s.channel)) byChannel.set(s.channel, s);
  }
  return byChannel;
}

/**
 * Every registered channel, with its zone and the local date it was last sent one.
 * @param {object} data
 * @param {object} [options]
 * @param {Map}      [options.settings]   settingsMap(data), when the caller has it already
 * @param {Function} [options.onBadZone]  (channelId, storedName) told of each stored zone that Intl rejects
 */
function channelsOf(data, { settings = settingsMap(data), onBadZone } = {}) {
  const out = [];
  const seen = new Set();   // a channel listed twice (see serversListing) gets one quotation
  for (const [guildId, channels] of Object.entries(data)) {
    if (!engagement.isSnowflake(guildId) || !Array.isArray(channels)) continue;
    for (const channelId of channels) {
      if (typeof channelId !== 'string' || seen.has(channelId)) continue;
      seen.add(channelId);
      const s = settings.get(channelId);
      const timeZone = usableZone(s?.timeZone, onBadZone && ((stored) => onBadZone(channelId, stored)));
      out.push({ guildId, channelId, timeZone, lastSent: typeof s?.lastSent === 'string' ? s.lastSent : null });
    }
  }
  return out;
}

/** Changes (or adds) the settings of one channel, keeping whatever else they hold. Returns the entry. */
function setSetting(data, channelId, changes, settings = settingsMap(data)) {
  const found = settings.get(channelId);
  if (found) return Object.assign(found, changes);
  const entry = { channel: channelId, ...changes };
  const list = settingsOf(data);
  list.push(entry);
  data[SETTINGS_KEY] = list;
  settings.set(channelId, entry);
  return entry;
}

function dropSetting(data, channelId) {
  if (!Array.isArray(data[SETTINGS_KEY])) return;
  data[SETTINGS_KEY] = data[SETTINGS_KEY].filter((s) => !(s && typeof s === 'object' && s.channel === channelId));
  if (data[SETTINGS_KEY].length === 0) delete data[SETTINGS_KEY];
}

/**
 * The server keys whose lists hold a channel. Usually its own server's alone, but an older seed wrote one server's id
 * unquoted, so that it was stored rounded, under another key. A channel id is unique, so any key that lists it counts.
 */
const serversListing = (data, channelId) => Object.keys(data)
  .filter((key) => engagement.isSnowflake(key) && Array.isArray(data[key]) && data[key].includes(channelId));

/** Takes a channel off every list that holds it, with its settings (and so the days it was sent one). */
function unregister(data, channelId) {
  for (const guildId of serversListing(data, channelId)) {
    const left = data[guildId].filter((c) => c !== channelId);
    if (left.length) data[guildId] = left;
    else delete data[guildId];
  }
  dropSetting(data, channelId);
}

/** The list as an object. A file that is not there is an empty list; one that cannot be understood is an error (never overwritten). */
async function readList(file) {
  let text;
  try {
    text = await fs.promises.readFile(file, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return {};
    throw err;
  }
  const data = JSON.parse(engagement.withoutBom(text));
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file} does not hold a list of servers`);
  return data;
}

/**
 * Written whole to a temporary file, flushed to disk, and then renamed (engagement.writeFileAtomically), so that neither
 * a crash nor a power cut leaves half a list or an empty one. A temporary file left by an earlier failure is never
 * written through, and this one is removed again if anything goes wrong. The write is synchronous and so holds up
 * everything else while it runs; for a file of a few kilobytes that is too short to matter.
 */
async function writeList(file, data) {
  engagement.writeFileAtomically(file, JSON.stringify(data));
}

// Every change to the file goes through here, one at a time, so /daily and the job never write over each other.
let chain = Promise.resolve();
function exclusive(work) {
  const result = chain.then(work);
  // The next change waits for this one to end, however it ends. The failure itself goes to the caller of this one,
  // through `result`; `chain` only needs to be settled, so a failure is dropped here (or it would stop every later change).
  chain = result.catch(() => { });
  return result;
}

/**
 * Registers a channel, takes it off if it is registered (and forgets its settings), or, if it is registered and a zone is
 * given, moves it to that zone and keeps it registered.
 *
 * A move must never cause a second quotation in one local day. lastSent is a local date and means something only in the
 * zone it was written in; so when the channel's last quotation went out on the current local day of the zone it is
 * leaving, that day is carried over: lastSent becomes the current local day of the new zone, and nothing more is sent
 * until the day after it there. That holds back the new zone's own 06:00 today if it has not come yet (a morning is
 * skipped rather than sent twice), and it is the same day when the zones share a date, as most do. If the last
 * quotation went out on an earlier day it is left alone: as a label for that day it can hold a morning back, never
 * bring an extra one. Moving to the zone it is on already changes nothing.
 *
 * @param {{ file?: string, guildId: string, channelId: string, timeZone?: string|null, now?: Function }} options
 *   timeZone: already canonical. now: () => epoch milliseconds
 * @returns {Promise<{ result: 'added', timeZone: string }
 *   | { result: 'removed', timeZone: string }
 *   | { result: 'changed', timeZone: string, was: string, lastSent: string|null }>}
 *   timeZone: the zone it is on now, except for 'removed', where it is the zone it was on; `was`: the zone it was on;
 *   `lastSent`: the day held back, if any. Throws if the list cannot be read or written.
 */
function toggleChannel({ file = LIST_FILE, guildId, channelId, timeZone = null, now = Date.now }) {
  return exclusive(async () => {
    const data = await readList(file);
    if (serversListing(data, channelId).length === 0) {
      data[guildId] = [...(Array.isArray(data[guildId]) ? data[guildId] : []), channelId];
      dropSetting(data, channelId);   // an older bot may have left a setting behind: it must not outlive the registration
      if (timeZone) setSetting(data, channelId, { timeZone });
      await writeList(file, data);
      return { result: 'added', timeZone: timeZone ?? DEFAULT_TIME_ZONE };
    }
    const entry = settingsMap(data).get(channelId);
    const zoneWas = usableZone(entry?.timeZone);
    if (!timeZone) {
      unregister(data, channelId);
      await writeList(file, data);
      return { result: 'removed', timeZone: zoneWas };
    }
    const t = now();
    const sentToday = typeof entry?.lastSent === 'string' && entry.lastSent === localClock(t, zoneWas).date;
    const moved = setSetting(data, channelId, sentToday ? { timeZone, lastSent: localClock(t, timeZone).date } : { timeZone });
    await writeList(file, data);
    return { result: 'changed', timeZone, was: zoneWas, lastSent: typeof moved.lastSent === 'string' ? moved.lastSent : null };
  });
}

/** Takes these channels (`{ guildId, channelId }`) off the list, those of them that are still on it. Returns how many were. */
function removeChannels({ file = LIST_FILE, channels }) {
  return exclusive(async () => {
    const data = await readList(file);
    let removed = 0;
    for (const { channelId } of channels) {
      if (serversListing(data, channelId).length === 0) continue;
      unregister(data, channelId);
      removed += 1;
    }
    if (removed > 0) await writeList(file, data);
    return removed;
  });
}

/** The quotations, as the file holds them: a list of strings. */
async function readQuotes(file) {
  const quotes = JSON.parse(engagement.withoutBom(await fs.promises.readFile(file, 'utf8')));
  if (!Array.isArray(quotes) || quotes.length === 0) throw new Error(`${file} holds no quotations`);
  return quotes.map(String);
}

/**
 * Finds the channels that are due at `t` and writes the day of each into the list BEFORE anything is sent to them, so
 * that a day is not sent twice even if the bot stops half-way. All of it happens inside `exclusive`, so /daily cannot
 * change the list in between. The quotations are read only if something is due, and before any day is marked: a library
 * that cannot be read burns no day (the channels are due again at the next run, for as long as the window lasts).
 *
 * @param {object}   options
 * @param {number}   options.t               the moment of this run, epoch milliseconds
 * @param {string}   [options.file]          the list
 * @param {string}   [options.quotesFile]    the quotations
 * @param {Function} [options.complain]      (key, message, t): where a stored zone that Intl rejects is reported
 * @returns {Promise<{ due: Array<{ guildId: string, channelId: string, timeZone: string, lastSent: string|null }>, quotes: string[]|null }>}
 *   quotes: null when nothing is due. Throws (marking nothing) if the list or the quotations cannot be read, or the list written.
 */
function claimDueChannels({ t, file = LIST_FILE, quotesFile = QUOTES_FILE, complain } = {}) {
  return exclusive(async () => {
    const data = await readList(file);
    const settings = settingsMap(data);
    const clock = memoizedClock();
    const onBadZone = complain && ((channelId, stored) => complain(
      `zone:${channelId}`, `[Daily] Channel ${channelId} is listed with the time zone "${firstLine(stored)}", which is not one; it is on ${DEFAULT_TIME_ZONE} instead.`, t,
    ));
    const due = channelsOf(data, { settings, onBadZone }).filter((c) => isDue(t, c.timeZone, c.lastSent, clock));
    if (due.length === 0) return { due, quotes: null };
    const quotes = await readQuotes(quotesFile);
    for (const c of due) setSetting(data, c.channelId, { lastSent: clock(t, c.timeZone).date }, settings);
    await writeList(file, data);
    return { due, quotes };
  });
}

/** One of the quotations, chosen by `random` (a number from 0 up to 1). */
function pickQuote(quotes, random) {
  const index = Math.floor(random() * quotes.length);
  // Math.min: a source that returns exactly 1 (a stub; or a product that rounds up) would name the place after the last.
  // ?? quotes[0]: a source that returns something else that is no place (NaN, a negative number) names none at all.
  return quotes[Math.min(index, quotes.length - 1)] ?? quotes[0];
}

/** Sends one quotation to a channel, in as many messages as Discord needs, none of which can ping anyone. */
async function postQuote(channel, quote) {
  for (const part of splitMessageBySentence(quote)) {
    await channel.send({ content: part, allowedMentions: { parse: [] } });
  }
}

/**
 * The job. `run` is called every RUN_EVERY_MINUTES by chester.js (and by hand in the tests).
 * @param {object}   options
 * @param {object}   options.client         discord.js Client
 * @param {string}   [options.file]         the list
 * @param {string}   [options.quotesFile]   the quotations
 * @param {Function} [options.now]          () => epoch milliseconds
 * @param {Function} [options.random]       () => a number from 0 up to 1
 * @param {object}   [options.log]          console-like: log, warn
 */
function createDailyJob({ client, file = LIST_FILE, quotesFile = QUOTES_FILE, now = Date.now, random = Math.random, log = console } = {}) {
  // What goes wrong goes wrong at every run (a broken list: every 15 minutes) or on every day (a channel nobody can post
  // in): each complaint is made once an hour at most, whatever the time between runs.
  const complain = createComplainer({ log });

  /**
   * The channel, from the cache or asked for: { channel }, or { gone: true } when Discord says there is no such channel,
   * or { reason } (what Discord or the network said) when it could not be had for another reason, which may pass.
   */
  async function lookUp(id) {
    const cached = client.channels?.cache?.get(id);
    if (cached) return { channel: cached };
    try {
      const channel = await client.channels?.fetch?.(id);
      return channel ? { channel } : { reason: 'Discord did not return it' };
    } catch (err) {
      return err?.code === UNKNOWN_CHANNEL ? { gone: true } : { reason: firstLine(err) };
    }
  }

  /** Sends today's quotation to one channel. @returns {Promise<'sent'|'failed'|'gone'>} */
  async function deliver(channelId, quotes, t) {
    const trouble = (message) => complain(`channel:${channelId}`, `[Daily] Channel ${channelId} ${message}`, t);
    const gone = () => {
      trouble('was not found (Discord says it does not exist); it is taken off the daily list.');
      return 'gone';
    };
    try {
      const found = await lookUp(channelId);
      if (found.gone) return gone();
      if (!found.channel?.send) {
        trouble(`cannot be posted to (${found.reason ?? 'it is not a channel that takes messages'}); no quotation today.`);
        return 'failed';
      }
      await postQuote(found.channel, pickQuote(quotes, random));
      return 'sent';
    } catch (err) {
      if (err?.code === UNKNOWN_CHANNEL) return gone();   // deleted, though it was still in the cache
      trouble(`was not sent the quotation (${firstLine(err)}).`);
      return 'failed';
    }
  }

  /** @returns {Promise<{ due: number, sent: number, failed: number }|null>} null when nothing could be looked at */
  async function run() {
    // Before the client is ready no channel can be found, and a day marked as sent would be lost.
    if (typeof client.isReady === 'function' && !client.isReady()) return null;
    const t = now();
    let claimed;
    try {
      claimed = await claimDueChannels({ t, file, quotesFile, complain });
    } catch (err) {
      complain('prepare', `[Daily] The daily quotations could not be prepared: ${firstLine(err)}`, t);
      return null;
    }
    const { due, quotes } = claimed;

    const outcomes = [];
    for (const { channelId } of due) outcomes.push(await deliver(channelId, quotes, t));

    const gone = due.filter((_, i) => outcomes[i] === 'gone');
    if (gone.length) {
      try {
        await removeChannels({ file, channels: gone });
      } catch (err) {
        complain('remove', `[Daily] The channels that no longer exist could not be taken off the list: ${firstLine(err)}`, t);
      }
    }
    const sent = outcomes.filter((o) => o === 'sent').length;
    const failed = outcomes.length - sent;
    if (due.length) log.log(`[Daily] Quotations: ${sent} sent, ${failed} not.`);
    return { due: due.length, sent, failed };
  }

  return { run };
}

module.exports = {
  LIST_FILE,
  SETTINGS_KEY,
  DEFAULT_TIME_ZONE,
  SEND_AT_HOUR,
  SEND_AT_MINUTES,
  WINDOW_MS,
  RUN_EVERY_MINUTES,
  CRON_SCHEDULE: `*/${RUN_EVERY_MINUTES} * * * *`,
  localClock,
  isDue,
  nextDelivery,
  channelsOf,
  readList,
  toggleChannel,
  claimDueChannels,
  pickQuote,
  createDailyJob,
};
