#!/usr/bin/env node
/**
 * check-providers.js
 *
 * Checks every LLM provider that has an API key set, without spending any tokens:
 * it asks each host for its model catalogue (a plain GET) and confirms
 *   - the key is accepted (401 means wrong or revoked),
 *   - the account has usable quota (402 means billing is needed),
 *   - the model Chester would use is still served (404s on every call otherwise).
 *
 * That last one matters because vendors retire model slugs without warning, and a
 * retired slug fails every request while the fallback chain quietly hides it.
 * Run it after adding a key, and whenever a provider stops answering:
 *
 *   npm run check:providers
 *
 * Add --probe to also send one tiny real request per provider (a few tokens; on
 * OpenRouter it uses one of the day's free requests). That is the only way to
 * see a 402 or 429 that the catalogue does not show:
 *
 *   npm run check:providers -- --probe
 *
 * Exits non-zero if any provider that has a key fails its check. Providers
 * without a key are listed but never contacted. A catalogue check proves the key
 * and the model slug, not that inference works: a Cerebras free account lists its
 * models fine and still answers 402 to a real request until billing is added.
 */

'use strict';

const axios = require('axios');
const {
  PROVIDERS, requestedProviders, credential, configuredModels, openrouterFallback, reasoningParams,
} = require('../providers');

const TIMEOUT_MS = 15_000;

/** Model ids in a catalogue response (`{ data: [{ id }] }`, the OpenAI shape). */
function catalogueIds(body) {
  const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
  return list.map((m) => m?.id).filter((id) => typeof id === 'string');
}

/** The models Chester will actually ask this provider for. */
function wantedModels(name, env) {
  return PROVIDERS[name].ranked ? [openrouterFallback(env)] : configuredModels(name, env);
}

/** One real, minimal request. Returns a failing result, or null when the host answered. */
async function probeInference(name, model, { env, http }) {
  const cfg = PROVIDERS[name];
  try {
    await http.post(cfg.url, {
      model,
      messages: [{ role: 'user', content: 'Reply with one word: ok' }],
      max_tokens: 64,
      ...reasoningParams(name, 'low'),
    }, {
      timeout: TIMEOUT_MS,
      headers: { Authorization: `Bearer ${credential(name, env)}`, ...cfg.headers },
    });
    return null;
  } catch (err) {
    const status = err.response?.status;
    const msg = String(err.response?.data?.error?.message ?? err.response?.data?.message ?? err.message).slice(0, 160);
    if (status === 401) return { provider: name, ok: false, state: 'bad-key', detail: `${cfg.label} rejected the key on a real request (HTTP 401)` };
    if (status === 402) return { provider: name, ok: false, state: 'no-quota', detail: `the catalogue is readable but real requests are refused (HTTP 402): billing is needed. ${msg}` };
    if (status === 429) return { provider: name, ok: false, state: 'rate-limited', detail: `real request rate-limited (HTTP 429): ${msg}` };
    if (status) return { provider: name, ok: false, state: 'error', detail: `real request failed with HTTP ${status}: ${msg}` };
    return { provider: name, ok: false, state: 'unreachable', detail: `${err.code ?? 'error'}: ${err.message}` };
  }
}

/**
 * @param {object} [opts]
 * @param {boolean} [opts.probe]  Also send one tiny real request (spends a few tokens).
 * @returns {Promise<{provider: string, ok: boolean, state: string, detail: string}>}
 *   state: ok | no-key | bad-key | no-quota | rate-limited | missing-model | unreachable | error
 */
async function checkProvider(name, { env = process.env, http = axios, probe = false } = {}) {
  const cfg = PROVIDERS[name];
  const key = credential(name, env);
  if (!key) {
    return { provider: name, ok: false, state: 'no-key', detail: `${cfg.keyEnv} is not set` };
  }

  let body;
  try {
    const res = await http.get(cfg.modelsUrl, {
      timeout: TIMEOUT_MS,
      headers: { Authorization: `Bearer ${key}`, ...cfg.headers },
    });
    body = res.data;
  } catch (err) {
    const status = err.response?.status;
    if (status === 401) return { provider: name, ok: false, state: 'bad-key', detail: `${cfg.label} rejected the key (HTTP 401): wrong or revoked` };
    if (status === 402) return { provider: name, ok: false, state: 'no-quota', detail: `${cfg.label} says the account has no usable quota (HTTP 402): billing is needed` };
    if (status) return { provider: name, ok: false, state: 'error', detail: `HTTP ${status} from ${cfg.modelsUrl}` };
    return { provider: name, ok: false, state: 'unreachable', detail: `${err.code ?? 'error'}: ${err.message}` };
  }

  const ids = catalogueIds(body);
  if (ids.length === 0) {
    return { provider: name, ok: false, state: 'error', detail: 'the catalogue came back empty or in an unexpected shape' };
  }

  const missing = wantedModels(name, env).filter((m) => !ids.includes(m));
  if (missing.length) {
    const hint = ids.slice(0, 12).join(', ');
    return {
      provider: name, ok: false, state: 'missing-model',
      detail: `not in ${cfg.label}'s catalogue (retired?): ${missing.join(', ')}. It serves ${ids.length} models, e.g. ${hint}`,
    };
  }
  const wanted = wantedModels(name, env);
  if (probe) {
    const failure = await probeInference(name, wanted[0], { env, http });
    if (failure) return failure;
  }
  return {
    provider: name, ok: true, state: 'ok',
    detail: `key accepted; ${wanted.join(', ')} is served (${ids.length} models listed)${probe ? '; a real request succeeded' : ''}`,
  };
}

/** Check every known provider (those without a key are reported but not contacted). */
async function checkAll(opts = {}) {
  const env = opts.env ?? process.env;
  const enabled = new Set(requestedProviders(env).names);
  const results = [];
  for (const name of Object.keys(PROVIDERS)) {
    const result = await checkProvider(name, { ...opts, env });
    results.push({ ...result, enabled: enabled.has(name) });
  }
  return results;
}

function render(results) {
  const lines = results.map((r) => {
    const mark = r.ok ? 'OK     ' : r.state === 'no-key' ? 'no key ' : 'FAIL   ';
    const flag = r.enabled ? 'in use' : 'not in LLM_PROVIDERS';
    return `${mark} ${r.provider.padEnd(11)} (${flag})  ${r.detail}`;
  });
  const keyed = results.filter((r) => r.state !== 'no-key');
  const failed = keyed.filter((r) => !r.ok);
  lines.push('');
  if (keyed.length === 0) lines.push('No provider has an API key set, so nothing was checked.');
  else if (failed.length === 0) lines.push(`All ${keyed.length} keyed provider(s) check out.`);
  else lines.push(`${failed.length} of ${keyed.length} keyed provider(s) failed.`);
  const unlisted = keyed.filter((r) => r.ok && !r.enabled);
  if (unlisted.length) lines.push(`Not in use yet: add ${unlisted.map((r) => r.provider).join(', ')} to LLM_PROVIDERS to enable.`);
  return lines.join('\n');
}

module.exports = { checkProvider, checkAll, catalogueIds, render };

if (require.main === module) {
  require('dotenv').config({ quiet: true });
  checkAll({ probe: process.argv.includes('--probe') }).then((results) => {
    console.log(render(results));
    process.exit(results.some((r) => r.state !== 'no-key' && !r.ok) ? 1 : 0);
  }).catch((err) => {
    console.error('check-providers failed:', err.message);
    process.exit(2);
  });
}
