'use strict';

/**
 * llm.test.js
 *
 * resetModules in beforeEach gives each test a clean module instance.
 * All mocks are re-required inside beforeEach (after the reset) so
 * mock.mockResolvedValue() calls actually affect the module under test.
 */

jest.mock('axios');
jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../modelManager');

let axios;
let cron;
let modelManager;

const FREE_MODELS = ['vendor/roleplay-model', 'vendor/general-model'];
const FALLBACK_MODEL = 'vendor/hard-fallback';

const chatOk = (text) => ({
    data: { choices: [{ message: { content: text } }] },
});

const apiErr = (message, status = 429) => {
    const err = new Error(message);
    err.response = { status, data: { error: { message } } };
    return err;
};

function mockClient(postFn) {
    const instance = { post: postFn };
    axios.create.mockReturnValue(instance);
    return instance;
}

function load() { return require('../llm'); }

beforeEach(() => {
    jest.resetModules();
    axios = require('axios');
    cron = require('node-cron');
    modelManager = require('../modelManager');
    process.env.OPENROUTER_API_KEY = 'test-key';
    // The default chain uses every provider that has a key, so a developer's own
    // shell must not leak other providers' keys into the OpenRouter-only tests.
    for (const k of ['LLM_PROVIDERS', 'GROQ_API_KEY', 'CEREBRAS_API_KEY', 'GROQ_MODEL', 'CEREBRAS_MODEL']) delete process.env[k];
    process.env.OPENROUTER_FALLBACK_MODEL = FALLBACK_MODEL;
    process.env.LLM_HEALTH_FILE = 'off';   // keep the failure memory in-process unless a test opts in
    modelManager.getFreeModels.mockResolvedValue([...FREE_MODELS]);
});

afterEach(() => {
    for (const k of [
        'LLM_REASONING_EFFORT', 'LLM_TIMEOUT_MS', 'LLM_TOTAL_TIMEOUT_MS', 'LLM_HEALTH_FILE',
        'LLM_PROVIDERS', 'GROQ_API_KEY', 'CEREBRAS_API_KEY', 'GROQ_MODEL', 'CEREBRAS_MODEL',
        'LLM_MAX_TOKENS', 'LLM_TEMPERATURE',
    ]) delete process.env[k];
    jest.useRealTimers();
    jest.restoreAllMocks();
});

describe('daily refresh cron', () => {
    test('registers a midnight UTC cron job when the module is loaded', () => {
        load();
        expect(cron.schedule).toHaveBeenCalledWith(
            '0 0 * * *',
            expect.any(Function),
            { timezone: 'UTC' },
        );
    });
});

describe('security — missing API key', () => {
    test('throws clearly instead of sending "Bearer undefined"', async () => {
        delete process.env.OPENROUTER_API_KEY;
        axios.create.mockImplementation(() => {
            throw new Error('OPENROUTER_API_KEY is not set in the environment.');
        });
        const { chat } = load();
        await expect(chat([{ role: 'user', content: 'hi' }]))
            .rejects.toThrow('OPENROUTER_API_KEY is not set');
    });
});

describe('callModel — request body', () => {
    test('uses default max_tokens (1024) and temperature (0.8) when opts not supplied', async () => {
        const post = jest.fn().mockResolvedValue(chatOk('hello'));
        mockClient(post);
        await load().chat([{ role: 'user', content: 'hi' }]);
        const body = post.mock.calls[0][1];
        expect(body.max_tokens).toBe(1024);
        expect(body.temperature).toBe(0.8);
    });

    test('opts.max_tokens and opts.temperature override defaults', async () => {
        const post = jest.fn().mockResolvedValue(chatOk('hello'));
        mockClient(post);
        await load().chat([{ role: 'user', content: 'hi' }], { max_tokens: 256, temperature: 0.3 });
        const body = post.mock.calls[0][1];
        expect(body.max_tokens).toBe(256);
        expect(body.temperature).toBe(0.3);
    });

    test('unknown opts keys are NOT forwarded to the request body', async () => {
        const post = jest.fn().mockResolvedValue(chatOk('hello'));
        mockClient(post);
        await load().chat([{ role: 'user', content: 'hi' }], { stream: true, unsupported: 'x' });
        const body = post.mock.calls[0][1];
        expect(body.stream).toBeUndefined();
        expect(body.unsupported).toBeUndefined();
    });

    test('messages array is forwarded to the API unchanged', async () => {
        const messages = [
            { role: 'system', content: 'Be Chester.' },
            { role: 'user', content: 'Hello.' },
        ];
        const post = jest.fn().mockResolvedValue(chatOk('Indeed.'));
        mockClient(post);
        await load().chat(messages);
        expect(post.mock.calls[0][1].messages).toEqual(messages);
    });
});

describe('callModel — reasoning effort', () => {
    const run = async () => {
        const post = jest.fn().mockResolvedValue(chatOk('hello'));
        mockClient(post);
        await load().chat([{ role: 'user', content: 'hi' }]);
        return post.mock.calls[0][1];
    };

    test('asks for low reasoning effort by default', async () => {
        expect((await run()).reasoning).toEqual({ effort: 'low' });
    });

    test('LLM_REASONING_EFFORT overrides the effort', async () => {
        process.env.LLM_REASONING_EFFORT = 'Medium';
        expect((await run()).reasoning).toEqual({ effort: 'medium' });
    });

    test.each(['off', 'none', ''])('LLM_REASONING_EFFORT=%p sends no reasoning parameter', async (v) => {
        process.env.LLM_REASONING_EFFORT = v;
        expect((await run()).reasoning).toBeUndefined();
    });
});

describe('callModel — response validation', () => {
    test('empty choices array causes waterfall to exhaust and throw', async () => {
        const post = jest.fn().mockResolvedValue({ data: { choices: [] } });
        mockClient(post);
        await expect(load().chat([{ role: 'user', content: 'hi' }]))
            .rejects.toThrow('All models exhausted');
    });

    test('whitespace-only content causes waterfall to exhaust and throw', async () => {
        const post = jest.fn().mockResolvedValue({
            data: { choices: [{ message: { content: '   ' } }] },
        });
        mockClient(post);
        await expect(load().chat([{ role: 'user', content: 'hi' }]))
            .rejects.toThrow('All models exhausted');
    });
});

describe('chat() — waterfall fallback', () => {
    test('returns text and model name from the first successful call', async () => {
        const post = jest.fn().mockResolvedValue(chatOk('Great reply.'));
        mockClient(post);
        const result = await load().chat([{ role: 'user', content: 'hi' }]);
        expect(result.text).toBe('Great reply.');
        expect(result.model).toBe(FREE_MODELS[0]);
        expect(post).toHaveBeenCalledTimes(1);
    });

    test('falls back to second free model when first fails', async () => {
        const post = jest.fn()
            .mockRejectedValueOnce(apiErr('rate limited'))
            .mockResolvedValueOnce(chatOk('Second reply.'));
        mockClient(post);
        const result = await load().chat([{ role: 'user', content: 'hi' }]);
        expect(result.text).toBe('Second reply.');
        expect(result.model).toBe(FREE_MODELS[1]);
        expect(post).toHaveBeenCalledTimes(2);
    });

    test('falls back to FALLBACK_MODEL when all free models fail', async () => {
        const post = jest.fn()
            .mockRejectedValueOnce(apiErr('offline'))
            .mockRejectedValueOnce(apiErr('offline'))
            .mockResolvedValueOnce(chatOk('Fallback.'));
        mockClient(post);
        const result = await load().chat([{ role: 'user', content: 'hi' }]);
        expect(result.model).toBe(FALLBACK_MODEL);
        expect(post).toHaveBeenCalledTimes(3);
    });

    test('throws when every model including the hard fallback fails', async () => {
        const post = jest.fn().mockRejectedValue(apiErr('total outage'));
        mockClient(post);
        await expect(load().chat([{ role: 'user', content: 'hi' }]))
            .rejects.toThrow('All models exhausted');
    });

    test('fallback model is not called twice when already in the free list', async () => {
        modelManager.getFreeModels.mockResolvedValue([FREE_MODELS[0], FALLBACK_MODEL]);
        const post = jest.fn()
            .mockRejectedValueOnce(apiErr('offline'))
            .mockResolvedValueOnce(chatOk('ok'));
        mockClient(post);
        await load().chat([{ role: 'user', content: 'hi' }]);
        expect(post).toHaveBeenCalledTimes(2);
    });

    test('goes straight to FALLBACK_MODEL when getFreeModels throws', async () => {
        modelManager.getFreeModels.mockRejectedValue(new Error('cache and network down'));
        const post = jest.fn().mockResolvedValue(chatOk('Emergency reply.'));
        mockClient(post);
        const result = await load().chat([{ role: 'user', content: 'hi' }]);
        expect(result.model).toBe(FALLBACK_MODEL);
        expect(post).toHaveBeenCalledTimes(1);
    });
});

