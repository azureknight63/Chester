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
 * or later on a day it has not been sent one, and 06:00 was passed within the last hour of real time
 * (so a restart at 3 pm sends no stale "morning" quotation, and a day whose clocks jump over 06:00 still
 * gets one, just after the jump; a day that repeats 06:00 gets one, since the day is remembered). The
 * day is written to the file BEFORE the quotation is sent, so nothing is ever sent twice for one day,
 * even across a restart: a send that then fails loses that day for that channel, and is logged.
 */

'use strict';

const fs = require('node:fs');
const engagement = require('./engagement');
const { firstLine } = require('./engagementLog');
const { splitMessageBySentence } = require('./utils');

const LIST_FILE = 'daily_list.json';
const QUOTES_FILE = 'quote_library.json';
const SETTINGS_KEY = 'channelSettings';
const DEFAULT_TIME_ZONE = 'America/New_York';
const SEND_AT_MINUTES = 6 * 60;          // 06:00 local time
const WINDOW_MS = 60 * 60_000;           // how long after 06:00 a quotation may still go out
const RUN_EVERY_MINUTES = 15;            // every offset in use is a multiple of 15 minutes
const STEP_MS = RUN_EVERY_MINUTES * 60_000;
const MAX_SEARCH_MS = 49 * 60 * 60_000;  // how far ahead to look for the next delivery
const MAX_SUGGESTIONS = 25;              // Discord's limit for autocomplete
const SNOWFLAKE_KEY = /^\d{5,25}$/;

// Names people use that Intl accepts but does not list among its own (it lists the older spelling).
const EXTRA_ZONES = ['UTC', 'Asia/Kolkata', 'Europe/Kyiv', 'America/Nuuk', 'Asia/Yangon', 'Asia/Ho_Chi_Minh', 'Pacific/Kanton'];
// What is offered before anything is typed: the default first, then zones on several continents.
const COMMON_ZONES = [
  DEFAULT_TIME_ZONE, 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/Sao_Paulo', 'UTC',
  'Europe/London', 'Europe/Paris', 'Europe/Berlin', 'Africa/Lagos', 'Asia/Kolkata', 'Asia/Singapore', 'Asia/Tokyo',
  'Australia/Sydney', 'Pacific/Auckland',
];

let zoneNames = null;
/** Every zone name offered: Intl's own list and the usual modern spellings, each one Intl accepts. */
function allZones() {
  if (!zoneNames) {
    const listed = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
    zoneNames = [...new Set([...listed, ...EXTRA_ZONES])].filter((z) => engagement.isValidTimeZone(z)).sort();
  }
  return zoneNames;
}

/** A zone as it should be stored: the spelling in the list when it is there (any case), else Intl's own. Null if unknown. */
function canonicalZone(input) {
  const typed = String(input ?? '').trim();
  if (!engagement.isValidTimeZone(typed)) return null;
  const listed = allZones().find((z) => z.toLowerCase() === typed.toLowerCase());
  return listed ?? new Intl.DateTimeFormat('en-GB', { timeZone: typed }).resolvedOptions().timeZone;
}

/** Zone names for the autocomplete: the common ones before anything is typed, else those containing what was typed. */
function suggestZones(typed) {
  const q = String(typed ?? '').trim().toLowerCase().replace(/\s+/g, '_');
  if (!q) return COMMON_ZONES.filter((z) => engagement.isValidTimeZone(z)).slice(0, MAX_SUGGESTIONS);
  return allZones().filter((z) => z.toLowerCase().includes(q)).slice(0, MAX_SUGGESTIONS);
}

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

/** Whether 06:00 has come on the local day of `at`. */
const pastSix = (clock) => clock.minutes >= SEND_AT_MINUTES;

/**
 * Whether a channel in `timeZone`, last sent one on `lastSent` (a local date, or nothing), is due at `t`:
 * past 06:00 on a day it has not had one, and 06:00 came within the last WINDOW_MS (an hour ago it was
 * still before 06:00 that day, or another day). clock is localClock; the tests give a made-up one.
 */
