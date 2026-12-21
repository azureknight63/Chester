/**
 * timeZones.js
 *
 * The time zone names offered as someone types one (`/daily timezone`, `/engage hours timezone`), and the
 * spelling a typed name is stored under. Whether a name is a real zone is engagement.isValidTimeZone's
 * business (Intl decides); this only chooses which names to show.
 */

'use strict';

const engagement = require('./engagement');

const MAX_SUGGESTIONS = 25;   // Discord's limit for autocomplete

// Names people use that Intl accepts but does not list among its own (it lists the older spelling).
const EXTRA_ZONES = ['UTC', 'Asia/Kolkata', 'Europe/Kyiv', 'America/Nuuk', 'Asia/Yangon', 'Asia/Ho_Chi_Minh', 'Pacific/Kanton'];
// What is offered before anything is typed: zones on several continents, Eastern first (what /daily has always used).
const COMMON_ZONES = [
  'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/Sao_Paulo', 'UTC',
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

/** The same, as autocomplete choices (a name and its value are the zone). */
const zoneChoices = (typed) => suggestZones(typed).map((z) => ({ name: z, value: z }));

module.exports = {
  MAX_SUGGESTIONS,
  EXTRA_ZONES,
  COMMON_ZONES,
  allZones,
  canonicalZone,
  suggestZones,
  zoneChoices,
};
