/**
 * modelManager.js
 *
 * Retrieves up to 8 free, text-output, chat-capable models from OpenRouter
 * daily and caches them to disk. Models are sorted by:
 *   1. Roleplay / character suitability (tagged category)
 *   2. Popularity proxy   (recency — newer = more actively maintained/used)
 *   3. Speed proxy        (smaller context window = lighter model = faster)
 *   4. Efficiency         (stable tiebreaker via model ID)
 *
 * Exports:
 *   getFreeModels()    — returns the in-memory list, hydrating from disk or
 *                        network as needed. A list on disk is fetched again once
 *                        it is 24 h old; if that fetch fails the old list is used
 *                        and the fetch is tried again an hour later
 *   refreshModels()    — forces a fresh network fetch and rewrites the cache
 *   clearMemoryCache() — resets the in-memory cache (useful for testing)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const engagement = require('./engagement');   // for the one crash-safe file writer
const { PROVIDERS, credential } = require('./providers');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const CACHE_FILE = path.join(__dirname, '.model_cache.json');
// A longer list is cheap: models that are rate-limited or unusable fail in
// milliseconds, and llm.js remembers recent failures. It only needs enough
// runway that a bad day for a few free models doesn't exhaust the waterfall.
const MAX_MODELS = 8;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
// How long an out-of-date list is used after a failed fetch before fetching is tried again.
const STALE_HOLD_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
const ROLEPLAY_CATEGORY = 'roleplay';
// Bump whenever the filtering/ranking rules change so a cache written by older
// rules (which may hold models that can't chat) is refetched instead of trusted.
const CACHE_VERSION = 2;

// ---------------------------------------------------------------------------
// OpenRouter request config
// ---------------------------------------------------------------------------

/**
 * Builds axios request config with a freshly-read API key.
 * Reading lazily (rather than at module load) ensures dotenv has had time to
 * populate process.env, and gives a clear error if the key is ever absent
 * rather than silently sending "Bearer undefined".
 *
 * @param {object} params  Optional query-string parameters.
 */
function buildRequestConfig(params = {}) {
    const key = credential('openrouter');
    if (!key) throw new Error(`${PROVIDERS.openrouter.keyEnv} is not set in the environment.`);

    return {
        params,
        timeout: FETCH_TIMEOUT_MS,
        headers: {
            Authorization: `Bearer ${key}`,
            ...PROVIDERS.openrouter.headers,
        },
    };
}

// ---------------------------------------------------------------------------
// Model filtering helpers
// ---------------------------------------------------------------------------

/**
 * Returns true if prompt AND completion pricing are both zero.
 * parseFloat(undefined) === NaN, and NaN === 0 is false, so models
 * with missing pricing fields are correctly treated as non-free.
 */
function isFreeModel(model) {
    const { prompt, completion } = model.pricing ?? {};
    return parseFloat(prompt) === 0 && parseFloat(completion) === 0;
}

/**
 * Returns false for models that cannot hold an ordinary chat. OpenRouter lists
 * some "constrained decoding" tool-call models whose only supported parameters
 * are `tools` and `tool_choice`: they reject a plain chat request outright
 * (HTTP 400) and are listed as text-output models, so they used to rank first.
 * A chat model must accept a token limit. Models with no parameter list at all
 * are given the benefit of the doubt.
 */
function isChatCapable(model) {
    const params = model.supported_parameters;
    if (!Array.isArray(params)) return true;
    return params.includes('max_tokens') || params.includes('max_completion_tokens');
}

/** Returns true if the model emits only plain text (no images, audio, etc.). */
function isTextOnly(model) {
    const out = model.architecture?.output_modalities ?? [];
    return out.length > 0 && out.every(mod => mod === 'text');
}

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

/**
 * Fetches raw model objects from OpenRouter, optionally filtered by category.
 *
 * @param {string|null} category  OpenRouter category slug, or null for all.
 * @returns {Promise<object[]>}   Raw model objects.
 */
async function fetchModels(category = null) {
    const params = category ? { category } : {};
    const response = await axios.get(
        PROVIDERS.openrouter.modelsUrl,
        buildRequestConfig(params),
    );
    return response.data?.data ?? [];
}

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

/**
 * Filters to free, text-only, chat-capable models, deduplicates, ranks, and
 * returns the top MAX_MODELS IDs.
 *
 * Sorting priority:
 *   1. Roleplay-tagged first       (rpIds membership)
 *   2. Recency (created DESC)      — popularity proxy
 *   3. Context length (ASC)        — speed proxy (smaller = faster)
 *   4. Model ID (ASC)              — stable tiebreaker
 *
 * @param {object[]}    models  Raw model objects from the API.
 * @param {Set<string>} rpIds   IDs returned by the roleplay category query.
 * @returns {string[]}          Ordered list of model ID strings.
 */
function rankModels(models, rpIds) {
    const seen = new Set();

    return models
        .filter(m => {
            if (!m?.id) return false;
            if (!isFreeModel(m)) return false;
            if (!isTextOnly(m)) return false;
            if (!isChatCapable(m)) return false;
            if (seen.has(m.id)) return false;
            seen.add(m.id);
            return true;
        })
        .sort((a, b) => {
            // 1. Roleplay-tagged first
            const rpDiff = (rpIds.has(b.id) ? 1 : 0) - (rpIds.has(a.id) ? 1 : 0);
            if (rpDiff !== 0) return rpDiff;

            // 2. Popularity proxy: newer models first
            const createdDiff = (b.created ?? 0) - (a.created ?? 0);
            if (createdDiff !== 0) return createdDiff;

            // 3. Speed proxy: smaller context window first
            const ctxDiff = (a.context_length ?? Infinity) - (b.context_length ?? Infinity);
            if (ctxDiff !== 0) return ctxDiff;

            // 4. Stable tiebreaker
            return a.id.localeCompare(b.id);
        })
        .slice(0, MAX_MODELS)
        .map(m => m.id);
}

