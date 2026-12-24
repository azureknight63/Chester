/**
 * llm.js
 *
 * LLM inference helper for Chester.
 *
 * Provider and model selection:
 *   1. Providers are tried fastest first (groq, cerebras, openrouter), or in the
 *      order of LLM_PROVIDERS when set (see providers.js). A provider with no API
 *      key is skipped, never contacted.
 *   2. OpenRouter contributes the cached free-model ranking (refreshed daily by
 *      modelManager) plus a hard fallback; every other provider contributes its
 *      configured model(s).
 *   3. Candidates are tried in that order, but anything that failed recently goes
 *      to the back of the queue, and is rested for longer each time it keeps
 *      failing. A rate limit, a server error, a host that could not be reached or
 *      a request refused for what was in it (400, 413, 422) rests briefly (1, 2,
 *      4 ... up to 10 min; TRANSIENT_REST), except that a 429's Retry-After
 *      decides when it sends one. A timeout, an empty reply or another 4xx rests
 *      30 min, 1 h, 2 h ... up to 24 h (STRUCTURAL_REST). That memory survives
 *      restarts. A provider whose key was rejected, which has no usable quota or
 *      whose daily quota is spent rests as a whole.
 *   4. Throw only if every candidate fails, or the overall deadline passes.
 *
 * Every attempt has a hard wall-clock limit. axios's own `timeout` only measures
 * silence on the socket, and OpenRouter keeps the connection alive while a slow
 * model works, so on its own it never fires. That is how one reply once took six
 * minutes.
 *
 * The daily refresh cron is registered here so this module is the single
 * entry point for all LLM concerns.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const cron = require('node-cron');
const engagement = require('./engagement');   // for the one crash-safe file writer
const { getFreeModels, refreshModels } = require('./modelManager');
const {
  PROVIDERS,
  DEFAULT_OPENROUTER_FALLBACK,
  blamesReasoning,
  withoutReasoning,
  safeText,
  requestedProviders,
  openrouterFallback,
  credential,
  configuredModels,
  servedId,
  reasoningParams,
} = require('./providers');

// ---------------------------------------------------------------------------
// Config defaults — read lazily at call time so dotenv has already run.
// See createClient() comment for the full rationale.
// ---------------------------------------------------------------------------

// Wall-clock limit for one model attempt, and for a whole chat() call. Good free
// models answered in 5-18s with low reasoning effort; the ones that need longer
// are the ones that made replies take minutes.
const DEFAULT_MODEL_TIMEOUT_MS = 30_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 90_000;
// Don't start another attempt with less than this left of the overall budget.
const MIN_ATTEMPT_MS = 3_000;
// A timeout counts against a model only if the attempt had at least this share of the per-model
// limit: one cut short because earlier attempts used the overall budget says nothing about it.
const FAIR_SHARE = 0.9;
// What a reply is asked for when the caller does not say.
const DEFAULT_MAX_TOKENS = 1024;
const DEFAULT_TEMPERATURE = 0.8;
// The largest response that is read. A chat completion is a few kilobytes.
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
// `err.code` of an attempt that ran out of time.
const TIMEOUT_CODE = 'LLM_TIMEOUT';

// A failed model is tried last until its rest period ends. Every consecutive
// failure doubles the rest, up to a cap; a success clears it. Rate limits, server
// errors and an unreachable host are transient, so they rest briefly, and so does
// a request refused for what was in it; a timeout, an empty reply or another 4xx
// usually means the model is unsuited or gone.
const TRANSIENT_REST = { base: 60_000, cap: 10 * 60_000 };
const STRUCTURAL_REST = { base: 30 * 60_000, cap: 24 * 60 * 60_000 };
// Statuses that are about what was sent (malformed, too large, unacceptable) more than about the model.
// Anyone can write a message that draws one, so they must not bench a model for hours.
const REQUEST_STATUSES = new Set([400, 413, 422]);
const HEALTH_RETENTION_MS = 7 * 24 * 60 * 60_000;
// When a 429 says how long to wait (Retry-After), believe it, within sane bounds.
const RETRY_AFTER_MIN_MS = 30_000;
const RETRY_AFTER_MAX_MS = 12 * 60 * 60_000;

/**
 * served id (see providers.servedId) -> { failures, until, failedAt }, the last two in epoch ms
 * (failedAt only for failures of this process). Loaded lazily from disk.
 */