describe('chat() — hard time limits', () => {
    // A post() that never answers on its own but honours the AbortSignal, as axios does.
    const hang = (_url, _body, config) => new Promise((_, reject) => {
        config.signal.addEventListener('abort', () => reject(Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' })));
    });

    test('every request carries an abort signal', async () => {
        const post = jest.fn().mockResolvedValue(chatOk('hello'));
        mockClient(post);
        await load().chat([{ role: 'user', content: 'hi' }]);
        expect(post.mock.calls[0][2].signal).toBeInstanceOf(AbortSignal);
    });

    test('a model that never replies is abandoned after LLM_TIMEOUT_MS and the next one is used', async () => {
        process.env.LLM_TIMEOUT_MS = '60';
        const post = jest.fn()
            .mockImplementationOnce(hang)
            .mockResolvedValueOnce(chatOk('Second model to the rescue.'));
        mockClient(post);
        const started = Date.now();
        const result = await load().chat([{ role: 'user', content: 'hi' }]);
        expect(result).toEqual({ text: 'Second model to the rescue.', model: FREE_MODELS[1], provider: 'openrouter' });
        expect(Date.now() - started).toBeLessThan(2000);
    });

    test('the timeout is reported as such rather than as a generic cancel', async () => {
        process.env.LLM_TIMEOUT_MS = '40';
        mockClient(jest.fn().mockImplementation(hang));
        await expect(load().chat([{ role: 'user', content: 'hi' }])).rejects.toThrow(/no reply within/);
    });

    test('gives up without calling any model once the overall budget is too small', async () => {
        process.env.LLM_TOTAL_TIMEOUT_MS = '1000';
        const post = jest.fn().mockResolvedValue(chatOk('never sent'));
        mockClient(post);
        await expect(load().chat([{ role: 'user', content: 'hi' }])).rejects.toThrow(/overall limit reached/);
        expect(post).not.toHaveBeenCalled();
    });
});

describe('chat() — remembering recent failures', () => {
    const triedModels = (post) => post.mock.calls.map((c) => c[1].model);

    test('a model that just failed is tried last on the next call', async () => {
        const post = jest.fn()
            .mockRejectedValueOnce(apiErr('too many requests'))       // call 1: model 0 fails
            .mockResolvedValueOnce(chatOk('from model 1'))            // call 1: model 1 answers
            .mockResolvedValue(chatOk('from model 1 again'));         // call 2
        mockClient(post);
        const { chat } = load();
        await chat([{ role: 'user', content: 'one' }]);
        await chat([{ role: 'user', content: 'two' }]);
        expect(triedModels(post)).toEqual([FREE_MODELS[0], FREE_MODELS[1], FREE_MODELS[1]]);
    });

    test('a failed model is still tried as a last resort', async () => {
        const post = jest.fn().mockRejectedValue(apiErr('down'));
        mockClient(post);
        const { chat } = load();
        await expect(chat([{ role: 'user', content: 'one' }])).rejects.toThrow('All models exhausted');
        await expect(chat([{ role: 'user', content: 'two' }])).rejects.toThrow('All models exhausted');
        expect(post).toHaveBeenCalledTimes(6);
    });

    test('a model that succeeds again is restored to the front', async () => {
        const [A] = FREE_MODELS;
        const post = jest.fn()
            .mockRejectedValueOnce(apiErr('blip'))          // call 1: A fails
            .mockResolvedValueOnce(chatOk('B answers'))     // call 1: B answers; A now cooling
            .mockRejectedValueOnce(apiErr('B down'))        // call 2: B (healthy models go first)
            .mockRejectedValueOnce(apiErr('fallback down')) // call 2: the hard fallback
            .mockResolvedValueOnce(chatOk('A is back'))     // call 2: A, tried last, succeeds
            .mockResolvedValue(chatOk('ok'));               // call 3
        mockClient(post);
        const { chat } = load();
        await chat([{ role: 'user', content: 'one' }]);
        const second = await chat([{ role: 'user', content: 'two' }]);
        expect(second.model).toBe(A);
        post.mockClear();
        await chat([{ role: 'user', content: 'three' }]);
        expect(triedModels(post)[0]).toBe(A);               // success cleared A's cooldown
    });

    test('an empty reply that hit the token limit is explained as spent reasoning', async () => {
        const post = jest.fn().mockResolvedValue({
            data: { choices: [{ finish_reason: 'length', message: { content: '' } }] },
        });
        mockClient(post);
        await expect(load().chat([{ role: 'user', content: 'hi' }])).rejects.toThrow(/ran out of tokens/);
    });
});

describe('chat() — rest periods grow while a model keeps failing', () => {
    const MIN = 60_000;
    const triedModels = (post) => post.mock.calls.map((c) => c[1].model);
    const timeout = () => Object.assign(new Error('no reply within 30s'), { code: 'LLM_TIMEOUT' });

    // FREE_MODELS[0] always fails; the other models answer. Returns the models tried by one call.
    async function oneCall(chat, post) {
        post.mockClear();
        post.mockImplementation(async (_u, body) => {
            if (body.model === FREE_MODELS[0]) throw timeout();
            return chatOk('ok');
        });
        await chat([{ role: 'user', content: 'hi' }]);
        return triedModels(post);
    }

    test('first failure rests 30 min, the second 1 h, the third 2 h', async () => {
        let now = 1_000_000_000_000;
        jest.spyOn(Date, 'now').mockImplementation(() => now);
        const post = jest.fn();
        mockClient(post);
        const { chat } = load();

        expect(await oneCall(chat, post)).toEqual([FREE_MODELS[0], FREE_MODELS[1]]);   // fails -> rests 30 min
        now += 29 * MIN;
        expect(await oneCall(chat, post)).toEqual([FREE_MODELS[1]]);                   // still resting
        now += 2 * MIN;                                                                // 31 min in: rested
        expect(await oneCall(chat, post)).toEqual([FREE_MODELS[0], FREE_MODELS[1]]);   // fails again -> rests 1 h
        now += 59 * MIN;
        expect(await oneCall(chat, post)).toEqual([FREE_MODELS[1]]);
        now += 2 * MIN;
        expect(await oneCall(chat, post)).toEqual([FREE_MODELS[0], FREE_MODELS[1]]);   // third failure -> rests 2 h
        now += 119 * MIN;
        expect(await oneCall(chat, post)).toEqual([FREE_MODELS[1]]);
    });

    test('rate limits (429) rest for only a minute', async () => {
        let now = 1_000_000_000_000;
        jest.spyOn(Date, 'now').mockImplementation(() => now);
        const post = jest.fn().mockRejectedValueOnce(apiErr('slow down', 429)).mockResolvedValue(chatOk('ok'));
        mockClient(post);
        const { chat } = load();
        await chat([{ role: 'user', content: 'one' }]);
        post.mockClear();
        now += 61_000;
        await chat([{ role: 'user', content: 'two' }]);
        expect(triedModels(post)[0]).toBe(FREE_MODELS[0]);                             // back in its place
    });

    test('failures are remembered across a restart when a health file is configured', async () => {
        const fs = require('fs');
        const os = require('os');
        const file = require('path').join(fs.mkdtempSync(require('path').join(os.tmpdir(), 'chester-health-')), 'h.json');
        process.env.LLM_HEALTH_FILE = file;
        try {
            const post1 = jest.fn();
            mockClient(post1);
            expect(await oneCall(load().chat, post1)).toEqual([FREE_MODELS[0], FREE_MODELS[1]]);
            expect(JSON.parse(fs.readFileSync(file, 'utf8'))[FREE_MODELS[0]].failures).toBe(1);

            // "Restart": fresh module instance, same file.
            jest.resetModules();
            axios = require('axios');
            modelManager = require('../modelManager');
            modelManager.getFreeModels.mockResolvedValue([...FREE_MODELS]);
            const post2 = jest.fn();
            mockClient(post2);
            expect(await oneCall(load().chat, post2)).toEqual([FREE_MODELS[1]]);       // goes straight to the good model
        } finally {
            fs.rmSync(require('path').dirname(file), { recursive: true, force: true });
        }
    });

    test('a corrupt health file is ignored', async () => {
        const fs = require('fs');
        const os = require('os');
        const dir = fs.mkdtempSync(require('path').join(os.tmpdir(), 'chester-health-'));
        const file = require('path').join(dir, 'h.json');
        fs.writeFileSync(file, '{ not json');
        process.env.LLM_HEALTH_FILE = file;
        try {
            const post = jest.fn().mockResolvedValue(chatOk('fine'));
            mockClient(post);
            expect((await load().chat([{ role: 'user', content: 'hi' }])).model).toBe(FREE_MODELS[0]);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('default fallback model', () => {
    test('is openrouter/free when OPENROUTER_FALLBACK_MODEL is not set', async () => {
        delete process.env.OPENROUTER_FALLBACK_MODEL;
        modelManager.getFreeModels.mockRejectedValue(new Error('down'));
        const post = jest.fn().mockResolvedValue(chatOk('ok'));
        mockClient(post);
        const result = await load().chat([{ role: 'user', content: 'hi' }]);
        expect(result.model).toBe('openrouter/free');
    });
});

// ---------------------------------------------------------------------------
// Multiple providers (LLM_PROVIDERS)
// ---------------------------------------------------------------------------

describe('multiple providers', () => {
    const { PROVIDERS } = require('../providers');
    const GROQ_ID = 'groq:openai/gpt-oss-120b';
    const CEREBRAS_ID = 'cerebras:gpt-oss-120b';
    const hostOf = (call) => Object.keys(PROVIDERS).find((n) => PROVIDERS[n].url === call[0]);
    const hostsTried = (post) => post.mock.calls.map(hostOf);
    const modelsTried = (post) => post.mock.calls.map((c) => c[1].model);

    /** A post() that answers by provider: `answers[provider]` is a function (body) => response or throws. */
    function byProvider(answers) {
        const post = jest.fn(async (url, body) => {
            const provider = Object.keys(PROVIDERS).find((n) => PROVIDERS[n].url === url);
            return answers[provider](body);
        });
        mockClient(post);
        return post;
    }
    const ok = (text = 'ok') => () => chatOk(text);
    const fail = (message, status) => () => { throw apiErr(message, status); };
    const ask = (chat) => chat([{ role: 'user', content: 'hi' }]);

    beforeEach(() => {
        process.env.GROQ_API_KEY = 'groq-key';
        process.env.CEREBRAS_API_KEY = 'cerebras-key';
        jest.spyOn(console, 'warn').mockImplementation(() => { });
        jest.spyOn(console, 'log').mockImplementation(() => { });
    });

    describe('the default order and the LLM_PROVIDERS override', () => {
        test('without LLM_PROVIDERS every provider that has a key is used, fastest first', async () => {
            const post = byProvider({ openrouter: ok('or'), groq: ok('from groq'), cerebras: ok('c') });
            const result = await ask(load().chat);
            expect(result).toEqual({ text: 'from groq', model: GROQ_ID, provider: 'groq' });
            expect(hostsTried(post)).toEqual(['groq']);
        });

        test('the default order is groq, then cerebras, then openrouter', async () => {
            const post = byProvider({ groq: fail('down', 503), cerebras: fail('down', 503), openrouter: ok('or') });
            const result = await ask(load().chat);
            expect(result.provider).toBe('openrouter');
            expect(hostsTried(post)).toEqual(['groq', 'cerebras', 'openrouter']);
        });

        test('a deployment with only an OpenRouter key behaves exactly as it did before other hosts existed', async () => {
            delete process.env.GROQ_API_KEY;
            delete process.env.CEREBRAS_API_KEY;
            const post = byProvider({ openrouter: ok('or'), groq: ok('never'), cerebras: ok('never') });
            const result = await ask(load().chat);
            expect(result).toEqual({ text: 'or', model: FREE_MODELS[0], provider: 'openrouter' });
            expect(hostsTried(post)).toEqual(['openrouter']);
        });

        test('LLM_PROVIDERS=openrouter switches the other hosts off even though their keys are present', async () => {
            process.env.LLM_PROVIDERS = 'openrouter';
            const post = byProvider({ openrouter: ok('or'), groq: ok('groq'), cerebras: ok('cerebras') });
            const result = await ask(load().chat);
            expect(result.provider).toBe('openrouter');
            expect(hostsTried(post)).toEqual(['openrouter']);
        });

        test('LLM_PROVIDERS reorders the chain', async () => {
            process.env.LLM_PROVIDERS = 'cerebras,groq,openrouter';
            const post = byProvider({ openrouter: ok('or'), groq: ok('g'), cerebras: ok('from cerebras') });
            const result = await ask(load().chat);
            expect(result).toEqual({ text: 'from cerebras', model: CEREBRAS_ID, provider: 'cerebras' });
            expect(hostsTried(post)).toEqual(['cerebras']);
        });

        test('the providers in use are announced once', async () => {
            byProvider({ groq: ok(), openrouter: ok(), cerebras: ok() });
            const { chat } = load();
            await ask(chat);
            await ask(chat);
            const lines = console.log.mock.calls.map((c) => c.join(' ')).filter((m) => m.includes('Providers in use'));
            expect(lines).toEqual(['[LLM] Providers in use, in order: groq, cerebras, openrouter.']);
        });

        test('a provider that is only missing from the default order is skipped without any warning', async () => {
            delete process.env.GROQ_API_KEY;
            delete process.env.CEREBRAS_API_KEY;
            byProvider({ openrouter: ok() });
            await ask(load().chat);
            const warned = console.warn.mock.calls.map((c) => c.join(' ')).filter((m) => /GROQ_API_KEY|CEREBRAS_API_KEY/.test(m));
            expect(warned).toEqual([]);
        });

        test('LLM_PROVIDERS sets the order: the first listed provider answers first', async () => {
            process.env.LLM_PROVIDERS = 'groq,cerebras,openrouter';
            const post = byProvider({ openrouter: ok('or'), groq: ok('from groq'), cerebras: ok('c') });
            const result = await ask(load().chat);
            expect(result).toEqual({ text: 'from groq', model: GROQ_ID, provider: 'groq' });
            expect(hostsTried(post)).toEqual(['groq']);
        });

        test('falls down the chain in order: groq, then cerebras, then openrouter', async () => {
            process.env.LLM_PROVIDERS = 'groq,cerebras,openrouter';
            const post = byProvider({ groq: fail('down', 503), cerebras: fail('down', 503), openrouter: ok('or') });
            const result = await ask(load().chat);
            expect(result.provider).toBe('openrouter');
            expect(hostsTried(post)).toEqual(['groq', 'cerebras', 'openrouter']);
        });

        test('OpenRouter keeps its ranked list and hard fallback when it is not first', async () => {
            process.env.LLM_PROVIDERS = 'groq,openrouter';
            const post = byProvider({
                groq: fail('down', 503),
                openrouter: (b) => { if (b.model !== FALLBACK_MODEL) throw apiErr('no', 503); return chatOk('last resort'); },
            });
            await ask(load().chat);
            expect(modelsTried(post)).toEqual(['openai/gpt-oss-120b', ...FREE_MODELS, FALLBACK_MODEL]);
        });

        test('an unknown name is ignored with a warning, once', async () => {
            process.env.LLM_PROVIDERS = 'grok,openrouter';
            byProvider({ openrouter: ok() });
            const { chat } = load();
            await ask(chat);
            await ask(chat);
            const warnings = console.warn.mock.calls.map((c) => c.join(' ')).filter((m) => /unknown provider "grok"/.test(m));
            expect(warnings).toHaveLength(1);
        });

        test('naming only unknown providers is an error that says so, not a silent fallback to OpenRouter', async () => {
            process.env.LLM_PROVIDERS = 'grok';
            const post = byProvider({ openrouter: ok() });
            await expect(ask(load().chat)).rejects.toThrow(/names no known provider/);
            expect(post).not.toHaveBeenCalled();
        });
    });

    describe('keys', () => {
        test('a listed provider with no key is skipped and never contacted', async () => {
            process.env.LLM_PROVIDERS = 'groq,cerebras,openrouter';
            delete process.env.GROQ_API_KEY;
            delete process.env.CEREBRAS_API_KEY;
            const post = byProvider({ openrouter: ok('or') });
            const result = await ask(load().chat);
            expect(result.provider).toBe('openrouter');
            expect(hostsTried(post)).toEqual(['openrouter']);
        });

        test('a provider named in LLM_PROVIDERS but missing its key is announced once, naming the variable to set', async () => {
            process.env.LLM_PROVIDERS = 'groq,openrouter';
            delete process.env.GROQ_API_KEY;
            byProvider({ openrouter: ok() });
            const { chat } = load();
            await ask(chat);
            await ask(chat);
            const notes = console.warn.mock.calls.map((c) => c.join(' ')).filter((m) => m.includes('GROQ_API_KEY'));
            expect(notes).toHaveLength(1);
        });

        test('each provider is sent only its own key, and only OpenRouter gets its attribution headers', async () => {
            process.env.LLM_PROVIDERS = 'groq,openrouter';
            byProvider({ groq: fail('down', 503), openrouter: ok() });
            await ask(load().chat);
            const headersFor = (i) => axios.create.mock.calls[i][0].headers;
            const groqHeaders = headersFor(0);
            const orHeaders = headersFor(axios.create.mock.calls.length - 1);
            expect(groqHeaders.Authorization).toBe('Bearer groq-key');
            expect(groqHeaders['HTTP-Referer']).toBeUndefined();
            expect(orHeaders.Authorization).toBe('Bearer test-key');
            expect(orHeaders['X-Title']).toBe('Chester');
        });

        test('with no usable key anywhere, fails fast and says which variables to set', async () => {
            process.env.LLM_PROVIDERS = 'groq,cerebras';
            delete process.env.GROQ_API_KEY;
            delete process.env.CEREBRAS_API_KEY;
            const post = byProvider({});
            await expect(ask(load().chat)).rejects.toThrow(/No LLM provider is configured.*GROQ_API_KEY.*CEREBRAS_API_KEY/);
            expect(post).not.toHaveBeenCalled();
        });

        test('OpenRouter model discovery is not even attempted when OpenRouter is not in use', async () => {
            process.env.LLM_PROVIDERS = 'groq';
            byProvider({ groq: ok() });
            await ask(load().chat);
            expect(modelManager.getFreeModels).not.toHaveBeenCalled();
        });
    });

    describe('models', () => {
        test('uses the registry default model for a fixed-model provider', async () => {
            process.env.LLM_PROVIDERS = 'cerebras';
            const post = byProvider({ cerebras: ok() });
            const result = await ask(load().chat);
            expect(modelsTried(post)).toEqual(['gpt-oss-120b']);
            expect(result.model).toBe(CEREBRAS_ID);
        });

        test('<PROVIDER>_MODEL overrides it, and a comma list is tried in order', async () => {
            process.env.LLM_PROVIDERS = 'groq';
            process.env.GROQ_MODEL = 'vendor/first, vendor/second';
            const post = byProvider({ groq: (b) => { if (b.model === 'vendor/first') throw apiErr('retired', 404); return chatOk('ok'); } });
            const result = await ask(load().chat);
            expect(modelsTried(post)).toEqual(['vendor/first', 'vendor/second']);
            expect(result.model).toBe('groq:vendor/second');
        });
    });

    describe('OpenRouter model list is only looked up when the chain reaches OpenRouter', () => {
        test('not at all while an earlier provider answers', async () => {
            byProvider({ groq: ok('fast'), cerebras: ok(), openrouter: ok() });
            await ask(load().chat);
            expect(modelManager.getFreeModels).not.toHaveBeenCalled();
        });

        test('a broken model list cannot slow down or break a reply from an earlier provider', async () => {
            modelManager.getFreeModels.mockRejectedValue(new Error('openrouter models endpoint is down'));
            byProvider({ groq: ok('fast'), cerebras: ok(), openrouter: ok() });
            const result = await ask(load().chat);
            expect(result.provider).toBe('groq');
        });

        test('looked up once the chain falls through to OpenRouter', async () => {
            const post = byProvider({ groq: fail('down', 503), cerebras: fail('down', 503), openrouter: ok('or') });
            const result = await ask(load().chat);
            expect(modelManager.getFreeModels).toHaveBeenCalledTimes(1);
            expect(result).toMatchObject({ provider: 'openrouter', model: FREE_MODELS[0] });
            expect(hostsTried(post)).toEqual(['groq', 'cerebras', 'openrouter']);
        });

        test('a broken model list still leaves OpenRouter its hard fallback model', async () => {
            modelManager.getFreeModels.mockRejectedValue(new Error('down'));
            const post = byProvider({ groq: fail('down', 503), cerebras: fail('down', 503), openrouter: ok('or') });
            const result = await ask(load().chat);
            expect(result.model).toBe(FALLBACK_MODEL);
            expect(modelsTried(post).slice(-1)).toEqual([FALLBACK_MODEL]);
        });

        test('a provider that is resting is still tried last, and its models are only expanded then', async () => {
            // Groq answers a 401: it rests. Next chat, healthy providers go first and Groq only as a last resort.
            const post = byProvider({ groq: fail('bad key', 401), cerebras: ok('c'), openrouter: ok('or') });
            const { chat } = load();
            await ask(chat);
            post.mockClear();
            byProvider({ groq: ok('g'), cerebras: fail('down', 503), openrouter: fail('down', 503) });
            const result = await ask(chat);
            expect(result.provider).toBe('groq');            // everyone else failed, so the resting one is the last resort
        });
    });

    describe('request shape', () => {
        test.each([
            ['openrouter', { reasoning: { effort: 'low' } }],
            ['groq', { reasoning_effort: 'low', reasoning_format: 'hidden' }],
            ['cerebras', { reasoning_effort: 'low' }],
        ])('%s asks for low reasoning in its own dialect', async (provider, expected) => {
            process.env.LLM_PROVIDERS = provider;
            const post = byProvider({ [provider]: ok() });
            await ask(load().chat);
            const body = post.mock.calls[0][1];
            for (const [k, v] of Object.entries(expected)) expect(body[k]).toEqual(v);
            // ...and nothing from another provider's dialect.
            const others = ['reasoning', 'reasoning_effort', 'reasoning_format'].filter((k) => !(k in expected));
            for (const k of others) expect(body[k]).toBeUndefined();
        });

        test('LLM_REASONING_EFFORT=off sends no reasoning field to any provider', async () => {
            process.env.LLM_REASONING_EFFORT = 'off';
            process.env.LLM_PROVIDERS = 'groq,cerebras,openrouter';
            const post = byProvider({ groq: fail('x', 503), cerebras: fail('x', 503), openrouter: ok() });
            await ask(load().chat);
            for (const call of post.mock.calls) {
                expect(call[1]).not.toHaveProperty('reasoning');
                expect(call[1]).not.toHaveProperty('reasoning_effort');
                expect(call[1]).not.toHaveProperty('reasoning_format');
            }
        });

        test('a 400 that blames the reasoning block is retried once without it, on the same model', async () => {
            process.env.LLM_PROVIDERS = 'openrouter';
            const post = byProvider({
                openrouter: (b) => {
                    if (b.reasoning) throw apiErr('Reasoning is mandatory for this endpoint and cannot be disabled', 400);
                    return chatOk('answered without the hint');
                },
            });
            const result = await ask(load().chat);
            expect(result).toMatchObject({ text: 'answered without the hint', model: FREE_MODELS[0] });
            expect(post).toHaveBeenCalledTimes(2);
            expect(post.mock.calls[1][1].model).toBe(FREE_MODELS[0]);
            expect(post.mock.calls[1][1]).not.toHaveProperty('reasoning');
        });

        test('the retry strips Groq-style fields too', async () => {
            process.env.LLM_PROVIDERS = 'groq';
            const post = byProvider({
                groq: (b) => {
                    if (b.reasoning_effort) throw apiErr('unsupported value for reasoning_effort', 400);
                    return chatOk('ok');
                },
            });
            await ask(load().chat);
            expect(post.mock.calls[1][1]).not.toHaveProperty('reasoning_effort');
            expect(post.mock.calls[1][1]).not.toHaveProperty('reasoning_format');
        });

        test('a 400 that is about something else is not retried', async () => {
            process.env.LLM_PROVIDERS = 'groq';
            const post = byProvider({ groq: fail('invalid model id', 400) });
            await expect(ask(load().chat)).rejects.toThrow('All models exhausted');
            expect(post).toHaveBeenCalledTimes(1);
        });
    });

    describe('what a failure means', () => {
        const reasonFor = async (status, message = 'nope') => {
            process.env.LLM_PROVIDERS = 'groq';
            byProvider({ groq: fail(message, status) });
            try { await ask(load().chat); } catch (e) { return e.message; }
            return '';
        };

        test('401 says the key was rejected and names the variable', async () => {
            expect(await reasonFor(401)).toMatch(/Groq rejected the API key \(check GROQ_API_KEY\)/);
        });

        test('402 says there is no usable quota, which is a billing problem and not a bug', async () => {
            expect(await reasonFor(402)).toMatch(/no usable quota.*billing or credit/);
        });

        test('404 says the slug may be retired and points at the check tool', async () => {
            expect(await reasonFor(404)).toMatch(/slug may have been retired.*npm run check:providers/);
        });

        test('other failures keep the provider message unchanged', async () => {
            expect(await reasonFor(500, 'upstream exploded')).toMatch(/groq:openai\/gpt-oss-120b: upstream exploded/);
        });

        test('a rejected key rests the whole provider, so the next chat goes elsewhere first', async () => {
            process.env.LLM_PROVIDERS = 'groq,openrouter';
            const post = byProvider({ groq: fail('bad key', 401), openrouter: ok() });
            const { chat } = load();
            await ask(chat);                       // groq 401, openrouter answers
            post.mockClear();
            await ask(chat);
            expect(hostsTried(post)[0]).toBe('openrouter');
        });

        test("one provider's failures do not bench another host's model with the same slug", async () => {
            // OpenRouter really serves openai/gpt-oss-120b; Groq calls it the same thing.
            process.env.LLM_PROVIDERS = 'groq,openrouter';
            modelManager.getFreeModels.mockResolvedValue(['openai/gpt-oss-120b', 'vendor/other']);
            const post = byProvider({ groq: fail('retired', 404), openrouter: ok() });
            const { chat } = load();
            await ask(chat);
            post.mockClear();
            const second = await ask(chat);
            expect(second.model).toBe('openai/gpt-oss-120b');   // OpenRouter's, first and still healthy
            expect(modelsTried(post)[0]).toBe('openai/gpt-oss-120b');
            expect(hostsTried(post)).toEqual(['openrouter']);
        });
    });

    describe('rate limits', () => {
        const tooMany = (retryAfter, message = 'slow down') => () => {
            const e = apiErr(message, 429);
            e.response.headers = retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) };
            throw e;
        };

        test('Retry-After decides how long a rate-limited model rests', async () => {
            let now = 1_000_000_000_000;
            jest.spyOn(Date, 'now').mockImplementation(() => now);
            process.env.LLM_PROVIDERS = 'groq,openrouter';
            const post = byProvider({ groq: tooMany(120), openrouter: ok() });
            const { chat } = load();
            await ask(chat);
            now += 100_000;                         // 100s: still inside the 120s the provider asked for
            post.mockClear();
            await ask(chat);
            expect(hostsTried(post)[0]).toBe('openrouter');
            now += 30_000;                          // 130s: it may be tried first again
            post.mockClear();
            byProvider({ groq: ok('back'), openrouter: ok() });
            const third = await ask(chat);
            expect(third.provider).toBe('groq');
        });

        test('a tiny Retry-After is raised to a sane minimum rather than hammering the host', async () => {
            let now = 1_000_000_000_000;
            jest.spyOn(Date, 'now').mockImplementation(() => now);
            process.env.LLM_PROVIDERS = 'groq,openrouter';
            const post = byProvider({ groq: tooMany(1), openrouter: ok() });
            const { chat } = load();
            await ask(chat);
            now += 10_000;                          // well past 1s, but inside the 30s floor
            post.mockClear();
            await ask(chat);
            expect(hostsTried(post)[0]).toBe('openrouter');
        });

        test("OpenRouter's daily free-model cap rests the whole provider, not model by model", async () => {
            process.env.LLM_PROVIDERS = 'openrouter,groq';
            const post = byProvider({
                openrouter: fail('Rate limit exceeded: free-models-per-day', 429),
                groq: ok('groq saves the day'),
            });
            const { chat } = load();
            const first = await ask(chat);
            // One doomed OpenRouter call, not one per ranked model, then straight to Groq.
            expect(hostsTried(post)).toEqual(['openrouter', 'groq']);
            expect(first.provider).toBe('groq');

            post.mockClear();
            await ask(chat);
            expect(hostsTried(post)).toEqual(['groq']);   // OpenRouter is tried last now, and not needed
        });

        test('the daily-cap rest ends at the next 00:00 UTC', async () => {
            let now = Date.UTC(2026, 11, 19, 22, 0, 0);   // 22:00 UTC
            jest.spyOn(Date, 'now').mockImplementation(() => now);
            process.env.LLM_PROVIDERS = 'openrouter,groq';
            const post = byProvider({ openrouter: fail('free-models-per-day', 429), groq: ok() });
            const { chat } = load();
            await ask(chat);
            now = Date.UTC(2026, 11, 19, 23, 30, 0);
            post.mockClear();
            await ask(chat);
            expect(hostsTried(post)[0]).toBe('groq');
            now = Date.UTC(2026, 11, 20, 0, 5, 0);        // just past midnight UTC
            post.mockClear();
            byProvider({ openrouter: ok('or is back'), groq: ok() });
            // Model-level rests (2 models here) have also expired by then; provider rest is the point.
            const result = await ask(chat);
            expect(result.provider).toBe('openrouter');
        });

        test('with every provider resting, they are still tried rather than giving up', async () => {
            process.env.LLM_PROVIDERS = 'groq,cerebras';
            const post = byProvider({ groq: fail('bad key', 401), cerebras: fail('no credit', 402) });
            const { chat } = load();
            await expect(ask(chat)).rejects.toThrow('All models exhausted');
            post.mockClear();
            byProvider({ groq: ok('works now'), cerebras: ok() });
            const result = await ask(chat);                // keys fixed; both were resting
            expect(result.text).toBe('works now');
        });
    });

    describe('optional work: the providers restriction, skipResting and isAvailable', () => {
        const restricted = { providers: ['groq', 'cerebras'], skipResting: true };

        test('a restriction keeps OpenRouter out of it even when everything else fails', async () => {
            const post = byProvider({ groq: fail('down', 503), cerebras: fail('down', 503), openrouter: ok('or') });
            await expect(load().chat([{ role: 'user', content: 'hi' }], restricted)).rejects.toThrow('All models exhausted');
            expect(hostsTried(post)).toEqual(['groq', 'cerebras']);
        });

        test('a restriction keeps the operator\'s order', async () => {
            process.env.LLM_PROVIDERS = 'cerebras,groq,openrouter';
            const post = byProvider({ cerebras: ok('c'), groq: ok('g'), openrouter: ok('or') });
            const result = await load().chat([{ role: 'user', content: 'hi' }], restricted);
            expect(result.provider).toBe('cerebras');
            expect(hostsTried(post)).toEqual(['cerebras']);
        });

        test('restricted to providers that LLM_PROVIDERS has switched off: a clear error, no calls', async () => {
            process.env.LLM_PROVIDERS = 'openrouter';
            const post = byProvider({ openrouter: ok(), groq: ok(), cerebras: ok() });
            const err = await load().chat([{ role: 'user', content: 'hi' }], restricted).catch((e) => e);
            expect(err.code).toBe('LLM_NO_PROVIDER');
            expect(err.message).toMatch(/None of the allowed providers \(groq, cerebras\)/);
            expect(post).not.toHaveBeenCalled();
        });

        test('restricted to providers that have no key: says which variables are missing', async () => {
            delete process.env.GROQ_API_KEY;
            delete process.env.CEREBRAS_API_KEY;
            const err = await load().chat([{ role: 'user', content: 'hi' }], restricted).catch((e) => e);
            expect(err.code).toBe('LLM_NO_PROVIDER');
            expect(err.message).toMatch(/GROQ_API_KEY.*CEREBRAS_API_KEY/);
        });

        test('skipResting: a provider that was just rejected is not tried again, the other one is', async () => {
            const post = byProvider({ groq: fail('bad key', 401), cerebras: ok('c'), openrouter: ok('or') });
            const { chat } = load();
            await chat([{ role: 'user', content: 'hi' }], restricted);         // groq 401 -> rests, cerebras answers
            post.mockClear();
            const result = await chat([{ role: 'user', content: 'hi' }], restricted);
            expect(result.provider).toBe('cerebras');
            expect(hostsTried(post)).toEqual(['cerebras']);
        });

        test('skipResting: with every allowed provider resting nothing is sent, and the error says so', async () => {
            const post = byProvider({ groq: fail('bad key', 401), cerebras: fail('no credit', 402), openrouter: ok('or') });
            const { chat } = load();
            await expect(chat([{ role: 'user', content: 'hi' }], restricted)).rejects.toThrow('All models exhausted');
            post.mockClear();
            const err = await chat([{ role: 'user', content: 'hi' }], restricted).catch((e) => e);
            expect(err.code).toBe('LLM_UNAVAILABLE');
            expect(post).not.toHaveBeenCalled();
        });

        test('without skipResting the same resting providers are still tried as a last resort (direct replies)', async () => {
            byProvider({ groq: fail('bad key', 401), cerebras: fail('no credit', 402), openrouter: ok('or') });
            const { chat } = load();
            await chat([{ role: 'user', content: 'hi' }]);                        // both rest, openrouter answers
            const post = byProvider({ groq: ok('works again'), cerebras: fail('still no credit', 402), openrouter: fail('down', 503) });
            const result = await chat([{ role: 'user', content: 'hi' }]);         // everything else failed: resting groq is the last resort
            expect(result.text).toBe('works again');
            expect(hostsTried(post)).toContain('groq');
        });

        test('skipResting passes a resting provider over before looking up its models (no OpenRouter list fetch)', async () => {
            process.env.LLM_PROVIDERS = 'openrouter';
            byProvider({ openrouter: fail('bad key', 401) });
            const { chat } = load();
            const only = { providers: ['openrouter'], skipResting: true };
            await expect(chat([{ role: 'user', content: 'hi' }], only)).rejects.toThrow('All models exhausted');   // OpenRouter now rests
            expect(modelManager.getFreeModels).toHaveBeenCalledTimes(1);                                         // the first call did need the list
            const err = await chat([{ role: 'user', content: 'hi' }], only).catch((e) => e);
            expect(err.code).toBe('LLM_UNAVAILABLE');
            expect(modelManager.getFreeModels).toHaveBeenCalledTimes(1);                                         // the second did not
        });

        test('a restriction that is not a list is a mistake, not "no restriction": it never quietly includes OpenRouter', async () => {
            const post = byProvider({ groq: ok('g'), cerebras: ok('c'), openrouter: ok('or') });
            const { chat, isAvailable } = load();
            for (const providers of ['groq', new Set(['groq']), { groq: true }, 5, true]) {
                await expect(chat([{ role: 'user', content: 'hi' }], { providers })).rejects.toThrow(TypeError);
                expect(() => isAvailable({ providers })).toThrow(TypeError);
            }
            expect(post).not.toHaveBeenCalled();
        });

        test('no restriction at all (absent, undefined or null) means the whole chain; an empty list means nothing is allowed', async () => {
            const post = byProvider({ groq: ok('g'), cerebras: ok('c'), openrouter: ok('or') });
            const { chat, isAvailable } = load();
            for (const opts of [{}, { providers: undefined }, { providers: null }]) {
                expect((await chat([{ role: 'user', content: 'hi' }], opts)).provider).toBe('groq');
                expect(isAvailable(opts)).toBe(true);
            }
            post.mockClear();
            const err = await chat([{ role: 'user', content: 'hi' }], { providers: [] }).catch((e) => e);
            expect(err.code).toBe('LLM_NO_PROVIDER');
            expect(err.message).toMatch(/None of the allowed providers \(none\)/);
            expect(isAvailable({ providers: [] })).toBe(false);
            expect(post).not.toHaveBeenCalled();
        });

        test('skipResting must be true or false: "true" or 1 is a mistake, not a switch', async () => {
            const post = byProvider({ groq: ok('g'), cerebras: ok('c'), openrouter: ok('or') });
            const { chat } = load();
            for (const skipResting of ['true', 1, 'yes', {}, null]) {
                await expect(chat([{ role: 'user', content: 'hi' }], { skipResting })).rejects.toThrow(/skipResting/);
            }
            expect(post).not.toHaveBeenCalled();
            for (const skipResting of [true, false, undefined]) {
                expect((await chat([{ role: 'user', content: 'hi' }], { skipResting })).provider).toBe('groq');
            }
        });

        test('the error codes are exported, are what chat() throws, and cannot be changed', async () => {
            const { LLM_ERROR_CODES, chat } = load();
            expect(Object.isFrozen(LLM_ERROR_CODES)).toBe(true);
            expect(Object.values(LLM_ERROR_CODES).sort()).toEqual(['LLM_NO_PROVIDER', 'LLM_UNAVAILABLE']);
            process.env.LLM_PROVIDERS = 'openrouter';
            const noProvider = await chat([{ role: 'user', content: 'hi' }], restricted).catch((e) => e);
            expect(noProvider.code).toBe(LLM_ERROR_CODES.NO_PROVIDER);
            byProvider({ groq: fail('bad key', 401), cerebras: fail('no credit', 402), openrouter: ok() });
            delete process.env.LLM_PROVIDERS;
            const again = load();
            await again.chat([{ role: 'user', content: 'hi' }], restricted).catch(() => { });
            const unavailable = await again.chat([{ role: 'user', content: 'hi' }], restricted).catch((e) => e);
            expect(unavailable.code).toBe(again.LLM_ERROR_CODES.UNAVAILABLE);
        });

        test('"nothing to try" is only reported as LLM_UNAVAILABLE for skipResting; otherwise it is an ordinary failure', async () => {
            process.env.GROQ_API_KEY = 'k';
            process.env.LLM_PROVIDERS = 'groq';
            jest.resetModules();
            jest.doMock('../providers', () => ({ ...jest.requireActual('../providers'), configuredModels: () => [] }));
            try {
                const { chat } = load();
                const plain = await chat([{ role: 'user', content: 'hi' }]).catch((e) => e);
                expect(plain.message).toMatch(/All models exhausted/);
                expect(plain.code).toBeUndefined();
                const optional = await chat([{ role: 'user', content: 'hi' }], { skipResting: true }).catch((e) => e);
                expect(optional.code).toBe('LLM_UNAVAILABLE');
            } finally {
                jest.dontMock('../providers');
            }
        });

        test('a restricted call does not log the "Providers in use" note, which describes the whole chain', async () => {
            process.env.LLM_PROVIDERS = 'groq,cerebras,openrouter';
            byProvider({ groq: ok('g') });
            jest.spyOn(console, 'log').mockImplementation(() => { });
            await load().chat([{ role: 'user', content: 'hi' }], restricted);
            const notes = console.log.mock.calls.map((c) => c.join(' ')).filter((m) => m.includes('Providers in use'));
            expect(notes).toEqual([]);
        });

        test('skipResting does not change anything while providers are healthy', async () => {
            const post = byProvider({ groq: ok('fast'), cerebras: ok('c'), openrouter: ok('or') });
            const result = await load().chat([{ role: 'user', content: 'hi' }], restricted);
            expect(result).toMatchObject({ text: 'fast', provider: 'groq' });
            expect(hostsTried(post)).toEqual(['groq']);
        });

        describe('isAvailable', () => {
            test('true when an allowed provider has a key and is not resting', () => {
                expect(load().isAvailable(restricted)).toBe(true);
            });

            test('does no network work and never looks up the OpenRouter model list', () => {
                byProvider({});
                load().isAvailable();
                expect(axios.create).not.toHaveBeenCalled();
                expect(modelManager.getFreeModels).not.toHaveBeenCalled();
            });

            test('false when the allowed providers have no key, or are switched off', () => {
                delete process.env.GROQ_API_KEY;
                delete process.env.CEREBRAS_API_KEY;
                expect(load().isAvailable(restricted)).toBe(false);
                jest.resetModules();
                process.env.GROQ_API_KEY = 'k';
                process.env.LLM_PROVIDERS = 'openrouter';
                expect(require('../llm').isAvailable(restricted)).toBe(false);
            });

            test('false once every allowed provider is resting, true again if only one is', async () => {
                const post = byProvider({ groq: fail('bad key', 401), cerebras: ok('c'), openrouter: ok() });
                const { chat, isAvailable } = load();
                await chat([{ role: 'user', content: 'hi' }], restricted);        // groq rests
                expect(isAvailable(restricted)).toBe(true);                       // cerebras is fine
                expect(isAvailable({ providers: ['groq'] })).toBe(false);
                expect(post).toHaveBeenCalled();
            });

            test('false when the only configured model of a provider is resting, true while another remains', async () => {
                process.env.GROQ_MODEL = 'vendor/one';
                byProvider({ groq: fail('retired', 404) });
                let mod = load();
                await mod.chat([{ role: 'user', content: 'hi' }], { providers: ['groq'] }).catch(() => { });
                expect(mod.isAvailable({ providers: ['groq'] })).toBe(false);

                jest.resetModules();
                axios = require('axios');
                process.env.GROQ_MODEL = 'vendor/one,vendor/two';
                byProvider({ groq: (b) => { if (b.model === 'vendor/one') throw apiErr('retired', 404); return chatOk('ok'); } });
                mod = load();
                await mod.chat([{ role: 'user', content: 'hi' }], { providers: ['groq'] });
                expect(mod.isAvailable({ providers: ['groq'] })).toBe(true);      // vendor/two is fine
            });

            test('OpenRouter counts as available while it is not resting, since it always has a fallback model', () => {
                expect(load().isAvailable({ providers: ['openrouter'] })).toBe(true);
            });

            test('OpenRouter stops counting once its daily cap has rested it as a whole', async () => {
                process.env.LLM_PROVIDERS = 'openrouter,groq';
                byProvider({ openrouter: fail('Rate limit exceeded: free-models-per-day', 429), groq: ok('g') });
                const { chat, isAvailable } = load();
                expect(isAvailable({ providers: ['openrouter'] })).toBe(true);    // nothing has gone wrong yet
                await chat([{ role: 'user', content: 'hi' }]);                   // the daily cap rests OpenRouter
                expect(isAvailable({ providers: ['openrouter'] })).toBe(false);
                expect(isAvailable({ providers: ['groq'] })).toBe(true);          // the others are unaffected
                expect(isAvailable()).toBe(true);
            });
        });
    });

    describe('housekeeping', () => {
        test('the daily OpenRouter refresh is skipped when OpenRouter is not in use', async () => {
            process.env.LLM_PROVIDERS = 'groq';
            load();
            const job = cron.schedule.mock.calls[0][1];
            await job();
            expect(modelManager.refreshModels).not.toHaveBeenCalled();
        });

        test('the daily OpenRouter refresh still runs by default', async () => {
            load();
            await cron.schedule.mock.calls[0][1]();
            expect(modelManager.refreshModels).toHaveBeenCalledTimes(1);
        });

        test('health is remembered per served id across a restart', async () => {
            const fs = require('fs');
            const os = require('os');
            const dir = fs.mkdtempSync(require('path').join(os.tmpdir(), 'chester-multi-'));
            const file = require('path').join(dir, 'h.json');
            process.env.LLM_HEALTH_FILE = file;
            process.env.LLM_PROVIDERS = 'groq,cerebras';
            try {
                byProvider({ groq: fail('retired', 404), cerebras: ok() });
                await ask(load().chat);
                expect(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')))).toEqual([GROQ_ID]);

                jest.resetModules();
                axios = require('axios');
                modelManager = require('../modelManager');
                const post = byProvider({ groq: ok(), cerebras: ok() });
                await ask(load().chat);
                expect(hostsTried(post)).toEqual(['cerebras']);   // groq still resting after "restart"
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });
    });
});

// ---------------------------------------------------------------------------
// What a failure does, and does not, say about a model or a provider
// ---------------------------------------------------------------------------

describe('failures: what is remembered, and for how long', () => {
    const MIN = 60_000;
    const [A, B] = FREE_MODELS;
    const hello = [{ role: 'user', content: 'hi' }];
    const tried = (post) => post.mock.calls.map((c) => c[1].model);
    let now;

    beforeEach(() => {
        now = 1_000_000_000_000;
        jest.spyOn(console, 'warn').mockImplementation(() => { });
        jest.spyOn(console, 'log').mockImplementation(() => { });
    });
    const freezeClock = () => jest.spyOn(Date, 'now').mockImplementation(() => now);

    /** A post() on which model A fails with `error` and every other model answers. */
    const failingA = (error) => jest.fn(async (_url, body) => {
        if (body.model === A) throw error();
        return chatOk('ok');
    });

    /** The models one more call tries, once `ms` has passed, when everything answers. */
    async function firstTriedAfter(chat, post, ms) {
        now += ms;
        post.mockClear();
        post.mockImplementation(async () => chatOk('ok'));
        await chat(hello);
        return tried(post)[0];
    }

    test.each([400, 413, 422])('a request refused with %i rests the model for a minute, not half an hour', async (status) => {
        freezeClock();
        const post = failingA(() => apiErr('too long for me', status));
        mockClient(post);
        const { chat } = load();
        await chat(hello);
        expect(await firstTriedAfter(chat, post, MIN + 1000)).toBe(A);
    });

    test('a 404 still rests the model for half an hour', async () => {
        freezeClock();
        const post = failingA(() => apiErr('no such model', 404));
        mockClient(post);
        const { chat } = load();
        await chat(hello);
        expect(await firstTriedAfter(chat, post, 29 * MIN)).toBe(B);
    });

    const noAnswer = (code) => () => Object.assign(new Error(`getaddrinfo ${code}`), { code, request: {} });

    test.each(['ENOTFOUND', 'ECONNRESET'])('a host that could not be reached (%s) rests the model for a minute', async (code) => {
        freezeClock();
        const post = failingA(noAnswer(code));
        mockClient(post);
        const { chat } = load();
        await chat(hello);
        expect(await firstTriedAfter(chat, post, MIN + 1000)).toBe(A);
    });

    test("axios's own socket timeout is a timeout, not an unreachable host: half an hour", async () => {
        freezeClock();
        const post = failingA(noAnswer('ECONNABORTED'));
        mockClient(post);
        const { chat } = load();
        await chat(hello);
        expect(await firstTriedAfter(chat, post, 29 * MIN)).toBe(B);
    });

    test('calls that fail together count as one failure, not several in a row', async () => {
        freezeClock();
        const waiting = [];
        const post = jest.fn((_url, body) => (body.model === A
            ? new Promise((_, reject) => waiting.push(reject))
            : Promise.resolve(chatOk('ok'))));
        mockClient(post);
        const { chat } = load();

        const calls = Array.from({ length: 6 }, () => chat(hello));
        while (waiting.length < 6) await new Promise((r) => setImmediate(r));
        now += 30_000;
        waiting.forEach((reject) => reject(Object.assign(new Error('no reply'), { code: 'LLM_TIMEOUT' })));
        await Promise.all(calls);

        expect(await firstTriedAfter(chat, post, 31 * MIN)).toBe(A);   // one failure: 30 min
    });

    test('a rejected key writes nothing down about the model, so a restart with the key put right starts clean', async () => {
        const fs = require('fs');
        const path = require('path');
        const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'chester-key-'));
        const file = path.join(dir, 'h.json');
        process.env.LLM_HEALTH_FILE = file;
        process.env.LLM_PROVIDERS = 'groq,openrouter';
        process.env.GROQ_API_KEY = 'wrong';
        try {
            mockClient(jest.fn().mockRejectedValueOnce(apiErr('bad key', 401)).mockResolvedValue(chatOk('ok')));
            await load().chat(hello);
            expect(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '').not.toContain('groq:');

            jest.resetModules();
            axios = require('axios');
            modelManager = require('../modelManager');
            modelManager.getFreeModels.mockResolvedValue([...FREE_MODELS]);
            mockClient(jest.fn().mockResolvedValue(chatOk('ok')));
            expect((await load().chat(hello)).provider).toBe('groq');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('a provider that answers, even as the last resort, is no longer resting', async () => {
        process.env.LLM_PROVIDERS = 'groq,cerebras';
        process.env.GROQ_API_KEY = 'g';
        process.env.CEREBRAS_API_KEY = 'c';
        const post = jest.fn().mockRejectedValueOnce(apiErr('bad key', 401)).mockResolvedValue(chatOk('ok'));
        mockClient(post);
        const { chat, isAvailable } = load();
        await chat(hello);                                          // groq 401 -> rests
        expect(isAvailable({ providers: ['groq'] })).toBe(false);
        post.mockRejectedValueOnce(apiErr('down', 503));            // cerebras fails, groq is the last resort
        expect((await chat(hello)).provider).toBe('groq');
        expect(isAvailable({ providers: ['groq'] })).toBe(true);
    });

    test.each([401, 402])('a %i in the resting tail is not repeated for every other model of that provider', async (status) => {
        process.env.LLM_PROVIDERS = 'groq';
        process.env.GROQ_API_KEY = 'g';
        process.env.GROQ_MODEL = 'vendor/one,vendor/two,vendor/three';
        const post = jest.fn().mockRejectedValue(apiErr('no', status));
        mockClient(post);
        const { chat } = load();
        await expect(chat(hello)).rejects.toThrow('All models exhausted');
        post.mockClear();
        await expect(chat(hello)).rejects.toThrow('All models exhausted');   // all three are resting now
        expect(tried(post)).toEqual(['vendor/one']);
    });

    test("the daily cap in the resting tail stops the free models but not a fallback that is paid for", async () => {
        process.env.LLM_PROVIDERS = 'openrouter';
        modelManager.getFreeModels.mockResolvedValue(['a/x:free', 'b/y:free']);
        const post = jest.fn(async (_url, body) => {
            if (body.model.endsWith(':free')) throw apiErr('Rate limit exceeded: free-models-per-day', 429);
            return chatOk('paid reply');
        });
        mockClient(post);
        const { chat } = load();                              // the fallback is vendor/hard-fallback, not a free slug
        expect((await chat(hello)).text).toBe('paid reply');
        expect(tried(post)).toEqual(['a/x:free', FALLBACK_MODEL]);   // b/y:free is not asked
    });

    test('the daily cap in the resting tail stops the free router too', async () => {
        process.env.LLM_PROVIDERS = 'openrouter';
        delete process.env.OPENROUTER_FALLBACK_MODEL;
        const post = jest.fn().mockRejectedValue(apiErr('free-models-per-day', 429));
        mockClient(post);
        const { chat } = load();
        await expect(chat(hello)).rejects.toThrow('All models exhausted');
        expect(post).toHaveBeenCalledTimes(1);                // neither the other free model nor the router
        post.mockClear();
        await expect(chat(hello)).rejects.toThrow('All models exhausted');
        expect(post).toHaveBeenCalledTimes(1);
    });

    // A post() that never answers but honours the AbortSignal, as axios does.
    const hang = (_url, _body, config) => new Promise((_, reject) => {
        config.signal.addEventListener('abort', () => reject(new Error('canceled')));
    });

    test('a timeout on an attempt the overall budget cut short is not held against the model', async () => {
        jest.useFakeTimers();
        process.env.LLM_TOTAL_TIMEOUT_MS = '4000';                  // the usual limit for one attempt is 30 s
        const post = jest.fn(hang);
        mockClient(post);
        const { chat } = load();
        const failed = chat(hello).catch((e) => e);
        await jest.advanceTimersByTimeAsync(5000);
        expect((await failed).message).toMatch(/no reply within 4s/);

        post.mockClear();
        post.mockImplementation(async () => chatOk('ok'));
        await chat(hello);
        expect(tried(post)).toEqual([A]);
    });

    test('an attempt that had nearly the whole limit still counts', async () => {
        jest.useFakeTimers();
        process.env.LLM_TIMEOUT_MS = '4000';
        process.env.LLM_TOTAL_TIMEOUT_MS = '7700';                  // the second attempt gets 3.7 s of its 4 s
        const post = jest.fn(hang);
        mockClient(post);
        const { chat } = load();
        const failed = chat(hello).catch((e) => e);
        await jest.advanceTimersByTimeAsync(9000);
        await failed;

        post.mockClear();
        post.mockImplementation(async () => chatOk('ok'));
        await chat(hello);
        expect(tried(post)).toEqual([FALLBACK_MODEL]);              // A and B are both resting
    });

    test('a health file that cannot be replaced leaves no temporary file behind', async () => {
        const fs = require('fs');
        const path = require('path');
        const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'chester-tmp-'));
        process.env.LLM_HEALTH_FILE = path.join(dir, 'h.json');
        jest.spyOn(console, 'error').mockImplementation(() => { });
        try {
            jest.spyOn(require('fs'), 'renameSync').mockImplementation(() => { throw new Error('EBUSY'); });
            mockClient(failingA(() => apiErr('down', 503)));
            await load().chat(hello);
            expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Could not save model health'), 'EBUSY');
            expect(fs.readdirSync(dir)).toEqual([]);
        } finally {
            jest.restoreAllMocks();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('what a host says is logged and thrown as one short line without the key', async () => {
        process.env.LLM_PROVIDERS = 'groq';
        process.env.GROQ_API_KEY = 'gsk-very-secret';
        const said = `no such key gsk-very-secret\r\n[LLM] "forged" replied\u001b[2J ${'x'.repeat(2000)}`;
        mockClient(jest.fn().mockRejectedValue(apiErr(said, 500)));
        const err = await load().chat(hello).catch((e) => e);
        const logged = console.warn.mock.calls.map((c) => c.join(' ')).find((m) => m.includes('failed:'));
        for (const text of [err.message, logged]) {
            expect(text).not.toContain('gsk-very-secret');
            expect(text).toContain('no such key [key]');
            expect(text).not.toContain('\u001b');
            expect(text.length).toBeLessThan(320);
        }
        expect(err.message.split('\n')).toHaveLength(2);           // the heading and the one candidate
    });
});

describe('the request that is sent', () => {
    const hello = [{ role: 'user', content: 'hi' }];

    test("the client's socket timeout is the limit of this attempt, not the environment's", async () => {
        process.env.LLM_TIMEOUT_MS = '20000';
        mockClient(jest.fn().mockResolvedValue(chatOk('ok')));
        await load().chat(hello, { timeoutMs: 45_000 });
        expect(axios.create.mock.calls[0][0].timeout).toBe(45_000);
    });

    test('a reply body has a size limit', async () => {
        mockClient(jest.fn().mockResolvedValue(chatOk('ok')));
        await load().chat(hello);
        expect(axios.create.mock.calls[0][0].maxContentLength).toBe(2 * 1024 * 1024);
    });

    test("OpenRouter is told the address of this repository", async () => {
        mockClient(jest.fn().mockResolvedValue(chatOk('ok')));
        await load().chat(hello);
        expect(axios.create.mock.calls[0][0].headers['HTTP-Referer']).toBe('https://github.com/azureknight63/Chester');
    });

    test.each(['', 'not a number', '7'])('LLM_MAX_TOKENS and LLM_TEMPERATURE (%p) are not read', async (value) => {
        process.env.LLM_MAX_TOKENS = value;
        process.env.LLM_TEMPERATURE = value;
        const post = jest.fn().mockResolvedValue(chatOk('ok'));
        mockClient(post);
        await load().chat(hello);
        expect(post.mock.calls[0][1]).toMatchObject({ max_tokens: 1024, temperature: 0.8 });
    });

    test('a model that refused the reasoning parameters is not sent them again', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => { });
        const post = jest.fn(async (_url, body) => {
            if (body.reasoning) throw apiErr('Reasoning is mandatory for this endpoint', 400);
            return chatOk('ok');
        });
        mockClient(post);
        const { chat } = load();
        await chat(hello);
        post.mockClear();
        await chat(hello);
        expect(post).toHaveBeenCalledTimes(1);
        expect(post.mock.calls[0][1]).not.toHaveProperty('reasoning');
    });
});
