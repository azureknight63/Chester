'use strict';

const { checkProvider, checkAll, catalogueIds, render } = require('../tools/check-providers');

const catalogue = (...ids) => ({ data: { data: ids.map((id) => ({ id })) } });
const httpError = (status, message) => Object.assign(new Error(`HTTP ${status}`), {
  response: { status, data: message ? { error: { message } } : undefined },
});
const fakeHttp = (impl, post = async () => ({ data: {} })) => ({ get: jest.fn(impl), post: jest.fn(post) });

const ENV = { GROQ_API_KEY: 'gsk-secret', CEREBRAS_API_KEY: 'csk-secret', OPENROUTER_API_KEY: 'or-secret' };

describe('catalogueIds', () => {
  test('reads the OpenAI-style { data: [{ id }] } shape', () => {
    expect(catalogueIds({ data: [{ id: 'a' }, { id: 'b' }] })).toEqual(['a', 'b']);
  });

  test('tolerates { models: [...] } and ignores junk entries', () => {
    expect(catalogueIds({ models: [{ id: 'a' }, null, { name: 'no id' }, { id: 5 }] })).toEqual(['a']);
  });

  test.each([undefined, null, {}, { data: 'nope' }])('%p yields no ids', (body) => {
    expect(catalogueIds(body)).toEqual([]);
  });
});

describe('checkProvider', () => {
  test('a provider with no key is reported but never contacted', async () => {
    const http = fakeHttp(async () => { throw new Error('should not be called'); });
    const r = await checkProvider('groq', { env: {}, http });
    expect(r).toMatchObject({ provider: 'groq', ok: false, state: 'no-key' });
    expect(r.detail).toContain('GROQ_API_KEY');
    expect(http.get).not.toHaveBeenCalled();
  });

  test('ok: key accepted and the default model is in the catalogue', async () => {
    const http = fakeHttp(async () => catalogue('openai/gpt-oss-120b', 'other/model'));
    const r = await checkProvider('groq', { env: ENV, http });
    expect(r).toMatchObject({ ok: true, state: 'ok' });
    expect(r.detail).toContain('openai/gpt-oss-120b');
  });

  test("asks the provider's own catalogue URL, with only that provider's key", async () => {
    const http = fakeHttp(async () => catalogue('gpt-oss-120b'));
    await checkProvider('cerebras', { env: ENV, http });
    const [url, config] = http.get.mock.calls[0];
    expect(url).toBe('https://api.cerebras.ai/v1/models');
    expect(config.headers.Authorization).toBe('Bearer csk-secret');
    expect(config.timeout).toBeGreaterThan(0);
  });

  test('missing-model: a retired slug is called out, with what the host does serve', async () => {
    const http = fakeHttp(async () => catalogue('new/model-a', 'new/model-b'));
    const r = await checkProvider('groq', { env: ENV, http });
    expect(r).toMatchObject({ ok: false, state: 'missing-model' });
    expect(r.detail).toContain('openai/gpt-oss-120b');
    expect(r.detail).toContain('new/model-a');
  });

  test('GROQ_MODEL is what is checked, every entry of it', async () => {
    const http = fakeHttp(async () => catalogue('a/one'));
    const r = await checkProvider('groq', { env: { ...ENV, GROQ_MODEL: 'a/one,b/two' }, http });
    expect(r.state).toBe('missing-model');
    expect(r.detail).toContain('b/two');
    expect(r.detail).not.toMatch(/retired\?\): a\/one/);
  });

  test('OpenRouter is checked for its hard fallback model, not a fixed slug', async () => {
    const present = fakeHttp(async () => catalogue('openrouter/free'));
    expect((await checkProvider('openrouter', { env: ENV, http: present })).ok).toBe(true);

    const gone = fakeHttp(async () => catalogue('vendor/x'));
    const r = await checkProvider('openrouter', { env: ENV, http: gone });
    expect(r).toMatchObject({ ok: false, state: 'missing-model' });
    expect(r.detail).toContain('openrouter/free');

    const custom = fakeHttp(async () => catalogue('my/pinned'));
    expect((await checkProvider('openrouter', { env: { ...ENV, OPENROUTER_FALLBACK_MODEL: 'my/pinned' }, http: custom })).ok).toBe(true);
  });

  test('401 is a wrong or revoked key', async () => {
    const r = await checkProvider('groq', { env: ENV, http: fakeHttp(async () => { throw httpError(401); }) });
    expect(r).toMatchObject({ ok: false, state: 'bad-key' });
  });

  test('402 is an account without quota: a billing matter, not a bug', async () => {
    const r = await checkProvider('cerebras', { env: ENV, http: fakeHttp(async () => { throw httpError(402); }) });
    expect(r).toMatchObject({ ok: false, state: 'no-quota' });
    expect(r.detail).toMatch(/billing/);
  });

  test('other HTTP errors and network failures are distinguished', async () => {
    const e500 = await checkProvider('groq', { env: ENV, http: fakeHttp(async () => { throw httpError(500); }) });
    expect(e500).toMatchObject({ state: 'error' });
    expect(e500.detail).toContain('500');

    const down = await checkProvider('groq', {
      env: ENV, http: fakeHttp(async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }); }),
    });
    expect(down).toMatchObject({ state: 'unreachable' });
    expect(down.detail).toContain('ENOTFOUND');
  });

  test('an empty catalogue is an error rather than a pass', async () => {
    const r = await checkProvider('groq', { env: ENV, http: fakeHttp(async () => ({ data: { data: [] } })) });
    expect(r).toMatchObject({ ok: false, state: 'error' });
  });

  test('no result ever contains an API key', async () => {
    const cases = [
      fakeHttp(async () => catalogue('openai/gpt-oss-120b')),
      fakeHttp(async () => { throw httpError(401); }),
      fakeHttp(async () => catalogue('x')),
    ];
    for (const http of cases) {
      const r = await checkProvider('groq', { env: ENV, http });
      expect(JSON.stringify(r)).not.toMatch(/secret/);
    }
  });
});

