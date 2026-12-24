'use strict';

/**
 * modelManager.test.js
 *
 * jest.resetModules() in beforeEach gives each test a clean module instance
 * (resetting the in-memory cache and the in-flight refresh lock). Because
 * resetModules invalidates top-level require() references, all mocks are
 * required inside beforeEach / each test, after the reset has run.
 */

jest.mock('axios');
jest.mock('fs');

let axios;
let fs;
let engagement;

function makeModel(overrides = {}) {
    return {
        id: 'vendor/model-a',
        created: 1_700_000_000,
        context_length: 8192,
        pricing: { prompt: '0', completion: '0', request: '0', image: '0' },
        architecture: { output_modalities: ['text'] },
        ...overrides,
    };
}

const MODEL_A = makeModel({ id: 'vendor/model-a', created: 1_700_000_002, context_length: 4_096 });
const MODEL_B = makeModel({ id: 'vendor/model-b', created: 1_700_000_001, context_length: 8_192 });
const MODEL_C = makeModel({ id: 'vendor/model-c', created: 1_700_000_000, context_length: 16_384 });
const PAID_MODEL = makeModel({ id: 'vendor/paid', pricing: { prompt: '0.001', completion: '0.002' } });
const IMG_MODEL = makeModel({ id: 'vendor/image', architecture: { output_modalities: ['image'] } });
const MIX_MODEL = makeModel({ id: 'vendor/mixed', architecture: { output_modalities: ['text', 'image'] } });

const envelope = (models) => ({ data: { data: models } });

