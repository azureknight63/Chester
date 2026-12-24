'use strict';

/**
 * analytics.js
 *
 * Anonymous, privacy-safe usage statistics store for Chester.
 *
 * Design principles:
 *   - No PII: a guild ID is stored only as a short keyed hash (HMAC with a random
 *     secret that is kept in ANALYTICS_FILE and is never part of a snapshot);
 *     usernames and user IDs are never touched.
 *   - In-memory + persistent: counters live in memory and are written to
 *     ANALYTICS_FILE within DEBOUNCE_MS of a change, so a restart keeps the week's data.
 *   - Weekly reset: getSnapshotAndReset() returns the current window's stats,
 *     clears counters, and records previousServerCount for WoW comparison.
 *   - Uptime ticks are persisted with the rest, so they carry across restarts: only
 *     the minutes during which the bot is not running go uncounted.
 */

const fsp = require('node:fs').promises;
const path = require('node:path');
const crypto = require('node:crypto');
const engagement = require('./engagement');
const { firstLine } = require('./engagementLog');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const ANALYTICS_FILE = path.join(__dirname, 'analytics_data.json');
const DEBOUNCE_MS = 2_000; // the longest a change waits before it is written

// ---------------------------------------------------------------------------
// Internal state
// ---------------------------------------------------------------------------

/** @returns {object} A fresh, zeroed-out stats structure. */
function makeEmptyStats() {
    return {
        // Slash commands: { commandName: count }
        commandCounts: {},
        // Chat interactions: { guildHash: count }
        chatByGuild: {},
        // Total chat interactions across all guilds
        chatTotal: 0,
        // LLM inference outcomes
        llmSuccess: 0,
        llmFailure: 0,
        // LLM model usage: { modelId: count }
        modelCounts: {},
        // Uptime heartbeat ticks (each tick = 1 minute)
        uptimeTicks: 0,
        // Timestamp (ISO) when this window started
        windowStart: new Date().toISOString(),
        // Server count from the prior week (for WoW comparison)
        previousServerCount: null,
    };
}

let _stats = makeEmptyStats();
let _persistTimer = null;
let _initialized = false;
let _hashKey = null;   // the secret of the guild hashes: made on first use, kept in the data file

// ---------------------------------------------------------------------------
// Hashing (privacy)
// ---------------------------------------------------------------------------

/**
 * Returns a 12-character keyed hash of the input string, stored in place of a guild ID.
 * The key is random and secret, so knowing an ID is not enough to work out its hash from
 * what a report shows. An ID keeps its hash for as long as the data file keeps the key.
 *
 * @param {string} value
 * @returns {string}
 */
