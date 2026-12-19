/**
 * providers.js
 *
 * Registry of the LLM hosts Chester can talk to. All of them speak the
 * OpenAI-compatible chat-completions dialect, so adding a host is one entry
 * here and nothing in llm.js.
 *
 * Which hosts are used is an explicit opt-in:
 *
 *   LLM_PROVIDERS=groq,cerebras,openrouter   ordered, first is tried first
 *
 * Unset (the default) means OpenRouter only, exactly as before this existed.
 * A key sitting in `.env` is not consent to use a provider, so a host that is
 * not listed is never contacted. A host that IS listed but has no key is skipped
 * quietly rather than failing every request, so keys can be added one at a time.
 *
 * Design follows the multi-provider chain in the Heart of Virtue project.
 */

'use strict';

const DEFAULT_PROVIDERS = ['openrouter'];

// OpenRouter's own router for free models: it picks one that is currently
// available, so unlike a pinned model id it can't be retired out from under us.
// (The old default, mistral-7b-instruct:free, was retired and 404'd on every call.)
const DEFAULT_OPENROUTER_FALLBACK = 'openrouter/free';

const PROVIDERS = {
  openrouter: {
    label: 'OpenRouter',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    modelsUrl: 'https://openrouter.ai/api/v1/models',
    keyEnv: 'OPENROUTER_API_KEY',
    // Its models are not fixed: modelManager ranks the free catalogue daily.
    ranked: true,
    headers: {
      'HTTP-Referer': 'https://github.com/azureknight/Chester',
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

/**
 * The ordered provider names asked for by LLM_PROVIDERS (case-insensitive,
 * duplicates dropped). Unset or blank means the default. Unknown names are
 * returned separately so the caller can warn about a typo instead of guessing.
 *
 * @returns {{ names: string[], unknown: string[] }}
 */
function requestedProviders(env = process.env) {
  const raw = (env.LLM_PROVIDERS ?? '').trim();
  if (!raw) return { names: [...DEFAULT_PROVIDERS], unknown: [] };

  const names = [];
  const unknown = [];
  for (const part of raw.split(',')) {
    const name = part.trim().toLowerCase();
    if (!name) continue;
    if (!PROVIDERS[name]) { if (!unknown.includes(name)) unknown.push(name); continue; }
    if (!names.includes(name)) names.push(name);
  }
  return { names, unknown };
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
  requestedProviders,
  openrouterFallback,
  credential,
  configuredModels,
  servedId,
  reasoningParams,
};