beforeEach(() => {
    jest.resetModules();
    axios = require('axios');
    fs = require('fs');
    engagement = require('../engagement');
    process.env.OPENROUTER_API_KEY = 'test-key';
    fs.readFileSync.mockImplementation(() => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    // The disk takes every byte it is given, so that the atomic writer runs to the end.
    fs.openSync.mockReturnValue(7);
    fs.writeSync.mockImplementation((_fd, bytes, done) => bytes.length - done);
    fs.fsyncSync.mockImplementation(() => { });
    fs.closeSync.mockImplementation(() => { });
    fs.rmSync.mockImplementation(() => { });
    fs.renameSync.mockImplementation(() => { });
});

/** What was written to the cache's temporary file. */
const writtenText = () => Buffer.concat(fs.writeSync.mock.calls.map((c) => c[1])).toString('utf8');

function load() { return require('../modelManager'); }

function mockFetches(roleplayModels, allModels) {
    axios.get
        .mockResolvedValueOnce(envelope(roleplayModels))
        .mockResolvedValueOnce(envelope(allModels));
}

describe('filtering — free models only', () => {
    test('paid model is excluded; throws when result list is empty', async () => {
        mockFetches([], [PAID_MODEL]);
        const { refreshModels } = load();
        await expect(refreshModels()).rejects.toThrow('No suitable free text-only models found.');
    });

    test('free model is included', async () => {
        mockFetches([], [MODEL_A]);
        const { refreshModels } = load();
        expect(await refreshModels()).toContain('vendor/model-a');
    });
});

describe('filtering — text-only output', () => {
    test('image-output model is excluded', async () => {
        mockFetches([], [IMG_MODEL]);
        await expect(load().refreshModels()).rejects.toThrow('No suitable free text-only models found.');
    });

    test('mixed text+image model is excluded', async () => {
        mockFetches([], [MIX_MODEL]);
        await expect(load().refreshModels()).rejects.toThrow('No suitable free text-only models found.');
    });

    test('text-only model is included', async () => {
        mockFetches([], [MODEL_A]);
        expect(await load().refreshModels()).toContain('vendor/model-a');
    });
});

describe('filtering — chat-capable models only', () => {
    // Real shape from OpenRouter: "constrained decoding" tool-call models list
    // only tools/tool_choice and answer a plain chat request with HTTP 400.
    const TOOL_ONLY = makeModel({
        id: 'scaledown/toolcall-fast:free', created: 9_999_999_999,
        supported_parameters: ['tool_choice', 'tools'],
    });
    const CHATTY = makeModel({
        id: 'vendor/chatty', created: 1_000,
        supported_parameters: ['max_tokens', 'temperature', 'reasoning'],
    });

    test('tool-only model is excluded even though it is the newest', async () => {
        mockFetches([], [TOOL_ONLY, CHATTY]);
        expect(await load().refreshModels()).toEqual(['vendor/chatty']);
    });

    test('throws when the only free models are tool-only', async () => {
        mockFetches([], [TOOL_ONLY]);
        await expect(load().refreshModels()).rejects.toThrow('No suitable free text-only models found.');
    });

    test('a model that lists max_completion_tokens instead of max_tokens is kept', async () => {
        const m = makeModel({ id: 'vendor/completion-only', supported_parameters: ['max_completion_tokens'] });
        mockFetches([], [m]);
        expect(await load().refreshModels()).toEqual(['vendor/completion-only']);
    });

    test('a model with no supported_parameters field is kept', async () => {
        mockFetches([], [MODEL_A]);
        expect(await load().refreshModels()).toEqual(['vendor/model-a']);
    });
});

describe('rankModels — sort order', () => {
    test('roleplay-tagged model sorts before a newer untagged model', async () => {
        const rp = makeModel({ id: 'vendor/rp', created: 1_000 });
        const plain = makeModel({ id: 'vendor/plain', created: 2_000 });
        axios.get
            .mockResolvedValueOnce(envelope([rp]))
            .mockResolvedValueOnce(envelope([rp, plain]));
        const result = await load().refreshModels();
        expect(result[0]).toBe('vendor/rp');
        expect(result[1]).toBe('vendor/plain');
    });

    test('among untagged models, newer created timestamp sorts first', async () => {
        mockFetches([], [MODEL_C, MODEL_A, MODEL_B]);
        expect(await load().refreshModels()).toEqual([
            'vendor/model-a', 'vendor/model-b', 'vendor/model-c',
        ]);
    });

    test('equal created: smaller context_length (faster) sorts first', async () => {
        const fast = makeModel({ id: 'vendor/fast', created: 1_000, context_length: 4_096 });
        const slow = makeModel({ id: 'vendor/slow', created: 1_000, context_length: 32_768 });
        mockFetches([], [slow, fast]);
        const result = await load().refreshModels();
        expect(result[0]).toBe('vendor/fast');
        expect(result[1]).toBe('vendor/slow');
    });

    test('equal created and context_length: model ID alphabetical tiebreaker', async () => {
        const alpha = makeModel({ id: 'vendor/alpha', created: 1_000, context_length: 8192 });
        const zulu = makeModel({ id: 'vendor/zulu', created: 1_000, context_length: 8192 });
        mockFetches([], [zulu, alpha]);
        expect((await load().refreshModels())[0]).toBe('vendor/alpha');
    });

    test('result is capped at 8 models', async () => {
        const models = Array.from({ length: 12 }, (_, i) =>
            makeModel({ id: `vendor/model-${i}`, created: i }),
        );
        mockFetches([], models);
        expect(await load().refreshModels()).toHaveLength(8);
    });
});

describe('deduplication', () => {
    test('model appearing in both lists is included exactly once', async () => {
        axios.get
            .mockResolvedValueOnce(envelope([MODEL_A]))
            .mockResolvedValueOnce(envelope([MODEL_A, MODEL_B]));
        const result = await load().refreshModels();
        expect(result.filter(id => id === 'vendor/model-a')).toHaveLength(1);
    });
});

describe('writeCache — atomic write', () => {
    test('writes a .tmp file, flushes it to disk, then renames it over the cache', async () => {
        mockFetches([], [MODEL_A]);
        await load().refreshModels();
        expect(fs.openSync.mock.calls[0][0]).toMatch(/model_cache\.json\.tmp$/);
        const [from, to] = fs.renameSync.mock.calls[0];
        expect(from).toMatch(/\.tmp$/);
        expect(to).toMatch(/model_cache\.json$/);
        expect(fs.fsyncSync.mock.invocationCallOrder[0]).toBeLessThan(fs.renameSync.mock.invocationCallOrder[0]);
    });

    test('a rename that fails leaves no temporary file behind', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => { });
        fs.renameSync.mockImplementation(() => { throw new Error('EBUSY'); });
        mockFetches([], [MODEL_A]);
        await load().refreshModels();
        const removals = fs.rmSync.mock.calls.map((c, i) => [c[0], fs.rmSync.mock.invocationCallOrder[i]]);
        const after = removals.filter(([, order]) => order > fs.renameSync.mock.invocationCallOrder[0]);
        expect(after.map(([file]) => file)).toEqual([expect.stringMatching(/model_cache\.json\.tmp$/)]);
    });

    test('writeCache failure is non-fatal — refreshModels still returns results', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => { });
        fs.openSync.mockImplementation(() => { throw new Error('disk full'); });
        mockFetches([], [MODEL_A]);
        expect(await load().refreshModels()).toContain('vendor/model-a');
    });

    test('goes through the writer the other files the bot keeps use', async () => {
        const write = jest.spyOn(engagement, 'writeFileAtomically');
        mockFetches([], [MODEL_A]);
        await load().refreshModels();
        expect(write).toHaveBeenCalledWith(expect.stringMatching(/model_cache\.json$/), expect.any(String));
    });
});

