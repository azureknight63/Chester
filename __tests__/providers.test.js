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

describe('requestedProviders (the LLM_PROVIDERS override)', () => {
  test('unset means fastest first: groq, cerebras, then OpenRouter', () => {
    expect(requestedProviders({})).toEqual({ names: ['groq', 'cerebras', 'openrouter'], unknown: [], explicit: false });
    expect(DEFAULT_PROVIDERS).toEqual(['groq', 'cerebras', 'openrouter']);
  });

  test('the default order is a copy: callers cannot corrupt it', () => {
    requestedProviders({}).names.push('x');
    expect(requestedProviders({}).names).toEqual(['groq', 'cerebras', 'openrouter']);
  });

  test('LLM_PROVIDERS=openrouter is the way back to OpenRouter alone', () => {
    expect(requestedProviders({ LLM_PROVIDERS: 'openrouter' }).names).toEqual(['openrouter']);
  });

  test.each(['', '   '])('blank value %p behaves like unset', (v) => {
    const out = requestedProviders({ LLM_PROVIDERS: v });
    expect(out.names).toEqual(DEFAULT_PROVIDERS);
    expect(out.explicit).toBe(false);
  });

  test('a value of only commas names nothing valid, and is explicit', () => {
    expect(requestedProviders({ LLM_PROVIDERS: ' , ,' })).toEqual({ names: [], unknown: [], explicit: true });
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
      .toEqual({ names: ['groq'], unknown: ['grok'], explicit: true });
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

describe('safeText', () => {
  const { safeText } = require('../providers');

  test('the key is blanked before the cut, so no part of it can be left showing', () => {
    const key = 'sk-abcdefghijklmnopqrstuvwxyz';
    const out = safeText(`${'x'.repeat(190)}${key}`, key);
    expect(out).toHaveLength(195);                  // 190 x's and "[key]"
    expect(out.endsWith('[key]')).toBe(true);
    expect(out).not.toContain('sk-a');
  });

  test('line breaks, escapes and direction overrides become spaces', () => {
    expect(safeText('a\r\nb\u001b[31mc\u202ed\u2028e')).toBe('a b [31mc d e');
  });

  test('something that is not text is written as JSON, and nothing at all is not a crash', () => {
    expect(safeText({ code: 429 })).toBe('{"code":429}');
    expect(safeText(undefined)).toBe('undefined');
  });
});
