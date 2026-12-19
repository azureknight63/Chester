'use strict';

const {
  PROVIDERS,
  DEFAULT_PROVIDERS,
  REASONING_KEYS,
  requestedProviders,
  credential,
  configuredModels,
  servedId,
  reasoningParams,
} = require('../providers');

describe('requestedProviders (the LLM_PROVIDERS flag)', () => {
  test('unset means OpenRouter only, which is how Chester behaved before providers existed', () => {
    expect(requestedProviders({})).toEqual({ names: ['openrouter'], unknown: [] });
    expect(DEFAULT_PROVIDERS).toEqual(['openrouter']);
  });

  test.each(['', '   ', ' , ,'])('blank value %p behaves like unset', (v) => {
    const out = requestedProviders({ LLM_PROVIDERS: v });
    // A value of only commas names nothing valid; blank/whitespace falls back to the default.
    expect(out.names).toEqual(v.includes(',') ? [] : ['openrouter']);
  });

  test('is ordered, trimmed and case-insensitive', () => {
    expect(requestedProviders({ LLM_PROVIDERS: ' Groq , CEREBRAS,openrouter ' }).names)
      .toEqual(['groq', 'cerebras', 'openrouter']);
  });

  test('drops duplicates, keeping the first position', () => {
    expect(requestedProviders({ LLM_PROVIDERS: 'groq,openrouter,groq' }).names).toEqual(['groq', 'openrouter']);
  });

  test('reports unknown names instead of guessing what a typo meant', () => {
    expect(requestedProviders({ LLM_PROVIDERS: 'groq,grok,grok' }))
      .toEqual({ names: ['groq'], unknown: ['grok'] });
  });
});

describe('credential', () => {
  test('reads the provider-specific key and trims it', () => {
    expect(credential('groq', { GROQ_API_KEY: '  gsk_test  ' })).toBe('gsk_test');
  });

  test.each([undefined, '', '   '])('%p counts as no key', (v) => {
    expect(credential('cerebras', { CEREBRAS_API_KEY: v })).toBe('');
  });

  test('keys are not shared between providers', () => {
    expect(credential('groq', { OPENROUTER_API_KEY: 'or-key' })).toBe('');
  });

  test('an unknown provider has no credential', () => {
    expect(credential('nope', { NOPE_API_KEY: 'x' })).toBe('');
  });
});

describe('configuredModels', () => {
  test('defaults to the registry slug', () => {
    expect(configuredModels('groq', {})).toEqual([PROVIDERS.groq.defaultModel]);
    expect(configuredModels('cerebras', {})).toEqual([PROVIDERS.cerebras.defaultModel]);
  });

  test('<PROVIDER>_MODEL overrides it, and may list several', () => {
    expect(configuredModels('groq', { GROQ_MODEL: 'a/one' })).toEqual(['a/one']);
    expect(configuredModels('groq', { GROQ_MODEL: ' a/one , b/two,,a/one ' })).toEqual(['a/one', 'b/two']);
  });

  test('a blank override falls back to the default', () => {
    expect(configuredModels('groq', { GROQ_MODEL: '  ' })).toEqual([PROVIDERS.groq.defaultModel]);
  });

  test('OpenRouter has none: its models come from the daily ranking', () => {
    expect(configuredModels('openrouter', { OPENROUTER_MODEL: 'x/y' })).toEqual([]);
  });
});

describe('servedId', () => {
  test('OpenRouter slugs stay bare so existing health records remain valid', () => {
    expect(servedId('openrouter', 'vendor/model:free')).toBe('vendor/model:free');
  });

  test('other hosts are namespaced, because generic slugs are shared between hosts', () => {
    expect(servedId('groq', 'gpt-oss-120b')).toBe('groq:gpt-oss-120b');
    expect(servedId('cerebras', 'gpt-oss-120b')).toBe('cerebras:gpt-oss-120b');
    expect(servedId('groq', 'gpt-oss-120b')).not.toBe(servedId('cerebras', 'gpt-oss-120b'));
  });
});

describe('reasoningParams', () => {
  test('each provider spells the control its own way', () => {
    expect(reasoningParams('openrouter', 'low')).toEqual({ reasoning: { effort: 'low' } });
    expect(reasoningParams('groq', 'low')).toEqual({ reasoning_effort: 'low', reasoning_format: 'hidden' });
    expect(reasoningParams('cerebras', 'low')).toEqual({ reasoning_effort: 'low' });
  });

  test('the effort is normalised', () => {
    expect(reasoningParams('cerebras', ' MEDIUM ')).toEqual({ reasoning_effort: 'medium' });
  });

  test.each(['off', 'none', '', '  ', undefined])('%p sends nothing', (e) => {
    expect(reasoningParams('groq', e)).toEqual({});
  });

  test('an unknown provider sends nothing', () => {
    expect(reasoningParams('nope', 'low')).toEqual({});
  });

  test('REASONING_KEYS covers every field any provider can add, so a retry can strip them all', () => {
    for (const name of Object.keys(PROVIDERS)) {
      for (const key of Object.keys(reasoningParams(name, 'low'))) expect(REASONING_KEYS.has(key)).toBe(true);
    }
    expect([...REASONING_KEYS].sort()).toEqual(['reasoning', 'reasoning_effort', 'reasoning_format']);
  });
});

describe('registry sanity', () => {
  test.each(Object.keys(PROVIDERS))('%s is a complete entry', (name) => {
    const p = PROVIDERS[name];
    expect(p.url).toMatch(/^https:\/\/.+\/chat\/completions$/);
    expect(p.modelsUrl).toMatch(/^https:\/\/.+\/models$/);
    expect(p.keyEnv).toMatch(/^[A-Z_]+_API_KEY$/);
    expect(typeof p.reasoning).toBe('function');
    // Every host either ranks its models (OpenRouter) or must name one to use.
    expect(p.ranked === true || (typeof p.defaultModel === 'string' && p.defaultModel.length > 0)).toBe(true);
  });
});
