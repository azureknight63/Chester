/**
 * timeZones.js
 *
 * The time zone names offered as someone types one (`/daily timezone`, `/engage hours timezone`), and the
 * spelling a typed name is stored under. Whether a name is a real zone is engagement.isValidTimeZone's
 * business (Intl decides); this only chooses which names to show.
 */

'use strict';

const engagement = require('./engagement');
const { MAX_CHOICES, offerChoices } = require('./commandReply');

const MAX_ZONE_NAME_LENGTH = 64;   // the longest IANA names are about 30 characters: this is the most a command takes

// Names people use that Intl accepts but does not list: UTC, and the modern spelling of six zones that it
// lists only under their older one (Asia/Calcutta, Europe/Kiev, America/Godthab, Asia/Rangoon, Asia/Saigon,
// Pacific/Enderbury).
const EXTRA_ZONES = ['UTC', 'Asia/Kolkata', 'Europe/Kyiv', 'America/Nuuk', 'Asia/Yangon', 'Asia/Ho_Chi_Minh', 'Pacific/Kanton'];
// What is offered before anything is typed: zones on several continents, Eastern first (what /daily has always used).
const COMMON_ZONES = [
  'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/Sao_Paulo', 'UTC',
  'Europe/London', 'Europe/Paris', 'Europe/Berlin', 'Africa/Lagos', 'Asia/Kolkata', 'Asia/Singapore', 'Asia/Tokyo',
  'Australia/Sydney', 'Pacific/Auckland',
];

let zones = null;
/**
 * Every zone name offered, sorted: Intl's own list (valid by definition, so not checked again) and the
 * EXTRA_ZONES that Intl accepts. Built once. `names` is frozen, so that no caller can change what the next one gets;
 * `lower` holds the same names in lower case, in the same order, and `byLower` finds a name from its lower-case form.
 */
function zoneIndex() {
  if (!zones) {
    const listed = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
    const extra = EXTRA_ZONES.filter((z) => engagement.isValidTimeZone(z));
    const names = Object.freeze([...new Set([...listed, ...extra])].sort());
    const lower = names.map((z) => z.toLowerCase());
    zones = { names, lower, byLower: new Map(lower.map((z, i) => [z, names[i]])) };
  }
  return zones;
}

/** Every zone name offered (a frozen array). */
const allZones = () => zoneIndex().names;

/**
 * A zone as it should be stored: the spelling in the list when it is there (in any case), else Intl's own. Null if unknown.
 * The list is asked first and Intl only about a name that is not in it, so that no case variant of a listed name is
 * added to the (unbounded) set of names engagement.isValidTimeZone remembers.
 */
function canonicalZone(input) {
  const typed = String(input ?? '').trim();
  const listed = zoneIndex().byLower.get(typed.toLowerCase());
  if (listed) return listed;
  if (!engagement.isValidTimeZone(typed)) return null;
  return new Intl.DateTimeFormat('en-GB', { timeZone: typed }).resolvedOptions().timeZone;
}

/** Zone names for the autocomplete: the common ones before anything is typed, else those containing what was typed. */
function suggestZones(typed) {
  const q = String(typed ?? '').trim().toLowerCase().replace(/\s+/g, '_');
  if (!q) return COMMON_ZONES.filter((z) => engagement.isValidTimeZone(z)).slice(0, MAX_CHOICES);
  const { names, lower } = zoneIndex();
  const found = [];
  for (let i = 0; i < names.length && found.length < MAX_CHOICES; i += 1) {
    if (lower[i].includes(q)) found.push(names[i]);
  }
  return found;
}

/** The same, as autocomplete choices (a name and its value are the zone). */
const zoneChoices = (typed) => suggestZones(typed).map((z) => ({ name: z, value: z }));

/** Answers the autocomplete of a command's `timezone` option; any other option gets no suggestions. */
function zoneAutocomplete(interaction) {
  const focused = interaction.options.getFocused(true);
  return offerChoices(interaction, focused?.name === 'timezone' ? zoneChoices(focused.value) : []);
}

module.exports = {
  MAX_ZONE_NAME_LENGTH,
  EXTRA_ZONES,
  COMMON_ZONES,
  allZones,
  canonicalZone,
  suggestZones,
  zoneChoices,
  zoneAutocomplete,
};