function anonymizeId(value) {
    _hashKey ??= crypto.randomBytes(32).toString('hex');
    return crypto
        .createHmac('sha256', _hashKey)
        .update(String(value))
        .digest('hex')
        .slice(0, 12);
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/**
 * Schedules a disk write within DEBOUNCE_MS. Mutations made while one is waiting go out
 * with it; they do not put it off, so steady traffic cannot keep it from being written.
 */
function schedulePersist() {
    if (_persistTimer) return;
    _persistTimer = setTimeout(async () => {
        _persistTimer = null;
        await _persistNow();
    }, DEBOUNCE_MS);
}

/** Immediately writes the current stats to disk: whole or not at all, readable by the bot's own user only. */
async function _persistNow() {
    try {
        engagement.writeFileAtomically(ANALYTICS_FILE, JSON.stringify({ ..._stats, hashKey: _hashKey }, null, 2));
    } catch (err) {
        console.error('[Analytics] Failed to persist stats:', err.message);
    }
}

/**
 * Loads stats from disk. Falls back to a fresh object if the file is missing
 * or corrupt. Called once at startup.
 */
async function _load() {
    try {
        const raw = await fsp.readFile(ANALYTICS_FILE, 'utf8');
        const { hashKey, ...saved } = JSON.parse(raw);
        _hashKey = typeof hashKey === 'string' && hashKey ? hashKey : null;
        // Merge with defaults so new fields added in future versions are present.
        _stats = Object.assign(makeEmptyStats(), saved);
    } catch (err) {
        // A missing file is a first run. Anything else is said, since the next write replaces what is there.
        if (err?.code !== 'ENOENT') console.error('[Analytics] Could not load the saved stats, so they start from zero:', firstLine(err));
        _stats = makeEmptyStats();
    }
    _initialized = true;
}

// ---------------------------------------------------------------------------
// Lazy initialisation guard
// ---------------------------------------------------------------------------

let _initPromise = null;

/**
 * Ensures the store is loaded from disk before the first mutation.
 * Subsequent calls resolve immediately.
 */
async function ensureInitialized() {
    if (_initialized) return;
    if (!_initPromise) _initPromise = _load();
    await _initPromise;
}

// ---------------------------------------------------------------------------
// Public API — recording
// ---------------------------------------------------------------------------

/**
 * Records one slash command invocation.
 * @param {string} commandName
 */
async function recordCommand(commandName) {
    await ensureInitialized();
    const key = String(commandName);
    _stats.commandCounts[key] = (_stats.commandCounts[key] ?? 0) + 1;
    schedulePersist();
}

/**
 * Records one chat interaction on a guild.
 * The guild ID is anonymised before storage.
 * @param {string|null} guildId  Discord guild Snowflake (or null for DMs).
 */
async function recordChat(guildId) {
    await ensureInitialized();
    const key = guildId ? anonymizeId(guildId) : '__dm__';
    _stats.chatByGuild[key] = (_stats.chatByGuild[key] ?? 0) + 1;
    _stats.chatTotal += 1;
    schedulePersist();
}

/**
 * Records the outcome of one LLM inference call.
 * @param {boolean} success
 * @param {string|null} [modelName]  The model ID returned by llm.chat(), if known.
 */
async function recordLlmCall(success, modelName = null) {
    await ensureInitialized();
    if (success) {
        _stats.llmSuccess += 1;
    } else {
        _stats.llmFailure += 1;
    }
    if (modelName && typeof modelName === 'string') {
        _stats.modelCounts[modelName] = (_stats.modelCounts[modelName] ?? 0) + 1;
    }
    schedulePersist();
}

/**
 * Records one uptime heartbeat tick (expected: called every minute by a cron).
 */
async function recordUptimeTick() {
    await ensureInitialized();
    _stats.uptimeTicks += 1;
    schedulePersist();
}

// ---------------------------------------------------------------------------
// Public API — snapshot / reset
// ---------------------------------------------------------------------------

/**
 * Returns the current live stats object (shallow copy). For tests / health checks.
 * @returns {object}
 */
async function getStats() {
    await ensureInitialized();
    return { ..._stats };
}

/**
 * Snapshots the current week's stats, resets counters, and persists the
 * cleared state. Call this at report time (weekly cron).
 *
 * @param {number} currentServerCount  Live guild count from discord client.
 * @returns {object}  The snapshot (pre-reset) for report generation.
 */
async function getSnapshotAndReset(currentServerCount) {
    await ensureInitialized();

    const snapshot = {
        ..._stats,
        currentServerCount: typeof currentServerCount === 'number' ? currentServerCount : null,
    };

    // Reset for the next window, carrying forward previousServerCount.
    _stats = makeEmptyStats();
    _stats.previousServerCount = typeof currentServerCount === 'number' ? currentServerCount : null;

    // Flush immediately — don't wait for the debounce.
    if (_persistTimer) {
        clearTimeout(_persistTimer);
        _persistTimer = null;
    }
    await _persistNow();

    return snapshot;
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
    recordCommand,
    recordChat,
    recordLlmCall,
    recordUptimeTick,
    getStats,
    getSnapshotAndReset,
    // Exported for testing only:
    _resetForTesting: () => {
        _stats = makeEmptyStats();
        _initialized = false;
        _initPromise = null;
        _hashKey = null;
        if (_persistTimer) { clearTimeout(_persistTimer); _persistTimer = null; }
    },
};
