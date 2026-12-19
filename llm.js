/**
 * llm.js
 *
 * LLM inference helper for Chester.
 *
 * Model selection strategy:
 *   1. Load the cached free-model list (refreshed daily by modelManager).
 *   2. Attempt inference with each model in order (best-fit first), putting
 *      models that failed recently at the back of the queue.
 *   3. If every model in the list fails, fall back to FALLBACK_MODEL.
 *   4. Throw only if the fallback also fails, or the overall deadline passes.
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

const axios = require('axios');
const cron = require('node-cron');
const { getFreeModels, refreshModels } = require('./modelManager');

// ---------------------------------------------------------------------------
// Config defaults — read lazily at call time so dotenv has already run.
// See createClient() comment for the full rationale.
// ---------------------------------------------------------------------------

const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';

// OpenRouter's own router for free models: it picks one that is currently
// available, so unlike a pinned model id it can't be retired out from under us.
const DEFAULT_FALLBACK_MODEL = 'openrouter/free';

// Wall-clock limit for one model attempt, and for a whole chat() call.
const DEFAULT_MODEL_TIMEOUT_MS = 40_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 90_000;
// Don't start another attempt with less than this left of the overall budget.
const MIN_ATTEMPT_MS = 3_000;

// How long a model that just failed is tried last. Rate limits clear quickly;
// a timeout, an empty reply or a 4xx usually means it is unsuited or gone.
const RATE_LIMIT_COOLDOWN_MS = 2 * 60_000;
const DEFAULT_COOLDOWN_MS = 30 * 60_000;

/** model id -> epoch ms until which it is tried last. */
const cooldowns = new Map();

const isCoolingDown = (model) => (cooldowns.get(model) ?? 0) > Date.now();

function cooldownFor(err) {
  const status = err.response?.status;
  return status === 429 || status >= 500 ? RATE_LIMIT_COOLDOWN_MS : DEFAULT_COOLDOWN_MS;
}