describe('checkProvider --probe (one real request)', () => {
  const served = async () => catalogue('gpt-oss-120b');

  test('without --probe no inference request is ever sent', async () => {
    const http = fakeHttp(served);
    await checkProvider('cerebras', { env: ENV, http });
    expect(http.post).not.toHaveBeenCalled();
  });

  test('with --probe a tiny request is sent to the provider with its own key and dialect', async () => {
    const http = fakeHttp(served);
    const r = await checkProvider('cerebras', { env: ENV, http, probe: true });
    expect(r).toMatchObject({ ok: true, state: 'ok' });
    expect(r.detail).toContain('a real request succeeded');
    const [url, body, config] = http.post.mock.calls[0];
    expect(url).toBe('https://api.cerebras.ai/v1/chat/completions');
    expect(body).toMatchObject({ model: 'gpt-oss-120b', max_tokens: 64, reasoning_effort: 'low' });
    expect(config.headers.Authorization).toBe('Bearer csk-secret');
  });

  test('402 on the real request is reported even though the catalogue was readable', async () => {
    const http = fakeHttp(served, async () => { throw httpError(402, 'Payment required to access this resource.'); });
    const r = await checkProvider('cerebras', { env: ENV, http, probe: true });
    expect(r).toMatchObject({ ok: false, state: 'no-quota' });
    expect(r.detail).toMatch(/billing is needed.*Payment required/);
  });

  test('429 on the real request is reported with the host message', async () => {
    const http = fakeHttp(async () => catalogue('openrouter/free'), async () => { throw httpError(429, 'Rate limit exceeded: free-models-per-day'); });
    const r = await checkProvider('openrouter', { env: ENV, http, probe: true });
    expect(r).toMatchObject({ ok: false, state: 'rate-limited' });
    expect(r.detail).toContain('free-models-per-day');
  });

  test('401, other statuses and network failures on the real request are told apart', async () => {
    const run = (err) => checkProvider('cerebras', { env: ENV, probe: true, http: fakeHttp(served, async () => { throw err; }) });
    expect((await run(httpError(401))).state).toBe('bad-key');
    expect(await run(httpError(500, 'boom'))).toMatchObject({ state: 'error', detail: expect.stringContaining('500') });
    expect((await run(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))).state).toBe('unreachable');
  });

  test('a missing model fails before any real request is spent', async () => {
    const http = fakeHttp(async () => catalogue('other/model'));
    const r = await checkProvider('cerebras', { env: ENV, http, probe: true });
    expect(r.state).toBe('missing-model');
    expect(http.post).not.toHaveBeenCalled();
  });

  test('no probe result ever contains an API key', async () => {
    const http = fakeHttp(served, async () => { throw httpError(402, 'Payment required'); });
    expect(JSON.stringify(await checkProvider('cerebras', { env: ENV, http, probe: true }))).not.toMatch(/secret/);
  });

  test('checkAll passes the option through to every provider', async () => {
    const http = fakeHttp(async (url) => (url.includes('cerebras') ? catalogue('gpt-oss-120b') : url.includes('groq') ? catalogue('openai/gpt-oss-120b') : catalogue('openrouter/free')));
    await checkAll({ env: ENV, http, probe: true });
    expect(http.post).toHaveBeenCalledTimes(3);
  });
});