describe('cache — versioning', () => {
    test('a cache written by older ranking rules (no version) is ignored and refetched', async () => {
        fs.readFileSync.mockReturnValue(JSON.stringify({
            fetchedAt: Date.now() - 1_000, models: ['scaledown/toolcall-fast:free'],
        }));
        mockFetches([], [MODEL_A]);
        expect(await load().getFreeModels()).toEqual(['vendor/model-a']);
        expect(axios.get).toHaveBeenCalledTimes(2);
    });

    test('refreshed lists are written to disk with the current version', async () => {
        mockFetches([], [MODEL_A]);
        await load().refreshModels();
        const written = JSON.parse(writtenText());
        expect(written.version).toBe(2);
        expect(written.models).toEqual(['vendor/model-a']);
    });
});

describe('cache — isCacheValid', () => {
    function makeCache(overrides = {}) {
        return JSON.stringify({
            version: 2,
            fetchedAt: Date.now() - 1_000,
            models: ['vendor/model-a'],
            ...overrides,
        });
    }

    test('valid fresh cache is returned without any network calls', async () => {
        fs.readFileSync.mockReturnValue(makeCache());
        const { getFreeModels } = load();
        expect(await getFreeModels()).toEqual(['vendor/model-a']);
        expect(axios.get).not.toHaveBeenCalled();
    });

    test('expired cache triggers a network refresh', async () => {
        fs.readFileSync.mockReturnValue(makeCache({ fetchedAt: Date.now() - 25 * 60 * 60 * 1000 }));
        mockFetches([], [MODEL_A]);
        await load().getFreeModels();
        expect(axios.get).toHaveBeenCalled();
    });

    test('cache containing a non-string entry is rejected and triggers refresh', async () => {
        fs.readFileSync.mockReturnValue(makeCache({ models: [null] }));
        mockFetches([], [MODEL_A]);
        await load().getFreeModels();
        expect(axios.get).toHaveBeenCalled();
    });

    test('cache with an empty models array is rejected and triggers refresh', async () => {
        fs.readFileSync.mockReturnValue(makeCache({ models: [] }));
        mockFetches([], [MODEL_A]);
        await load().getFreeModels();
        expect(axios.get).toHaveBeenCalled();
    });

    test('corrupt JSON in cache triggers a refresh', async () => {
        fs.readFileSync.mockReturnValue('{ not valid json }');
        mockFetches([], [MODEL_A]);
        await load().getFreeModels();
        expect(axios.get).toHaveBeenCalled();
    });
});

describe('in-memory cache', () => {
    test('second getFreeModels call skips disk and network', async () => {
        mockFetches([], [MODEL_A]);
        const { getFreeModels } = load();
        await getFreeModels();
        await getFreeModels();
        expect(axios.get).toHaveBeenCalledTimes(2);
    });

    test('clearMemoryCache forces disk re-check on next call', async () => {
        fs.readFileSync
            .mockReturnValueOnce(JSON.stringify({ version: 2, fetchedAt: Date.now() - 100, models: ['vendor/first'] }))
            .mockReturnValueOnce(JSON.stringify({ version: 2, fetchedAt: Date.now() - 100, models: ['vendor/second'] }));
        const { getFreeModels, clearMemoryCache } = load();
        const first = await getFreeModels();
        clearMemoryCache();
        const second = await getFreeModels();
        expect(first).toEqual(['vendor/first']);
        expect(second).toEqual(['vendor/second']);
    });
});

