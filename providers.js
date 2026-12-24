/**
 * providers.js
 *
 * Registry of the LLM hosts Chester can talk to. All of them speak the
 * OpenAI-compatible chat-completions dialect, so adding a host is one entry
 * here and nothing in llm.js.
 *
 * Hosts are tried fastest first (DEFAULT_PROVIDERS below). A host with no API key
 * is skipped without being contacted, so keys can be added one at a time, and a
 * deployment that only has OpenRouter's key behaves exactly as it did before the
 * other hosts existed.
 *
 * LLM_PROVIDERS overrides the order or restricts the set, and doubles as the
 * off-switch (LLM_PROVIDERS=openrouter goes back to OpenRouter alone):
 *
 *   LLM_PROVIDERS=cerebras,groq,openrouter   ordered, first is tried first
 *
 * A host that is listed there but has no key is reported once, as that is
 * probably a mistake; a host that is only in the default order is skipped silently.
 *
 * Design follows the multi-provider chain in the Heart of Virtue project.
 */

'use strict';

// Fastest first. Measured from the production server (5 identical Chester-style
// requests): Groq answered in 0.26-0.51 s (median 0.44 s); OpenRouter's free
// models took 5-20 s when they answered at all. Cerebras is built for speed too
// but its free tier returned 402 until billing is added, so it could not be timed;
// reorder with LLM_PROVIDERS once it has been.
const DEFAULT_PROVIDERS = ['groq', 'cerebras', 'openrouter'];

// OpenRouter's own router for free models: it picks one that is currently
// available, so unlike a pinned model id it can't be retired out from under us.
// (The old default, mistral-7b-instruct:free, was retired and 404'd on every call.)
const DEFAULT_OPENROUTER_FALLBACK = 'openrouter/free';

const PROVIDERS = {
  openrouter: {
    label: 'OpenRouter',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    modelsUrl: 'https://openrouter.ai/api/v1/models',
    // The catalogue is public and answers any key, so checking a key needs its own address.
    keyUrl: 'https://openrouter.ai/api/v1/key',
    keyEnv: 'OPENROUTER_API_KEY',
    // Its models are not fixed: modelManager ranks the free catalogue daily.
    ranked: true,
    headers: {
      'HTTP-Referer': 'https://github.com/azureknight63/Chester',
      'X-Title': 'Chester',
    },
    reasoning: (effort) => ({ reasoning: { effort } }),
  },

  // The default model slugs below were what Heart of Virtue verified against the
  // vendors' live catalogues in Aug 2026. Vendors retire slugs without notice and
  // a retired slug 404s on every call, so run `npm run check:providers` after
  // adding a key and whenever a provider stops answering.
  groq: {
    label: 'Groq',
    url: 'https://api.groq.com/openai/v1/chat/completions',
    modelsUrl: 'https://api.groq.com/openai/v1/models',
    keyEnv: 'GROQ_API_KEY',
    modelEnv: 'GROQ_MODEL',
    defaultModel: 'openai/gpt-oss-120b',
    // reasoning_effort is gpt-oss-only; reasoning_format keeps chain-of-thought out of the reply.
    reasoning: (effort) => ({ reasoning_effort: effort, reasoning_format: 'hidden' }),
  },

  cerebras: {
    label: 'Cerebras',
    url: 'https://api.cerebras.ai/v1/chat/completions',
    modelsUrl: 'https://api.cerebras.ai/v1/models',
    keyEnv: 'CEREBRAS_API_KEY',
    modelEnv: 'CEREBRAS_MODEL',
    defaultModel: 'gpt-oss-120b',
    reasoning: (effort) => ({ reasoning_effort: effort }),
  },
};

/** Every request key that any provider's reasoning control can add (for stripping on a 400). */
const REASONING_KEYS = new Set(
  Object.values(PROVIDERS).flatMap((p) => Object.keys(p.reasoning('low'))),
);