describe('checkAll and render', () => {
  const everything = fakeHttp(async (url) => {
    if (url.includes('groq')) return catalogue('openai/gpt-oss-120b');
    if (url.includes('openrouter')) return catalogue('openrouter/free');
    throw httpError(401);
  });

  test('by default every provider is in use, and the label says so', async () => {
    const results = await checkAll({ env: ENV, http: everything });
    expect(results.every((r) => r.enabled)).toBe(true);
    expect(render(results)).toMatch(/OK\s+groq\s+\(in use\)/);
  });

  test('covers every known provider and marks which are enabled by LLM_PROVIDERS', async () => {
    const results = await checkAll({ env: { ...ENV, LLM_PROVIDERS: 'groq,openrouter' }, http: everything });
    expect(results.map((r) => r.provider)).toEqual(['openrouter', 'groq', 'cerebras']);
    expect(Object.fromEntries(results.map((r) => [r.provider, r.enabled])))
      .toEqual({ openrouter: true, groq: true, cerebras: false });
  });

  test('render summarises, and suggests enabling a working provider that is not listed', async () => {
    const results = await checkAll({ env: { ...ENV, LLM_PROVIDERS: 'openrouter' }, http: everything });
    const text = render(results);
    expect(text).toMatch(/OK\s+groq\s+\(not in LLM_PROVIDERS\)/);
    expect(text).toMatch(/FAIL\s+cerebras/);
    expect(text).toContain('1 of 3 keyed provider(s) failed.');
    expect(text).toContain('add groq to LLM_PROVIDERS');
  });

  test('with no keys at all, says nothing was checked', async () => {
    const http = fakeHttp(async () => { throw new Error('should not be called'); });
    const results = await checkAll({ env: {}, http });
    expect(http.get).not.toHaveBeenCalled();
    expect(render(results)).toContain('No provider has an API key set');
  });
});

describe("checkProvider: OpenRouter's catalogue is public, so the key is asked about too", () => {
  const publicCatalogue = (keyAnswer) => fakeHttp(async (url) => {
    if (url === 'https://openrouter.ai/api/v1/key') return keyAnswer();
    return catalogue('openrouter/free');
  });

  test('a wrong or revoked key is not reported as accepted', async () => {
    const http = publicCatalogue(() => { throw httpError(401); });
    const r = await checkProvider('openrouter', { env: ENV, http });
    expect(r).toMatchObject({ ok: false, state: 'bad-key' });
  });

  test('a good key passes, and was sent to the key address', async () => {
    const http = publicCatalogue(() => ({ data: { data: { label: 'k' } } }));
    expect((await checkProvider('openrouter', { env: ENV, http })).ok).toBe(true);
    const [url, config] = http.get.mock.calls[0];
    expect(url).toBe('https://openrouter.ai/api/v1/key');
    expect(config.headers.Authorization).toBe('Bearer or-secret');
  });

  test('another failure of the key address names it', async () => {
    const r = await checkProvider('openrouter', { env: ENV, http: publicCatalogue(() => { throw httpError(500); }) });
    expect(r).toMatchObject({ state: 'error', detail: 'HTTP 500 from https://openrouter.ai/api/v1/key' });
  });
});