describe('refresh lock', () => {
    test('concurrent refreshModels calls share one in-flight fetch', async () => {
        mockFetches([], [MODEL_A]);
        const { refreshModels } = load();
        const [r1, r2, r3] = await Promise.all([
            refreshModels(),
            refreshModels(),
            refreshModels(),
        ]);
        expect(r1).toEqual(r2);
        expect(r2).toEqual(r3);
        expect(axios.get).toHaveBeenCalledTimes(2);
    });
});

describe('security — missing API key', () => {
    test('throws with a clear message before making any network call', async () => {
        delete process.env.OPENROUTER_API_KEY;
        const { refreshModels } = load();
        await expect(refreshModels()).rejects.toThrow('OPENROUTER_API_KEY is not set');
        expect(axios.get).not.toHaveBeenCalled();
    });
});

describe('roleplay fetch failure — graceful degradation', () => {
    test('proceeds with all-models list when the roleplay fetch fails', async () => {
        axios.get
            .mockRejectedValueOnce(new Error('timeout'))
            .mockResolvedValueOnce(envelope([MODEL_A]));
        expect(await load().refreshModels()).toContain('vendor/model-a');
    });

    test('propagates error when the all-models fetch also fails', async () => {
        axios.get
            .mockRejectedValueOnce(new Error('timeout'))
            .mockRejectedValueOnce(new Error('503 unavailable'));
        await expect(load().refreshModels()).rejects.toThrow('503 unavailable');
    });
});

describe('a fetch that fails while there is an old list', () => {
    const HOUR = 60 * 60 * 1000;
    let now;

    const oldCache = (overrides = {}) => JSON.stringify({
        version: 2, fetchedAt: now - 25 * HOUR, models: ['vendor/old-a', 'vendor/old-b'], ...overrides,
    });
    const offline = () => axios.get.mockRejectedValue(new Error('503 unavailable'));

    beforeEach(() => {
        now = 1_000_000_000_000;
        jest.spyOn(Date, 'now').mockImplementation(() => now);
        jest.spyOn(console, 'warn').mockImplementation(() => { });
        jest.spyOn(console, 'log').mockImplementation(() => { });
    });

    test('the old list is used', async () => {
        fs.readFileSync.mockReturnValue(oldCache());
        offline();
        expect(await load().getFreeModels()).toEqual(['vendor/old-a', 'vendor/old-b']);
    });

    test('nothing is fetched again for an hour, and then it is', async () => {
        fs.readFileSync.mockReturnValue(oldCache());
        offline();
        const { getFreeModels } = load();
        await getFreeModels();
        const fetches = axios.get.mock.calls.length;
        now += HOUR - 1000;
        await getFreeModels();
        expect(axios.get).toHaveBeenCalledTimes(fetches);

        now += 2000;
        axios.get.mockResolvedValue(envelope([MODEL_A]));
        expect(await getFreeModels()).toEqual(['vendor/model-a']);
    });

    test('a later refresh that works replaces the old list at once', async () => {
        fs.readFileSync.mockReturnValue(oldCache());
        offline();
        const { getFreeModels, refreshModels } = load();
        await getFreeModels();
        axios.get.mockResolvedValue(envelope([MODEL_A]));
        await refreshModels();                                  // the daily job
        now += 3 * HOUR;
        axios.get.mockClear();
        expect(await getFreeModels()).toEqual(['vendor/model-a']);
        expect(axios.get).not.toHaveBeenCalled();
    });

    test('a list written by older ranking rules is not fallen back on', async () => {
        fs.readFileSync.mockReturnValue(oldCache({ version: 1 }));
        offline();
        await expect(load().getFreeModels()).rejects.toThrow('503 unavailable');
    });
});

describe('the request to OpenRouter', () => {
    test('carries the attribution of this repository and the trimmed key', async () => {
        process.env.OPENROUTER_API_KEY = '  test-key \n';
        mockFetches([], [MODEL_A]);
        await load().refreshModels();
        const [url, config] = axios.get.mock.calls[0];
        expect(url).toBe('https://openrouter.ai/api/v1/models');
        expect(config.headers).toEqual({
            Authorization: 'Bearer test-key',
            'HTTP-Referer': 'https://github.com/azureknight63/Chester',
            'X-Title': 'Chester',
        });
    });
});