// ---------------------------------------------------------------------------
// Cache — disk persistence
// ---------------------------------------------------------------------------

function readCache() {
    try {
        // Single syscall; ENOENT is caught below alongside parse errors.
        const raw = fs.readFileSync(CACHE_FILE, 'utf8');
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

/**
 * Persists the model list atomically, so that a process killed mid-write
 * does not leave a corrupt cache.
 */
function writeCache(models) {
    const payload = JSON.stringify({ version: CACHE_VERSION, fetchedAt: Date.now(), models }, null, 2);
    try {
        engagement.writeFileAtomically(CACHE_FILE, payload);
    } catch (err) {
        // Non-fatal — the in-memory list remains valid for this session.
        console.error('[ModelManager] Failed to write model cache:', err.message);
    }
}

/**
 * Returns true when the cache is structurally valid and contains only non-empty
 * strings — preventing a tampered or truncated file from injecting bad values
 * into inference calls. It says nothing about age.
 */
function isCacheWellFormed(cache) {
    if (!cache) return false;
    if (cache.version !== CACHE_VERSION) return false;
    if (typeof cache.fetchedAt !== 'number') return false;
    if (!Array.isArray(cache.models) || cache.models.length === 0) return false;
    return cache.models.every(m => typeof m === 'string' && m.length > 0);
}

/** Returns true when the cache is well formed and has not expired. */
function isCacheValid(cache) {
    return isCacheWellFormed(cache) && Date.now() - cache.fetchedAt < CACHE_TTL_MS;
}

// ---------------------------------------------------------------------------
// In-memory cache — avoids repeated disk reads on each inference call
// ---------------------------------------------------------------------------

/** @type {string[] | null} */
let _memoryCache = null;
/** When the in-memory list is an old one kept after a failed fetch, the time to try again; otherwise 0. */
let _retryAt = 0;

// ---------------------------------------------------------------------------
// Refresh lock — prevents concurrent fetches when multiple callers race on a
// stale cache. All concurrent callers share the same in-flight Promise.
// ---------------------------------------------------------------------------

/** @type {Promise<string[]> | null} */
let _refreshInFlight = null;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Forces a fresh fetch from OpenRouter, ranks results, persists to disk,
 * updates the in-memory cache, and returns the ordered model ID list.
 *
 * Concurrent calls are coalesced — only one network fetch runs at a time.
 *
 * @returns {Promise<string[]>}
 */
async function refreshModels() {
    if (_refreshInFlight) return _refreshInFlight;

    _refreshInFlight = (async () => {
        console.log('[ModelManager] Fetching free models from OpenRouter…');

        const [roleplayRaw, allRaw] = await Promise.all([
            fetchModels(ROLEPLAY_CATEGORY).catch(err => {
                console.warn(
                    '[ModelManager] Roleplay-category fetch failed, continuing without it:',
                    err.message,
                );
                return [];
            }),
            // If the broad fetch fails there is nothing to rank — propagate.
            fetchModels(),
        ]);

        const rpIds = new Set(roleplayRaw.map(m => m.id));
        // Roleplay results lead the merged array so deduplication in rankModels
        // always retains the roleplay copy when IDs overlap.
        const merged = [...roleplayRaw, ...allRaw];
        const ranked = rankModels(merged, rpIds);

        if (ranked.length === 0) {
            throw new Error('[ModelManager] No suitable free text-only models found.');
        }

        writeCache(ranked);
        _memoryCache = ranked;
        _retryAt = 0;
        console.log('[ModelManager] Model list refreshed:', ranked);
        return ranked;
    })().finally(() => {
        _refreshInFlight = null;
    });

    return _refreshInFlight;
}

/**
 * Returns the ordered list of free model IDs, consulting (in order):
 *   1. In-memory cache  — no I/O
 *   2. Disk cache       — single file read, fully validated
 *   3. OpenRouter API   — network fetch, updates both caches
 *
 * If the fetch fails and the disk holds an out-of-date but well-formed list,
 * that list is returned and kept for STALE_HOLD_MS before fetching again.
 *
 * @returns {Promise<string[]>}
 * @throws When the fetch fails and there is no list to fall back on.
 */
async function getFreeModels() {
    if (_memoryCache && (_retryAt === 0 || Date.now() < _retryAt)) return _memoryCache;

    const disk = readCache();
    if (isCacheValid(disk)) {
        _memoryCache = disk.models;
        _retryAt = 0;
        return disk.models;
    }

    try {
        return await refreshModels();
    } catch (err) {
        if (!isCacheWellFormed(disk)) throw err;
        console.warn('[ModelManager] Could not refresh the model list; using the old one for now:', err.message);
        _memoryCache = disk.models;
        _retryAt = Date.now() + STALE_HOLD_MS;
        return disk.models;
    }
}

/**
 * Clears the in-memory cache, forcing the next getFreeModels() call to
 * re-validate against disk or refetch from the network.
 * Primarily useful in tests.
 */
function clearMemoryCache() {
    _memoryCache = null;
    _retryAt = 0;
}

module.exports = { getFreeModels, refreshModels, clearMemoryCache };