describe('checkProvider --probe asks as llm.js does', () => {
  const served = async () => catalogue('gpt-oss-120b');
  const probe = (post, env = ENV) => {
    const http = fakeHttp(served, post);
    return checkProvider('cerebras', { env, http, probe: true }).then((r) => ({ r, http }));
  };

  test('LLM_REASONING_EFFORT is what is sent', async () => {
    const { http } = await probe(undefined, { ...ENV, LLM_REASONING_EFFORT: 'high' });
    expect(http.post.mock.calls[0][1].reasoning_effort).toBe('high');
  });

  test('LLM_REASONING_EFFORT=off sends none', async () => {
    const { http } = await probe(undefined, { ...ENV, LLM_REASONING_EFFORT: 'off' });
    expect(http.post.mock.calls[0][1]).not.toHaveProperty('reasoning_effort');
  });

  test('a model that refuses the reasoning parameters is asked again without them, and passes', async () => {
    const { r, http } = await probe(async (_url, body) => {
      if (body.reasoning_effort) throw httpError(400, '`reasoning_effort` is not supported with this model');
      return { data: { choices: [] } };
    });
    expect(r).toMatchObject({ ok: true, state: 'ok' });
    expect(http.post).toHaveBeenCalledTimes(2);
  });

  test('another 400 is a failure, asked once', async () => {
    const { r, http } = await probe(async () => { throw httpError(400, 'bad model'); });
    expect(r).toMatchObject({ ok: false, state: 'error' });
    expect(http.post).toHaveBeenCalledTimes(1);
  });

  test('a 200 that carries an error is not a success', async () => {
    const { r } = await probe(async () => ({ data: { error: { code: 502, message: 'Provider returned error' } } }));
    expect(r).toMatchObject({ ok: false, state: 'error' });
    expect(r.detail).toContain('Provider returned error');
  });
});

describe('what a host says reaches the terminal harmless', () => {
  const hostile = 'denied for csk-secret \u001b[31m\r\nAll 3 keyed provider(s) check out.';

  test.each([
    ['an HTTP error on a real request', async () => { throw httpError(500, hostile); }],
    ['an error in a 200', async () => ({ data: { error: { message: hostile } } })],
    ['a network error', async () => { throw new Error(hostile); }],
  ])('%s', async (_what, post) => {
    const http = fakeHttp(async () => catalogue('gpt-oss-120b'), post);
    const { detail } = await checkProvider('cerebras', { env: ENV, http, probe: true });
    expect(detail).toContain('denied for [key]');
    expect(detail).not.toContain('csk-secret');
    expect(detail).not.toMatch(/[\u001b\r\n]/);
  });

  test('a model id in the list of what is served', async () => {
    const http = fakeHttp(async () => catalogue('evil/\u001b]0;title\u0007csk-secret'));
    const { detail } = await checkProvider('cerebras', { env: ENV, http });
    expect(detail).toContain('[key]');
    expect(detail).not.toMatch(/[\u001b\u0007]/);
  });

  test('a network error on the catalogue', async () => {
    const http = fakeHttp(async () => { throw new Error(hostile); });
    const { detail } = await checkProvider('cerebras', { env: ENV, http });
    expect(detail).toContain('denied for [key]');
    expect(detail).not.toMatch(/[\u001b\r\n]/);
  });
});