function isDue(t, timeZone, lastSent, clock = localClock) {
  const nowClock = clock(t, timeZone);
  if (nowClock.date === lastSent || !pastSix(nowClock)) return false;
  const before = clock(t - WINDOW_MS, timeZone);
  return before.date !== nowClock.date || !pastSix(before);
}

/** When the job will next send to a channel registered now: the first run at which it is due. Null if none in two days. */
function nextDelivery(t, timeZone) {
  const first = Math.ceil(t / STEP_MS) * STEP_MS;
  for (let at = first; at - t <= MAX_SEARCH_MS; at += STEP_MS) {
    if (isDue(at, timeZone, null)) return at;
  }
  return null;
}

const usableZone = (tz) => (engagement.isValidTimeZone(tz) ? tz : DEFAULT_TIME_ZONE);
const settingsOf = (data) => (Array.isArray(data[SETTINGS_KEY]) ? data[SETTINGS_KEY] : []);
const settingFor = (data, channelId) => settingsOf(data).find((s) => s && typeof s === 'object' && s.channel === channelId);

/** Every registered channel, with its zone and the local date it was last sent one. */
function channelsOf(data) {
  const out = [];
  for (const [guildId, channels] of Object.entries(data)) {
    if (!SNOWFLAKE_KEY.test(guildId) || !Array.isArray(channels)) continue;
    for (const channelId of channels) {
      if (typeof channelId !== 'string') continue;
      const s = settingFor(data, channelId);
      out.push({ guildId, channelId, timeZone: usableZone(s?.timeZone), lastSent: typeof s?.lastSent === 'string' ? s.lastSent : null });
    }
  }
  return out;
}

/** Changes (or adds) the settings of one channel, keeping whatever else they hold. */
function setSetting(data, channelId, changes) {
  const list = settingsOf(data);
  const found = settingFor(data, channelId);
  if (found) Object.assign(found, changes);
  else list.push({ channel: channelId, ...changes });
  data[SETTINGS_KEY] = list;
}

function dropSetting(data, channelId) {
  if (!Array.isArray(data[SETTINGS_KEY])) return;
  data[SETTINGS_KEY] = data[SETTINGS_KEY].filter((s) => !(s && typeof s === 'object' && s.channel === channelId));
  if (data[SETTINGS_KEY].length === 0) delete data[SETTINGS_KEY];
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
  const data = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file} does not hold a list of servers`);
  return data;
}

/** Written whole to a temporary file and then renamed, so a crash never leaves half a list. */
async function writeList(file, data) {
  const tmp = `${file}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(data), 'utf8');
  await fs.promises.rename(tmp, file);
}

// Every change to the file goes through here, one at a time, so /daily and the job never write over each other.
let chain = Promise.resolve();
function exclusive(work) {
  const run = chain.then(work, work);
  chain = run.catch(() => { });
  return run;
}

/**
 * Registers a channel, or takes it off if it is registered (and forgets its settings).
 * @param {{ file?: string, guildId: string, channelId: string, timeZone?: string|null }} options  timeZone: already canonical
 * @returns {Promise<{ result: 'added'|'removed', timeZone: string }>} throws if the list cannot be read or written
 */
function toggleChannel({ file = LIST_FILE, guildId, channelId, timeZone = null }) {
  return exclusive(async () => {
    const data = await readList(file);
    const channels = Array.isArray(data[guildId]) ? data[guildId] : [];
    if (channels.includes(channelId)) {
      const timeZoneWas = usableZone(settingFor(data, channelId)?.timeZone);
      const left = channels.filter((c) => c !== channelId);
      if (left.length) data[guildId] = left;
      else delete data[guildId];
      dropSetting(data, channelId);
      await writeList(file, data);
      return { result: 'removed', timeZone: timeZoneWas };
    }
    data[guildId] = [...channels, channelId];
    if (timeZone) setSetting(data, channelId, { timeZone });
    await writeList(file, data);
    return { result: 'added', timeZone: timeZone ?? DEFAULT_TIME_ZONE };
  });
}