const health = new Map();
let healthLoaded = false;

/** Served ids whose host refused the reasoning parameters: they are not sent there again until a restart. */
const noReasoning = new Set();

/** provider -> epoch ms until which the whole provider is tried last. In memory only. */
const providerRest = new Map();

/** One-time log lines, so a permanent condition does not repeat on every chat. */
const noted = new Set();
function noteOnce(key, log) {
  if (noted.has(key)) return;
  noted.add(key);
  log();
}

/** Where the memory lives; LLM_HEALTH_FILE=off keeps it in memory only. Read lazily. */
function healthFile() {
  const f = process.env.LLM_HEALTH_FILE ?? path.join(__dirname, '.model_health.json');
  return f === 'off' ? null : f;
}

function loadHealth() {
  if (healthLoaded) return;
  healthLoaded = true;
  const file = healthFile();
  if (!file) return;
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [id, h] of Object.entries(saved)) {
      if (typeof h?.failures === 'number' && typeof h?.until === 'number'
        && h.until > Date.now() - HEALTH_RETENTION_MS) {
        health.set(id, { failures: h.failures, until: h.until });
      }
    }
  } catch { /* no file yet, or unreadable: start fresh */ }
}

function saveHealth() {
  const file = healthFile();
  if (!file) return;
  try {
    engagement.writeFileAtomically(file, JSON.stringify(Object.fromEntries(health), null, 2));
  } catch (err) {
    console.error('[LLM] Could not save model health:', err.message);   // non-fatal
  }
}

const providerResting = (provider) => (providerRest.get(provider) ?? 0) > Date.now();
const isResting = (c) => (health.get(c.id)?.until ?? 0) > Date.now() || providerResting(c.provider);

