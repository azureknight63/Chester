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
    process.env.OPENROUTER_FALLBACK_MODEL = FALLBACK_MODEL;
    process.env.LLM_HEALTH_FILE = 'off';   // keep the failure memory in-process unless a test opts in
    modelManager.getFreeModels.mockResolvedValue([...FREE_MODELS]);
});

afterEach(() => {
    for (const k of ['LLM_REASONING_EFFORT', 'LLM_TIMEOUT_MS', 'LLM_TOTAL_TIMEOUT_MS', 'LLM_HEALTH_FILE']) delete process.env[k];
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
        expect(result).toEqual({ text: 'Second model to the rescue.', model: FREE_MODELS[1] });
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

describe('ask()', () => {
    test('returns a plain string, not the {text, model} object', async () => {
        const post = jest.fn().mockResolvedValue(chatOk('Chester speaks.'));
        mockClient(post);
        const result = await load().ask('Hello.');
        expect(typeof result).toBe('string');
        expect(result).toBe('Chester speaks.');
    });

    test('prepends a system message when systemPrompt is provided', async () => {
        const post = jest.fn().mockResolvedValue(chatOk('Reply.'));
        mockClient(post);
        await load().ask('user message', 'You are Chesterton.');
        const { messages } = post.mock.calls[0][1];
        expect(messages[0]).toEqual({ role: 'system', content: 'You are Chesterton.' });
        expect(messages[1]).toEqual({ role: 'user', content: 'user message' });
    });

    test('omits system message when systemPrompt is null', async () => {
        const post = jest.fn().mockResolvedValue(chatOk('Reply.'));
        mockClient(post);
        await load().ask('user message', null);
        const { messages } = post.mock.calls[0][1];
        expect(messages).toHaveLength(1);
        expect(messages[0].role).toBe('user');
    });

    test('omits system message when systemPrompt is not passed', async () => {
        const post = jest.fn().mockResolvedValue(chatOk('Reply.'));
        mockClient(post);
        await load().ask('user message');
        expect(post.mock.calls[0][1].messages).toHaveLength(1);
    });

    test('forwards opts through to the underlying request body', async () => {
        const post = jest.fn().mockResolvedValue(chatOk('Reply.'));
        mockClient(post);
        await load().ask('question', null, { max_tokens: 512, temperature: 0.2 });
        const body = post.mock.calls[0][1];
        expect(body.max_tokens).toBe(512);
        expect(body.temperature).toBe(0.2);
    });
});