/** The quotations, as the file holds them: a list of strings. */
async function readQuotes(file) {
  const quotes = JSON.parse(await fs.promises.readFile(file, 'utf8'));
  if (!Array.isArray(quotes) || quotes.length === 0) throw new Error(`${file} holds no quotations`);
  return quotes.map(String);
}

/**
 * The job. `run` is called every RUN_EVERY_MINUTES by chester.js (and by hand in the tests).
 * @param {object}   options
 * @param {object}   options.client         discord.js Client
 * @param {string}   [options.file]         the list
 * @param {string}   [options.quotesFile]   the quotations
 * @param {Function} [options.now]          () => epoch milliseconds
 * @param {Function} [options.random]       () => a number from 0 up to 1
 * @param {object}   [options.log]          console-like: log, warn, error
 */
function createDailyJob({ client, file = LIST_FILE, quotesFile = QUOTES_FILE, now = Date.now, random = Math.random, log = console } = {}) {
  /** The channel, from the cache or asked for; null when it is gone or cannot be seen. */
  async function channelFor(id) {
    const cached = client.channels?.cache?.get(id);
    if (cached) return cached;
    try {
      return await client.channels?.fetch?.(id) ?? null;
    } catch {
      return null;
    }
  }

  /** @returns {Promise<{ due: number, sent: number, failed: number }|null>} null when nothing could be looked at */
  async function run() {
    // Before the client is ready no channel can be found, and a day marked as sent would be lost.
    if (typeof client.isReady === 'function' && !client.isReady()) return null;
    const t = now();
    let quotes;
    let due;
    try {
      quotes = await readQuotes(quotesFile);
      due = await exclusive(async () => {
        const data = await readList(file);
        const list = channelsOf(data).filter((c) => isDue(t, c.timeZone, c.lastSent));
        if (list.length === 0) return list;
        // Marked before anything is sent: a day is never sent twice, even if the bot stops half-way.
        for (const c of list) setSetting(data, c.channelId, { lastSent: localClock(t, c.timeZone).date });
        await writeList(file, data);
        return list;
      });
    } catch (err) {
      log.error('[Daily] The daily quotations could not be prepared:', firstLine(err));
      return null;
    }

    let sent = 0;
    let failed = 0;
    for (const { channelId } of due) {
      try {
        const channel = await channelFor(channelId);
        if (!channel?.send) {
          log.warn(`[Daily] Channel ${channelId} was not found, or cannot be posted in; no quotation today.`);
          failed += 1;
          continue;
        }
        const quote = quotes[Math.min(Math.floor(random() * quotes.length), quotes.length - 1)] ?? quotes[0];
        for (const part of splitMessageBySentence(quote)) {
          await channel.send({ content: part, allowedMentions: { parse: [] } });
        }
        sent += 1;
      } catch (err) {
        log.error(`[Daily] Channel ${channelId}: the quotation could not be sent (${firstLine(err)}).`);
        failed += 1;
      }
    }
    if (due.length) log.log(`[Daily] Quotations: ${sent} sent, ${failed} not.`);
    return { due: due.length, sent, failed };
  }

  return { run };
}

module.exports = {
  LIST_FILE,
  SETTINGS_KEY,
  DEFAULT_TIME_ZONE,
  SEND_AT_MINUTES,
  WINDOW_MS,
  RUN_EVERY_MINUTES,
  MAX_SUGGESTIONS,
  CRON_SCHEDULE: `*/${RUN_EVERY_MINUTES} * * * *`,
  allZones,
  canonicalZone,
  suggestZones,
  localClock,
  isDue,
  nextDelivery,
  channelsOf,
  readList,
  toggleChannel,
  createDailyJob,
};