/** True when a 400 names the reasoning parameters that were sent as the problem. */
function blamesReasoning(err, body) {
  if (err.response?.status !== 400) return false;
  if (!Object.keys(body).some((k) => REASONING_KEYS.has(k))) return false;
  // "reasoning", not "reason": the latter shows up in unrelated 400 bodies.
  return JSON.stringify(err.response?.data ?? '').toLowerCase().includes('reasoning');
}

/** The request body without any provider's reasoning control. */
const withoutReasoning = (body) => Object.fromEntries(Object.entries(body).filter(([k]) => !REASONING_KEYS.has(k)));

/**
 * Text that came from a host, or from an error about a request to it, made fit to print: the key blanked
 * out, every control or invisible character (line breaks and terminal escapes among them) turned into a
 * space, and the whole cut short. The key goes first, so that a cut cannot leave part of it showing.
 */
function safeText(value, secret = '', max = 200) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
  const redacted = secret ? raw.split(secret).join('[key]') : raw;
  return redacted.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').slice(0, max);
}

/**
 * The ordered provider names to use: LLM_PROVIDERS (case-insensitive, duplicates
 * dropped), or the default order when it is unset or blank. Unknown names are
 * returned separately so the caller can warn about a typo instead of guessing.
 * `explicit` says whether the operator named the providers, which decides how
 * loudly a missing key is reported.
 *
 * @returns {{ names: string[], unknown: string[], explicit: boolean }}
 */
function requestedProviders(env = process.env) {
  const raw = (env.LLM_PROVIDERS ?? '').trim();
  if (!raw) return { names: [...DEFAULT_PROVIDERS], unknown: [], explicit: false };

  const names = [];
  const unknown = [];
  for (const part of raw.split(',')) {
    const name = part.trim().toLowerCase();
    if (!name) continue;
    if (!PROVIDERS[name]) { if (!unknown.includes(name)) unknown.push(name); continue; }
    if (!names.includes(name)) names.push(name);
  }
  return { names, unknown, explicit: true };
}

/** OpenRouter's last-resort model: OPENROUTER_FALLBACK_MODEL, else the free router. */
function openrouterFallback(env = process.env) {
  return (env.OPENROUTER_FALLBACK_MODEL ?? '').trim() || DEFAULT_OPENROUTER_FALLBACK;
}

/** The API key for a provider, or '' when unset or only whitespace. */
function credential(name, env = process.env) {
  const cfg = PROVIDERS[name];
  return cfg ? (env[cfg.keyEnv] ?? '').trim() : '';
}

/**
 * The fixed model(s) to use at a provider whose models are not ranked.
 * `<PROVIDER>_MODEL` may hold one slug or a comma-separated list (tried in order).
 */
function configuredModels(name, env = process.env) {
  const cfg = PROVIDERS[name];
  if (!cfg || cfg.ranked) return [];
  const fromEnv = (cfg.modelEnv ? (env[cfg.modelEnv] ?? '') : '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  if (fromEnv.length) return [...new Set(fromEnv)];
  return cfg.defaultModel ? [cfg.defaultModel] : [];
}

/**
 * The id under which a provider's model is remembered and reported. OpenRouter
 * slugs are already globally unique (`vendor/model:free`) and stay bare, which
 * keeps existing health records valid; every other host is prefixed because
 * generic slugs such as `gpt-oss-120b` are served by several hosts, and a
 * failure at one must not bench the model at another.
 */
function servedId(provider, model) {
  return provider === 'openrouter' ? model : `${provider}:${model}`;
}

/** Request fields that control reasoning for this provider, or {} when disabled. */
function reasoningParams(name, effort) {
  const e = (effort ?? '').trim().toLowerCase();
  if (!e || e === 'off' || e === 'none') return {};
  return PROVIDERS[name]?.reasoning(e) ?? {};
}

module.exports = {
  PROVIDERS,
  DEFAULT_PROVIDERS,
  DEFAULT_OPENROUTER_FALLBACK,
  REASONING_KEYS,
  blamesReasoning,
  withoutReasoning,
  safeText,
  requestedProviders,
  openrouterFallback,
  credential,
  configuredModels,
  servedId,
  reasoningParams,
};