const envMs = (name, fallback) => {
  const n = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

// ---------------------------------------------------------------------------
// HTTP client factory
// ---------------------------------------------------------------------------

/**
 * Builds an axios instance with a freshly-read API key and timeout.
 * Called per-request (rather than once at module load) so that:
 *   - dotenv is guaranteed to have run before any env vars are read;
 *   - a missing key produces a clear error immediately rather than sending
 *     "Bearer undefined" silently;
 *   - env-var overrides (timeout, fallback model) take effect without restart.
 *
 * The instance is lightweight (no connection pooling state) so per-request
 * creation has negligible overhead.
 */
function createClient() {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error('OPENROUTER_API_KEY is not set in the environment.');

  // Socket-idle backstop only; the real limit is the AbortController in callModel().
  const timeout = envMs('LLM_TIMEOUT_MS', DEFAULT_MODEL_TIMEOUT_MS);

  return axios.create({
    timeout,
    headers: {
      Authorization: `Bearer ${key}`,
      'HTTP-Referer': 'https://github.com/azureknight63/Chester',
      'X-Title': 'Chester',
      'Content-Type': 'application/json',
    },
  });
}

// ---------------------------------------------------------------------------
// Daily model refresh (midnight UTC)
// ---------------------------------------------------------------------------

cron.schedule('0 0 * * *', async () => {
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
 * Sends a single chat completion request to one model.
 *
 * @param {string}   model       OpenRouter model ID.
 * @param {object[]} messages    OpenAI-style messages array.
 * @param {object}   [opts]      Optional parameter overrides.
 * @param {number}   [opts.max_tokens]
 * @param {number}   [opts.temperature]
 * @param {number}   [opts.timeoutMs]  Wall-clock limit for this attempt.
 * @returns {Promise<string>}    The assistant's reply text.
 * @throws On HTTP errors, rate-limits, timeouts, or empty/missing content.
 */
async function callModel(model, messages, opts = {}) {
  // Read defaults lazily so dotenv has run and env-var overrides are live.
  // Destructure known opts explicitly so the request body is predictable;
  // unknown keys are intentionally ignored to avoid sending unsupported
  // parameters that could cause API errors on some models.
  const {
    max_tokens = parseInt(process.env.LLM_MAX_TOKENS ?? '1024', 10),
    temperature = parseFloat(process.env.LLM_TEMPERATURE ?? '0.8'),
    timeoutMs = envMs('LLM_TIMEOUT_MS', DEFAULT_MODEL_TIMEOUT_MS),
  } = opts;

  const body = { model, messages, max_tokens, temperature };

  // Most free models are reasoning models, and their hidden "thinking" counts
  // against max_tokens: at the default effort several burned the whole budget
  // and returned nothing, or took minutes. Asking for low effort made them
  // answer in seconds. Models that can't reduce it simply ignore the hint.
  // Set LLM_REASONING_EFFORT=off to stop sending it.
  const effort = (process.env.LLM_REASONING_EFFORT ?? 'low').trim().toLowerCase();
  if (effort && effort !== 'off' && effort !== 'none') body.reasoning = { effort };

  const client = createClient();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await client.post(OPENROUTER_CHAT_URL, body, { signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) {
      const timedOut = new Error(`no reply within ${Math.round(timeoutMs / 1000)}s`);
      timedOut.code = 'LLM_TIMEOUT';
      throw timedOut;
    }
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
 * Runs inference with automatic waterfall fallback across the free model list.
 *
 * @param {object[]} messages  OpenAI-style messages array.
 * @param {object}   [opts]    Optional parameter overrides (see callModel).
 * @returns {Promise<{ text: string, model: string }>}
 * @throws If every model in the waterfall (including the hard fallback) fails.
 */
async function chat(messages, opts = {}) {
  // Read lazily — OPENROUTER_FALLBACK_MODEL may be set in .env.
  const fallbackModel = process.env.OPENROUTER_FALLBACK_MODEL ?? DEFAULT_FALLBACK_MODEL;

  let freeModels;
  try {
    freeModels = await getFreeModels();
  } catch (err) {
    console.warn('[LLM] Could not load model list, going straight to fallback:', err.message);
    freeModels = [];
  }

  // Build the full waterfall: free list + hard fallback at the end.
  // Use a Set to deduplicate in case the fallback is already in the free list.
  const candidates = [...new Set([...freeModels, fallbackModel])];
  // Models that failed recently go last (but are still tried as a last resort).
  const waterfall = [
    ...candidates.filter((m) => !isCoolingDown(m)),
    ...candidates.filter(isCoolingDown),
  ];
  const errors = [];

  const totalMs = envMs('LLM_TOTAL_TIMEOUT_MS', DEFAULT_TOTAL_TIMEOUT_MS);
  const perModelMs = opts.timeoutMs ?? envMs('LLM_TIMEOUT_MS', DEFAULT_MODEL_TIMEOUT_MS);
  const startedAt = Date.now();

  for (const model of waterfall) {
    const remaining = totalMs - (Date.now() - startedAt);
    if (remaining < MIN_ATTEMPT_MS) {
      errors.push(`  (gave up: ${Math.round(totalMs / 1000)}s overall limit reached)`);
      console.warn(`[LLM] Overall ${Math.round(totalMs / 1000)}s limit reached; giving up.`);
      break;
    }

    const attemptStart = Date.now();
    try {
      const text = await callModel(model, messages, { ...opts, timeoutMs: Math.min(perModelMs, remaining) });
      cooldowns.delete(model);

      const secs = ((Date.now() - attemptStart) / 1000).toFixed(1);
      if (model !== freeModels[0]) {
        console.warn(`[LLM] Fell back to model: "${model}" (replied in ${secs}s).`);
      } else {
        console.log(`[LLM] "${model}" replied in ${secs}s.`);
      }

      return { text, model };
    } catch (err) {
      const reason = err.response?.data?.error?.message ?? err.message;
      console.warn(`[LLM] Model "${model}" failed: ${reason}`);
      errors.push(`  ${model}: ${reason}`);
      cooldowns.set(model, Date.now() + cooldownFor(err));
    }
  }

  throw new Error(`[LLM] All models exhausted.\n${errors.join('\n')}`);
}

// ---------------------------------------------------------------------------
// Convenience wrapper
// ---------------------------------------------------------------------------

/**
 * Sends a single user message with an optional system prompt.
 * Returns the assistant's reply text directly.
 *
 * Renamed from `prompt` (which shadows a JS built-in) to `ask`.
 *
 * @param {string} userMessage
 * @param {string} [systemPrompt]
 * @param {object} [opts]
 * @returns {Promise<string>}
 */
async function ask(userMessage, systemPrompt = null, opts = {}) {
  const messages = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
  messages.push({ role: 'user', content: userMessage });

  const { text } = await chat(messages, opts);
  return text;
}

module.exports = { chat, ask, refreshModels };
