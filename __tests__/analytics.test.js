'use strict';

/**
 * __tests__/analytics.test.js
 *
 * Unit tests for analytics.js.
 * All file I/O is mocked — no disk access occurs.
 */

const fsp = require('node:fs').promises;
const crypto = require('node:crypto');

// Mock fs.promises before requiring the module under test. Writing goes through the shared atomic writer, spied on below.
jest.mock('node:fs', () => {
    const actual = jest.requireActual('node:fs');
    return { ...actual, promises: { readFile: jest.fn() } };
});

const engagement = require('../engagement');
const analytics = require('../analytics');

const written = jest.spyOn(engagement, 'writeFileAtomically');
const lastWritten = () => JSON.parse(written.mock.calls.at(-1)[1]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const KEY = 'a1'.repeat(32);   // the secret a data file holds

function hashGuildId(id, key = KEY) {
    return crypto.createHmac('sha256', key).update(String(id)).digest('hex').slice(0, 12);
}

beforeEach(async () => {
    // Reset internal state AND clear mock call history between tests.
    analytics._resetForTesting();
    fsp.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    written.mockImplementation(() => { });
    jest.useFakeTimers();
});

afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
});

// ---------------------------------------------------------------------------
// recordCommand
// ---------------------------------------------------------------------------

describe('recordCommand', () => {
    test('increments count for a new command', async () => {
        await analytics.recordCommand('ping');
        const stats = await analytics.getStats();
        expect(stats.commandCounts['ping']).toBe(1);
    });

    test('accumulates multiple calls for the same command', async () => {
        await analytics.recordCommand('ping');
        await analytics.recordCommand('ping');
        await analytics.recordCommand('ping');
        const stats = await analytics.getStats();
        expect(stats.commandCounts['ping']).toBe(3);
    });

    test('tracks different commands independently', async () => {
        await analytics.recordCommand('ping');
        await analytics.recordCommand('quote');
        await analytics.recordCommand('library');
        const stats = await analytics.getStats();
        expect(stats.commandCounts['ping']).toBe(1);
        expect(stats.commandCounts['quote']).toBe(1);
        expect(stats.commandCounts['library']).toBe(1);
    });

    test('schedules a debounced disk write', async () => {
        await analytics.recordCommand('ping');
        await analytics.recordCommand('ping');
        expect(written).not.toHaveBeenCalled(); // not yet — debounced
        await jest.advanceTimersByTimeAsync(2_000);
        expect(written).toHaveBeenCalledTimes(1);
        expect(written.mock.calls[0][0]).toMatch(/analytics_data\.json$/);
        expect(lastWritten().commandCounts).toEqual({ ping: 2 });
    });

    test('traffic that never pauses for 2 s is still written', async () => {
        for (let i = 0; i < 3; i++) {
            await analytics.recordCommand('ping');
            await jest.advanceTimersByTimeAsync(1_500);
        }
        expect(written).toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
// recordChat
// ---------------------------------------------------------------------------

describe('recordChat', () => {
    test('increments total chat count', async () => {
        await analytics.recordChat('guild123');
        const stats = await analytics.getStats();
        expect(stats.chatTotal).toBe(1);
    });

    test('increments per-guild hash bucket', async () => {
        fsp.readFile.mockResolvedValue(JSON.stringify({ hashKey: KEY }));
        await analytics.recordChat('guild123');
        const stats = await analytics.getStats();
        const hash = hashGuildId('guild123');
        expect(stats.chatByGuild[hash]).toBe(1);
    });

    test('the hash cannot be worked out from the ID alone: it is keyed with a secret made and saved with the data', async () => {
        await analytics.recordChat('668868202721312798');
        const [hash] = Object.keys((await analytics.getStats()).chatByGuild);
        expect(hash).not.toBe(crypto.createHash('sha256').update('668868202721312798').digest('hex').slice(0, 12));
        await jest.advanceTimersByTimeAsync(2_000);
        const { hashKey } = lastWritten();
        expect(hashKey).toMatch(/^[0-9a-f]{64}$/);
        expect(hash).toBe(hashGuildId('668868202721312798', hashKey));
    });

    test('the secret is in no snapshot, and outlasts the weekly reset, so a server keeps its hash', async () => {
        fsp.readFile.mockResolvedValue(JSON.stringify({ hashKey: KEY }));
        await analytics.recordChat('guild123');
        const snapshot = await analytics.getSnapshotAndReset(1);
        expect(JSON.stringify(snapshot)).not.toContain(KEY);
        expect(JSON.stringify(await analytics.getStats())).not.toContain(KEY);
        expect(lastWritten().hashKey).toBe(KEY);
        await analytics.recordChat('guild123');
        expect((await analytics.getStats()).chatByGuild).toEqual({ [hashGuildId('guild123')]: 1 });
    });

    test('does NOT store the raw guild Snowflake', async () => {
        await analytics.recordChat('668868202721312798');
        const stats = await analytics.getStats();
        expect(Object.keys(stats.chatByGuild)).not.toContain('668868202721312798');
    });

    test('accumulates chats from different guilds', async () => {
        await analytics.recordChat('guild-A');
        await analytics.recordChat('guild-B');
        await analytics.recordChat('guild-A');
        const stats = await analytics.getStats();
        expect(stats.chatTotal).toBe(3);
        expect(Object.keys(stats.chatByGuild)).toHaveLength(2);
    });

    test('handles null guildId (DM) without throwing', async () => {
        await expect(analytics.recordChat(null)).resolves.not.toThrow();
        const stats = await analytics.getStats();
        expect(stats.chatByGuild['__dm__']).toBe(1);
    });
});

// ---------------------------------------------------------------------------
// recordLlmCall
// ---------------------------------------------------------------------------

describe('recordLlmCall', () => {
    test('increments llmSuccess on true', async () => {
        await analytics.recordLlmCall(true);
        const stats = await analytics.getStats();
        expect(stats.llmSuccess).toBe(1);
        expect(stats.llmFailure).toBe(0);
    });

    test('increments llmFailure on false', async () => {
        await analytics.recordLlmCall(false);
        const stats = await analytics.getStats();
        expect(stats.llmSuccess).toBe(0);
        expect(stats.llmFailure).toBe(1);
    });

    test('accumulates mixed results correctly', async () => {
        await analytics.recordLlmCall(true, 'model-a');
        await analytics.recordLlmCall(true, 'model-a');
        await analytics.recordLlmCall(false, 'model-b');
        const stats = await analytics.getStats();
        expect(stats.llmSuccess).toBe(2);
        expect(stats.llmFailure).toBe(1);
        expect(stats.modelCounts['model-a']).toBe(2);
        expect(stats.modelCounts['model-b']).toBe(1);
    });

    test('ignores null or non-string model names', async () => {
        await analytics.recordLlmCall(true, null);
        await analytics.recordLlmCall(true, 123);
        await analytics.recordLlmCall(true);
        const stats = await analytics.getStats();
        expect(stats.llmSuccess).toBe(3);
        expect(Object.keys(stats.modelCounts)).toHaveLength(0);
    });
});

// ---------------------------------------------------------------------------
// recordUptimeTick
// ---------------------------------------------------------------------------

describe('recordUptimeTick', () => {
    test('increments uptimeTicks by 1 per call', async () => {
        await analytics.recordUptimeTick();
        await analytics.recordUptimeTick();
        const stats = await analytics.getStats();
        expect(stats.uptimeTicks).toBe(2);
    });
});

// ---------------------------------------------------------------------------
// getSnapshotAndReset
// ---------------------------------------------------------------------------

describe('getSnapshotAndReset', () => {
    test('returns a snapshot with correct values', async () => {
        await analytics.recordCommand('ping');
        await analytics.recordChat('guildX');
        await analytics.recordLlmCall(true, 'model-1');
        await analytics.recordUptimeTick();

        const snapshot = await analytics.getSnapshotAndReset(5);

        expect(snapshot.commandCounts['ping']).toBe(1);
        expect(snapshot.chatTotal).toBe(1);
        expect(snapshot.llmSuccess).toBe(1);
        expect(snapshot.modelCounts['model-1']).toBe(1);
        expect(snapshot.uptimeTicks).toBe(1);
        expect(snapshot.currentServerCount).toBe(5);
    });

    test('resets all counters to zero after snapshot', async () => {
        await analytics.recordCommand('ping');
        await analytics.recordChat('guildX');
        await analytics.recordLlmCall(false);

        await analytics.getSnapshotAndReset(3);
        const stats = await analytics.getStats();

        expect(stats.commandCounts).toEqual({});
        expect(stats.chatByGuild).toEqual({});
        expect(stats.chatTotal).toBe(0);
        expect(stats.llmSuccess).toBe(0);
        expect(stats.llmFailure).toBe(0);
        expect(stats.uptimeTicks).toBe(0);
    });

    test('carries currentServerCount as previousServerCount into next window', async () => {
        await analytics.getSnapshotAndReset(7);
        const stats = await analytics.getStats();
        expect(stats.previousServerCount).toBe(7);
    });

    test('persists immediately (not debounced) after a reset', async () => {
        await analytics.getSnapshotAndReset(2);
        expect(written).toHaveBeenCalledTimes(1);
    });

    test('snapshot previousServerCount reflects prior week value', async () => {
        // First week ends with 4 servers.
        await analytics.getSnapshotAndReset(4);
        // Second week — check snapshot records 4 as previousServerCount.
        const snapshot2 = await analytics.getSnapshotAndReset(6);
        expect(snapshot2.previousServerCount).toBe(4);
    });

    test('handles null currentServerCount gracefully', async () => {
        const snapshot = await analytics.getSnapshotAndReset(null);
        expect(snapshot.currentServerCount).toBeNull();
    });
});

// ---------------------------------------------------------------------------
// Persistence — load from disk
// ---------------------------------------------------------------------------

describe('Persistence: loading from disk', () => {
    test('merges saved data into state on first access', async () => {
        // Simulate a persisted file from a previous run.
        const saved = {
            commandCounts: { daily: 3 },
            chatByGuild: { abc123def456: 5 },
            chatTotal: 5,
            llmSuccess: 10,
            llmFailure: 2,
            uptimeTicks: 500,
            windowStart: '2026-02-21T00:00:00.000Z',
            previousServerCount: 2,
        };
        fsp.readFile.mockResolvedValue(JSON.stringify(saved));

        const stats = await analytics.getStats();
        expect(stats.commandCounts['daily']).toBe(3);
        expect(stats.chatTotal).toBe(5);
        expect(stats.llmSuccess).toBe(10);
        expect(stats.previousServerCount).toBe(2);
    });

    test('falls back to fresh state if file is missing', async () => {
        fsp.readFile.mockRejectedValue(new Error('ENOENT'));
        const stats = await analytics.getStats();
        expect(stats.chatTotal).toBe(0);
        expect(stats.commandCounts).toEqual({});
    });

    test('falls back to fresh state if file content is corrupt JSON', async () => {
        fsp.readFile.mockResolvedValue('{ bad json }}}');
        const stats = await analytics.getStats();
        expect(stats.chatTotal).toBe(0);
    });
});

describe('Persistence: a file that cannot be used is said so', () => {
    let errors;
    beforeEach(() => { errors = jest.spyOn(console, 'error').mockImplementation(() => { }); });
    afterEach(() => errors.mockRestore());

    test('a file that is not there yet is a first run: nothing is logged', async () => {
        await analytics.getStats();
        expect(errors).not.toHaveBeenCalled();
    });

    test.each([
        ['it may not be read', () => fsp.readFile.mockRejectedValue(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })), /EACCES/],
        ['it is damaged', () => fsp.readFile.mockResolvedValue('{ bad json }}}'), /JSON/],
    ])('because %s', async (_, arrange, said) => {
        arrange();
        await analytics.getStats();
        expect(errors).toHaveBeenCalledTimes(1);
        expect(errors.mock.calls[0].join(' ')).toMatch(said);
    });
});