/** Milliseconds a 429's Retry-After asks for (seconds or an HTTP date), or null when absent. */
function retryAfterMs(err) {
  const headers = err.response?.headers;
  const raw = headers?.['retry-after'] ?? headers?.get?.('retry-after');
  if (raw === undefined || raw === null || raw === '') return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(String(raw));
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

function msUntilNextUtcMidnight() {
  const now = new Date(Date.now());
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime();
}

/** Rest a whole provider: its candidates are tried after everyone else's. */
function restProvider(provider, ms, why) {
  providerRest.set(provider, Date.now() + ms);
  console.warn(`[LLM] ${PROVIDERS[provider].label}: ${why}; trying other providers first for ${Math.round(ms / 60_000)} min.`);
}

/** Whether the request got no answer at all (DNS, a refused or reset connection), leaving axios's own timeout aside. */
const neverAnswered = (err) => Boolean(err.request) && !err.response && err.code !== 'ECONNABORTED';

/** Whether a failure is likely to pass by itself, so that the model should only rest briefly. */
function isTransient(err) {
  const status = err.response?.status;
  return status === 429 || status >= 500 || REQUEST_STATUSES.has(status) || neverAnswered(err);
}

/** OpenRouter's daily cap is on free models only: a fallback the operator pays for is not stopped by it. */
function isPaidFallback(model) {
  return model === openrouterFallback() && model !== DEFAULT_OPENROUTER_FALLBACK && !model.endsWith(':free');
}

/**
 * Remembers a failed attempt.
 *
 * @param {number} attemptStart  When the attempt began, in epoch ms.
 * @returns {null|function(object): boolean}  When the failure condemns more than this model, a test for
 *          the candidates that would fail the same way.
 */
function recordFailure(candidate, err, attemptStart) {
  const { id, provider } = candidate;
  const status = err.response?.status;
  const body = JSON.stringify(err.response?.data ?? '').toLowerCase();

  // A rejected key or an empty account condemns the provider and says nothing about the model, so only
  // the provider rests, in memory: once the key or the bill is put right, a restart is a clean start.
  if (status === 401 || status === 402) {
    restProvider(provider, STRUCTURAL_REST.base, status === 401 ? 'API key rejected' : 'no usable quota');
    return (c) => c.provider === provider;
  }

  let condemned = null;
  if (status === 429 && body.includes('free-models-per-day')) {
    // OpenRouter's daily cap is per account, so every :free model is dead until 00:00 UTC.
    restProvider(provider, msUntilNextUtcMidnight(), 'daily free-model quota spent');
    condemned = (c) => c.provider === provider && !isPaidFallback(c.model);
  }

  const rest = isTransient(err) ? TRANSIENT_REST : STRUCTURAL_REST;
  const previous = health.get(id);
  // Attempts that were in flight together fail together: that is one failure, not several in a row.
  const together = previous?.failedAt > attemptStart;
  const failures = together ? previous.failures : (previous?.failures ?? 0) + 1;
  let ms = Math.min(rest.cap, rest.base * 2 ** (failures - 1));
  if (status === 429) {
    const hinted = retryAfterMs(err);
    if (hinted !== null) ms = Math.min(RETRY_AFTER_MAX_MS, Math.max(RETRY_AFTER_MIN_MS, hinted));
  }
  const now = Date.now();
  health.set(id, { failures, until: together ? Math.max(previous.until, now + ms) : now + ms, failedAt: now });
  saveHealth();
  return condemned;
}

function recordSuccess(candidate) {
  providerRest.delete(candidate.provider);   // it answered, so whatever rested the provider is over
  if (health.delete(candidate.id)) saveHealth();
}

/**
 * Human-readable reason for a failure. A 401, 402 and 404 look alike from the
 * call site but have different fixes, so each says what to do.
 */
function explain(err, provider) {
  const cfg = PROVIDERS[provider];
  // One short line without the key: a host may echo back what it was sent.
  const detail = safeText(err.response?.data?.error?.message ?? err.message, credential(provider));
  switch (err.response?.status) {
    case 401: return `${cfg.label} rejected the API key (check ${cfg.keyEnv}): ${detail}`;
    case 402: return `${cfg.label} reports no usable quota, so billing or credit is needed: ${detail}`;
    case 404: return `model not found, so its slug may have been retired (run npm run check:providers): ${detail}`;
    default: return detail;
  }
}

const envMs = (name, fallback) => {
  const n = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** The wall-clock limit for one attempt when the caller does not give one. */
const modelTimeoutMs = () => envMs('LLM_TIMEOUT_MS', DEFAULT_MODEL_TIMEOUT_MS);

// ---------------------------------------------------------------------------
// Which providers are in play
// ---------------------------------------------------------------------------

/**
 * The `providers` option of chat() / isAvailable(): a list that narrows the chain, or null for
 * no narrowing. Anything else throws: a string or a Set quietly meaning "everyone" would send
 * optional work to exactly the provider it was meant to keep off.
 */
function allowedProviders(opts) {
  const providers = opts?.providers;
  if (providers === undefined || providers === null) return null;
  if (!Array.isArray(providers)) throw new TypeError('[LLM] The "providers" option must be an array of provider names.');
  return providers;
}

/** The `skipResting` option of chat(): true or false (absent means false). Anything else throws, for the same reason. */
function skipRestingOption(opts) {
  const value = opts?.skipResting;
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new TypeError('[LLM] The "skipResting" option must be true or false.');
  return value;
}

/** `err.code` on the errors chat() throws on purpose, so callers can tell them from a failed model. */
const LLM_ERROR_CODES = Object.freeze({ NO_PROVIDER: 'LLM_NO_PROVIDER', UNAVAILABLE: 'LLM_UNAVAILABLE' });

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** Why no provider can be used: the keys that are missing, or that none of the allowed ones is in the chain. */
function noProviderReason(names, only) {
  if (names.length) return names.map((n) => `${PROVIDERS[n].keyEnv} is not set in the environment.`).join(' ');
  if (only) return `None of the allowed providers (${only.join(', ') || 'none'}) is enabled in LLM_PROVIDERS.`;
  return `LLM_PROVIDERS names no known provider (known: ${Object.keys(PROVIDERS).join(', ')}).`;
}

/** One attempt: a provider's model and the id it is served (and remembered) under. */
const candidateOf = (provider, model) => ({ provider, model, id: servedId(provider, model) });

/**
 * The providers to use right now: those named by LLM_PROVIDERS (DEFAULT_PROVIDERS:
 * groq, cerebras, openrouter when unset) that also have an API key. Others are
 * skipped, and one that was named is said so once.
 *
 * @param {string[]|null} [only]  Narrow the operator's chain to these providers for one
 *                                call (the order stays the operator's). The "providers in
 *                                use" note is then not logged: it describes the whole chain.
 * @returns {{ active: string[], names: string[] }}  `names` are the providers in play (the chain,
 *          narrowed by `only`); `active` are those of them that have a key.
 */
function activeProviders(only = null) {
  const requested = requestedProviders();
  const { unknown, explicit } = requested;
  const names = only ? requested.names.filter((n) => only.includes(n)) : requested.names;
  for (const name of unknown) {
    noteOnce(`unknown:${name}`, () => console.warn(
      `[LLM] LLM_PROVIDERS names unknown provider "${name}"; ignoring it. Known: ${Object.keys(PROVIDERS).join(', ')}.`));
  }
  const active = [];
  for (const name of names) {
    if (credential(name)) {
      active.push(name);
    } else if (explicit) {
      // Named on purpose but unusable: probably a mistake. A provider that is only
      // in the default order and has no key is just not set up yet, so stay quiet.
      noteOnce(`nokey:${name}`, () => console.warn(
        `[LLM] Provider "${name}" is in LLM_PROVIDERS but ${PROVIDERS[name].keyEnv} is not set; skipping it.`));
    }
  }
  if (active.length && !only) {
    noteOnce(`active:${active.join()}`, () => console.log(`[LLM] Providers in use, in order: ${active.join(', ')}.`));
  }
  return { active, names };
}

/** The { provider, model, id } attempts one provider offers, best first. */
async function candidatesFor(provider) {
  const make = (model) => candidateOf(provider, model);
  if (!PROVIDERS[provider].ranked) return configuredModels(provider).map(make);

  // Read lazily: OPENROUTER_FALLBACK_MODEL may be set in .env.
  const fallbackModel = openrouterFallback();
  let freeModels;
  try {
    freeModels = await getFreeModels();
  } catch (err) {
    console.warn('[LLM] Could not load model list, going straight to fallback:', err.message);
    freeModels = [];
  }
  // A Set drops the fallback if it is already in the ranked list.
  return [...new Set([...freeModels, fallbackModel])].map(make);
}

/**
 * The attempts in order: every candidate that has not failed recently, provider by
 * provider, then the ones that have as a last resort. It is a generator so that a
 * provider's candidates (for OpenRouter, a network-backed model list) are only
 * looked up once the chain actually reaches that provider; when the first host
 * answers, the rest cost nothing. Whether a candidate is resting is asked as the
 * chain reaches it, so one whose provider was just condemned goes to the back.
 *
 * With `skipResting` the resting ones are never offered, not even last: a provider that is
 * resting is passed over before its candidates are looked up at all, so optional work
 * neither leans on it nor pays for OpenRouter's model list while it rests.
 */
async function* waterfall(active, { skipResting = false } = {}) {
  const resting = [];
  for (const provider of active) {
    if (skipResting && providerResting(provider)) continue;
    for (const candidate of await candidatesFor(provider)) {
      if (isResting(candidate)) resting.push(candidate);
      else yield candidate;
    }
  }
  // Optional work never leans on a candidate that is resting: it simply does not run.
  if (skipResting) return;
  yield* resting;
}

// ---------------------------------------------------------------------------
// HTTP client factory
// ---------------------------------------------------------------------------

/**
 * Builds an axios instance for one provider with a freshly-read API key.
 * Called per-request (rather than once at module load) so that:
 *   - dotenv is guaranteed to have run before any env vars are read;
 *   - a missing key produces a clear error immediately rather than sending
 *     "Bearer undefined" silently.
 *
 * The instance is lightweight (no connection pooling state) so per-request
 * creation has negligible overhead.
 */
function createClient(provider, timeoutMs) {
  const cfg = PROVIDERS[provider];
  const key = credential(provider);
  if (!cfg || !key) {
    throw new Error(`${cfg?.keyEnv ?? `${String(provider).toUpperCase()}_API_KEY`} is not set in the environment.`);
  }

  return axios.create({
    // Socket-idle backstop only; the real limit is the AbortController in callModel().
    timeout: timeoutMs,
    maxContentLength: MAX_RESPONSE_BYTES,
    headers: {
      Authorization: `Bearer ${key}`,
      ...cfg.headers,
      'Content-Type': 'application/json',
    },
  });
}

// ---------------------------------------------------------------------------
// Daily model refresh (midnight UTC)
// ---------------------------------------------------------------------------

cron.schedule('0 0 * * *', async () => {
  // The ranked list is only used by OpenRouter; don't call it without a reason.
  if (!requestedProviders().names.includes('openrouter') || !credential('openrouter')) return;
  try {
    await refreshModels();
  } catch (err) {
    console.error('[LLM] Daily model refresh failed:', err.message);
  }
}, { timezone: 'UTC' });

// ---------------------------------------------------------------------------
// Core inference
// ---------------------------------------------------------------------------

/**
 * Sends a single chat completion request to one model at one provider.
 *
 * @param {string}   provider    Key of the providers.js registry.
 * @param {string}   model       Model slug at that provider.
 * @param {object[]} messages    OpenAI-style messages array.
 * @param {object}   [opts]      Optional parameter overrides.
 * @param {number}   [opts.max_tokens]
 * @param {number}   [opts.temperature]
 * @param {number}   [opts.timeoutMs]  Wall-clock limit for this attempt.
 * @returns {Promise<string>}    The assistant's reply text.
 * @throws On HTTP errors, rate-limits, timeouts, or empty/missing content.
 */
async function callModel(provider, model, messages, opts = {}) {
  // Read defaults lazily so dotenv has run and env-var overrides are live.
  // Destructure known opts explicitly so the request body is predictable;
  // unknown keys are intentionally ignored to avoid sending unsupported
  // parameters that could cause API errors on some models.
  const {
    max_tokens = DEFAULT_MAX_TOKENS,
    temperature = DEFAULT_TEMPERATURE,
    timeoutMs = modelTimeoutMs(),
  } = opts;

  // Most free models are reasoning models, and their hidden "thinking" counts
  // against max_tokens: at the default effort several burned the whole budget
  // and returned nothing, or took minutes. Asking for low effort made them
  // answer in seconds. Models that can't reduce it simply ignore the hint.
  // Set LLM_REASONING_EFFORT=off to stop sending it. Each provider spells the
  // control differently (see providers.js).
  const id = servedId(provider, model);
  const body = {
    model,
    messages,
    max_tokens,
    temperature,
    ...(noReasoning.has(id) ? {} : reasoningParams(provider, process.env.LLM_REASONING_EFFORT ?? 'low')),
  };

  const cfg = PROVIDERS[provider];
  const client = createClient(provider, timeoutMs);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const post = (b) => client.post(cfg.url, b, { signal: controller.signal });

  let response;
  try {
    try {
      response = await post(body);
    } catch (err) {
      if (controller.signal.aborted || !blamesReasoning(err, body)) throw err;
      // Some endpoints reject the reasoning block instead of ignoring it
      // ("Reasoning is mandatory for this endpoint"). The model is fine; retry
      // once without it rather than failing it over for a parameter we only hinted.
      console.warn(`[LLM] ${cfg.label} rejected the reasoning parameters for "${model}"; retrying without them.`);
      response = await post(withoutReasoning(body));
      noReasoning.add(id);
    }
  } catch (err) {
    if (controller.signal.aborted) throw codedError(TIMEOUT_CODE, `no reply within ${Math.round(timeoutMs / 1000)}s`);
    throw err;
  } finally {
    clearTimeout(timer);
  }

  const choice = response.data?.choices?.[0];
  if (!choice) throw new Error(`No choices returned by model "${model}".`);

  const text = choice.message?.content?.trim();
  if (!text) {
    // An empty reply that stopped on the token limit means the model spent
    // everything on hidden reasoning rather than answering.
    const why = choice.finish_reason === 'length'
      ? 'ran out of tokens before answering (reasoning used the budget)'
      : 'empty content';
    throw new Error(`Model "${model}" ${why}.`);
  }

  return text;
}

/**
 * Runs inference with automatic waterfall fallback across providers and models.
 *
 * @param {object[]} messages  OpenAI-style messages array.
 * @param {object}   [opts]    Optional parameter overrides (see callModel), plus:
 * @param {string[]} [opts.providers]    Only use these providers (still in the operator's order),
 *                                       e.g. ['groq', 'cerebras'] to keep optional work off OpenRouter.
 * @param {boolean}  [opts.skipResting]  Never try a model or provider that is resting after a recent
 *                                       failure. For optional, background work that must not hammer a
 *                                       provider that direct replies depend on.
 * @returns {Promise<{ text: string, model: string, provider: string }>}
 *   `model` is the served id: bare for OpenRouter, `provider:model` for others.
 * @throws If no provider is configured (code LLM_NO_PROVIDER), nothing is available to try
 *         (LLM_UNAVAILABLE), or every candidate fails.
 */
async function chat(messages, opts = {}) {
  const only = allowedProviders(opts);
  const skipResting = skipRestingOption(opts);
  const { active, names } = activeProviders(only);
  if (active.length === 0) {
    throw codedError(LLM_ERROR_CODES.NO_PROVIDER, `[LLM] No LLM provider is configured. ${noProviderReason(names, only)}`);
  }

  loadHealth();
  const errors = [];
  let attempts = 0;

  const totalMs = envMs('LLM_TOTAL_TIMEOUT_MS', DEFAULT_TOTAL_TIMEOUT_MS);
  const perModelMs = opts.timeoutMs ?? modelTimeoutMs();
  const startedAt = Date.now();
  const doomed = [];   // what earlier attempts in this call showed cannot work (see recordFailure)

  for await (const candidate of waterfall(active, { skipResting })) {
    const remaining = totalMs - (Date.now() - startedAt);
    if (remaining < MIN_ATTEMPT_MS) {
      errors.push(`  (gave up: ${Math.round(totalMs / 1000)}s overall limit reached)`);
      console.warn(`[LLM] Overall ${Math.round(totalMs / 1000)}s limit reached; giving up.`);
      break;
    }

    // A provider condemned by an earlier attempt in this very call (key rejected,
    // daily quota spent) can't serve its other models either; don't pay for each.
    if (doomed.some((isDoomed) => isDoomed(candidate))) {
      errors.push(`  ${candidate.id}: skipped, ${PROVIDERS[candidate.provider].label} is resting`);
      continue;
    }

    const attemptStart = Date.now();
    attempts += 1;
    const limitMs = Math.min(perModelMs, remaining);
    try {
      const text = await callModel(candidate.provider, candidate.model, messages,
        { ...opts, timeoutMs: limitMs });
      recordSuccess(candidate);

      const secs = ((Date.now() - attemptStart) / 1000).toFixed(1);
      if (attempts > 1) {
        console.warn(`[LLM] Fell back to model: "${candidate.id}" (replied in ${secs}s).`);
      } else {
        console.log(`[LLM] "${candidate.id}" replied in ${secs}s.`);
      }

      return { text, model: candidate.id, provider: candidate.provider };
    } catch (err) {
      const reason = explain(err, candidate.provider);
      console.warn(`[LLM] Model "${candidate.id}" failed: ${reason}`);
      errors.push(`  ${candidate.id}: ${reason}`);
      if (err.code === TIMEOUT_CODE && limitMs < perModelMs * FAIR_SHARE) continue;
      const condemned = recordFailure(candidate, err, attemptStart);
      if (condemned) doomed.push(condemned);
    }
  }

  // Only with skipResting can "nothing was offered" mean "everything is resting": otherwise the
  // resting ones are tried last, so an empty attempt list is some other problem and falls through.
  if (skipResting && attempts === 0 && errors.length === 0) {
    throw codedError(LLM_ERROR_CODES.UNAVAILABLE, '[LLM] Nothing available to try: every allowed model is resting after recent failures.');
  }
  throw new Error(`[LLM] All models exhausted.\n${errors.join('\n')}`);
}

/**
 * Whether a chat() call with `skipResting: true` and the same `providers` restriction
 * would have something to try right now (a plain chat() also tries resting models, last).
 * Network-free: it does not look up OpenRouter's model list, so background work can check
 * before it builds a prompt. It may read the model-health file and log a warning for
 * a provider named in LLM_PROVIDERS that has no key, as chat() would.
 *
 * It is an optimistic check for a ranked provider (OpenRouter): that provider counts as
 * available unless it is resting as a whole, because its model list is only known after a
 * network call, and it always ends with a fallback model. So it can say yes when every
 * ranked model and the fallback are resting; chat() then reports LLM_UNAVAILABLE.
 *
 * It answers for `skipResting: true` only (the one way optional work calls chat()), and has to
 * agree with what waterfall() would offer in that case: change one, change the other.
 *
 * @param {object}   [opts]
 * @param {string[]} [opts.providers]  As for chat().
 * @returns {boolean}
 */
function isAvailable(opts = {}) {
  const { active } = activeProviders(allowedProviders(opts));
  loadHealth();
  return active.some((provider) => (PROVIDERS[provider].ranked
    ? !providerResting(provider)
    : configuredModels(provider).some((model) => !isResting(candidateOf(provider, model)))));   // (which includes the provider resting)
}

module.exports = { chat, isAvailable, LLM_ERROR_CODES };
