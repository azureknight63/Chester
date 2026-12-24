'use strict';

/**
 * __tests__/analyticsReport.test.js
 *
 * Unit tests for analyticsReport.js.
 * axios is mocked — no network calls are made.
 */

jest.mock('axios');

const axios = require('axios');
const {
    sendReport,
    formatUptime,
    formatLlmUptime,
    formatServerGrowth,
    formatCommandCounts,
    formatChatByGuild,
    formatModelCounts,
} = require('../analyticsReport');

// ---------------------------------------------------------------------------
// Shared test snapshot
// ---------------------------------------------------------------------------

function makeSnapshot(overrides = {}) {
    return {
        commandCounts: { ping: 10, quote: 5, library: 2 },
        chatByGuild: { abc123def456: 8, fedcba987654: 3 },
        chatTotal: 11,
        llmSuccess: 95,
        llmFailure: 5,
        modelCounts: { 'model-a': 90, 'model-b': 10 },
        uptimeTicks: 9_500,
        windowStart: '2026-02-21T09:00:00.000Z',
        currentServerCount: 7,
        previousServerCount: 5,
        ...overrides,
    };
}

beforeEach(() => {
    delete process.env.ANALYTICS_WEBHOOK_URL;
    jest.clearAllMocks();
});

// ---------------------------------------------------------------------------
// formatUptime
// ---------------------------------------------------------------------------

describe('formatUptime', () => {
    test('returns 100% for full 10080 ticks', () => {
        expect(formatUptime(10_080)).toBe('100.00%');
    });

    test('caps at 100% even if ticks exceed expected', () => {
        expect(formatUptime(20_000)).toBe('100.00%');
    });

    test('returns ~94.25% for 9500 ticks', () => {
        const result = formatUptime(9_500);
        expect(result).toMatch(/^94\.\d+%$/);
    });

    test('returns 0% for zero ticks', () => {
        expect(formatUptime(0)).toBe('0.00%');
    });
});

// ---------------------------------------------------------------------------
// formatLlmUptime
// ---------------------------------------------------------------------------

describe('formatLlmUptime', () => {
    test('returns 95% for 95 success / 5 failure', () => {
        const result = formatLlmUptime(95, 5);
        expect(result).toContain('95.00%');
        expect(result).toContain('95/100');
    });

    test('returns N/A when no calls were made', () => {
        expect(formatLlmUptime(0, 0)).toBe('N/A (no calls)');
    });

    test('returns 100% for all successes', () => {
        expect(formatLlmUptime(50, 0)).toContain('100.00%');
    });

    test('returns 0% for all failures', () => {
        expect(formatLlmUptime(0, 10)).toContain('0.00%');
    });
});

// ---------------------------------------------------------------------------
// formatServerGrowth
// ---------------------------------------------------------------------------

describe('formatServerGrowth', () => {
    test('shows positive growth correctly', () => {
        const result = formatServerGrowth(7, 5);
        expect(result).toContain('7');
        expect(result).toContain('+2');
        expect(result).toContain('+40.0%');
    });

    test('shows zero growth correctly', () => {
        const result = formatServerGrowth(5, 5);
        expect(result).toContain('5');
        expect(result).toContain('+0');
        expect(result).toContain('+0.0%');
    });

    test('shows negative growth correctly', () => {
        const result = formatServerGrowth(3, 5);
        expect(result).toContain('3');
        expect(result).toContain('-2');
    });

    test('returns "Unknown" when current is null', () => {
        expect(formatServerGrowth(null, 5)).toBe('Unknown');
    });

    test('returns no-prior-data note when previous is null', () => {
        const result = formatServerGrowth(5, null);
        expect(result).toContain('5');
        expect(result).toContain('no prior week data');
    });

    test('handles zero-to-some growth with +∞, signed once', () => {
        expect(formatServerGrowth(3, 0)).toBe('3 (+3 vs last week, +∞% growth)');
    });
});

// ---------------------------------------------------------------------------
// formatCommandCounts
// ---------------------------------------------------------------------------

describe('formatCommandCounts', () => {
    test('returns sorted list with /name: count format', () => {
        const result = formatCommandCounts({ ping: 10, quote: 5, library: 2 });
        expect(result).toContain('/ping');
        expect(result).toContain('10');
        // Highest count should appear first.
        const pingIndex = result.indexOf('/ping');
        const libraryIndex = result.indexOf('/library');
        expect(pingIndex).toBeLessThan(libraryIndex);
    });

    test('returns fallback message when no commands were used', () => {
        expect(formatCommandCounts({})).toBe('No slash commands used this week.');
    });
});

// ---------------------------------------------------------------------------
// formatChatByGuild
// ---------------------------------------------------------------------------

describe('formatChatByGuild', () => {
    test('displays anonymous "Server N (hash): count" format', () => {
        const result = formatChatByGuild({ abc123def456: 8, fedcba987654: 3 });
        expect(result).toContain('Server 1');
        expect(result).toContain('Server 2');
        expect(result).toContain('abc123def456');
        expect(result).toContain('8');
    });

    test('does NOT contain raw numeric guild snowflakes', () => {
        // Hashes should look like hex strings, not 18-digit snowflakes.
        const result = formatChatByGuild({ abc123def456: 1 });
        expect(result).not.toMatch(/\d{17,}/); // no 17+ digit numbers
    });

    test('returns fallback message when no chat interactions occurred', () => {
        expect(formatChatByGuild({})).toBe('No chat interactions this week.');
    });

    test('sorts by count descending', () => {
        const result = formatChatByGuild({ lowHash: 1, highHash: 99 });
        const indexLow = result.indexOf('lowHash');
        const indexHigh = result.indexOf('highHash');
        expect(indexHigh).toBeLessThan(indexLow);
    });
});

// ---------------------------------------------------------------------------
// formatModelCounts
// ---------------------------------------------------------------------------

describe('formatModelCounts', () => {
    test('formats counts with relative percentages correctly', () => {
        const result = formatModelCounts({ 'model-a': 60, 'model-b': 40 });
        expect(result).toContain('`model-a`: 60.0% (60)');
        expect(result).toContain('`model-b`: 40.0% (40)');
    });

    test('returns fallback message when no models were used', () => {
        expect(formatModelCounts({})).toBe('No models used this week.');
    });

    test('sorts by usage count descending', () => {
        const result = formatModelCounts({ 'low-model': 10, 'high-model': 90 });
        const indexLow = result.indexOf('low-model');
        const indexHigh = result.indexOf('high-model');
        expect(indexHigh).toBeLessThan(indexLow);
    });
});

// ---------------------------------------------------------------------------
// sendReport
// ---------------------------------------------------------------------------

describe('sendReport', () => {
    test('returns false and warns when webhook URL is not set', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => { });
        const result = await sendReport(makeSnapshot());
        expect(result).toBe(false);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('ANALYTICS_WEBHOOK_URL'));
        expect(axios.post).not.toHaveBeenCalled();
        warnSpy.mockRestore();
    });

    test('POSTs to the webhook URL when configured', async () => {
        process.env.ANALYTICS_WEBHOOK_URL = 'https://discord.com/api/webhooks/test/token';
        axios.post.mockResolvedValue({ status: 204 });

        const result = await sendReport(makeSnapshot());

        expect(result).toBe(true);
        expect(axios.post).toHaveBeenCalledTimes(1);
        expect(axios.post.mock.calls[0][0]).toBe('https://discord.com/api/webhooks/test/token');
    });

    test('payload contains an embeds array with one embed', async () => {
        process.env.ANALYTICS_WEBHOOK_URL = 'https://discord.com/api/webhooks/test/token';
        axios.post.mockResolvedValue({ status: 204 });

        await sendReport(makeSnapshot());

        const payload = axios.post.mock.calls[0][1];
        expect(payload).toHaveProperty('embeds');
        expect(Array.isArray(payload.embeds)).toBe(true);
        expect(payload.embeds).toHaveLength(1);
    });

    test('embed contains all required fields', async () => {
        process.env.ANALYTICS_WEBHOOK_URL = 'https://discord.com/api/webhooks/test/token';
        axios.post.mockResolvedValue({ status: 204 });

        await sendReport(makeSnapshot());

        const embed = axios.post.mock.calls[0][1].embeds[0];
        const fieldNames = embed.fields.map(f => f.name);

        expect(fieldNames.some(n => n.includes('Server'))).toBe(true);
        expect(fieldNames.some(n => n.includes('Slash Command'))).toBe(true);
        expect(fieldNames.some(n => n.includes('Chat'))).toBe(true);
        expect(fieldNames.some(n => n.includes('Uptime'))).toBe(true);
        expect(fieldNames.some(n => n.includes('LLM'))).toBe(true);
    });

    test('embed contains no raw guild Snowflakes (no 17+ digit numbers)', async () => {
        process.env.ANALYTICS_WEBHOOK_URL = 'https://discord.com/api/webhooks/test/token';
        axios.post.mockResolvedValue({ status: 204 });

        await sendReport(makeSnapshot());

        const payload = JSON.stringify(axios.post.mock.calls[0][1]);
        expect(payload).not.toMatch(/\b\d{17,}\b/);
    });

    test('throws when axios.post rejects', async () => {
        process.env.ANALYTICS_WEBHOOK_URL = 'https://discord.com/api/webhooks/test/token';
        axios.post.mockRejectedValue(new Error('Network error'));

        await expect(sendReport(makeSnapshot())).rejects.toThrow('Network error');
    });

    test('handles snapshot with zero activity gracefully', async () => {
        process.env.ANALYTICS_WEBHOOK_URL = 'https://discord.com/api/webhooks/test/token';
        axios.post.mockResolvedValue({ status: 204 });

        const emptySnapshot = makeSnapshot({
            commandCounts: {},
            chatByGuild: {},
            chatTotal: 0,
            llmSuccess: 0,
            llmFailure: 0,
            modelCounts: {},
            uptimeTicks: 0,
        });

        await expect(sendReport(emptySnapshot)).resolves.toBe(true);
    });
});

// ---------------------------------------------------------------------------
// The window, the size of a field, and a report that cannot be posted
// ---------------------------------------------------------------------------

describe('uptime is measured against the window the report covers', () => {
    const NOW = Date.UTC(2026, 11, 21, 9, 0);
    const ago = (ms) => new Date(NOW - ms).toISOString();
    const DAY = 24 * 60 * 60_000;

    test.each([
        ['a first window of one day, up half of it', 720, ago(DAY), '50.00%'],
        ['two weeks after a missed report, up half of them', 10_080, ago(14 * DAY), '50.00%'],
        ['no usable start: a week', 5_040, 'unknown', '50.00%'],
        ['a start in the future (the clock was set back): a week', 5_040, ago(-DAY), '50.00%'],
    ])('%s', (_, ticks, start, expected) => {
        expect(formatUptime(ticks, start, NOW)).toBe(expected);
    });

    test('the report uses the start of its window', async () => {
        process.env.ANALYTICS_WEBHOOK_URL = 'https://discord.com/api/webhooks/test/token';
        axios.post.mockResolvedValue({ status: 204 });
        jest.useFakeTimers().setSystemTime(NOW);
        await sendReport(makeSnapshot({ uptimeTicks: 60, windowStart: ago(2 * 60 * 60_000) }));
        jest.useRealTimers();
        const uptime = axios.post.mock.calls[0][1].embeds[0].fields.find((f) => f.name.includes('Process Uptime'));
        expect(uptime.value).toBe('50.00%');
    });
});

describe('a field never outgrows what Discord takes (1024 characters)', () => {
    const many = (n, key) => Object.fromEntries(Array.from({ length: n }, (_, i) => [key(i), n - i]));

    test.each([
        ['servers that chatted', formatChatByGuild, (i) => i.toString(16).padStart(12, '0')],
        ['commands', formatCommandCounts, (i) => `command-number-${i}`],
        ['models', formatModelCounts, (i) => `provider/model-number-${i}`],
    ])('%s: whole lines, the busiest first, and a count of the rest', (_, format, key) => {
        const lines = format(many(200, key)).split('\n');
        const more = /^\.\.\.and (\d+) more$/.exec(lines.pop());
        expect(more).not.toBeNull();
        expect(lines.length + Number(more[1])).toBe(200);
        expect([...lines, more[0]].join('\n').length).toBeLessThanOrEqual(1024);
        expect(lines.length).toBeGreaterThan(15);
        expect(lines[0]).toContain(key(0));
        for (const line of lines) expect(line).toMatch(/\d\)?$/);   // no line is cut short
    });

    test('a report of a great many servers is within the limit in every field', async () => {
        process.env.ANALYTICS_WEBHOOK_URL = 'https://discord.com/api/webhooks/test/token';
        axios.post.mockResolvedValue({ status: 204 });
        await sendReport(makeSnapshot({ chatByGuild: many(500, (i) => i.toString(16).padStart(12, '0')) }));
        for (const field of axios.post.mock.calls[0][1].embeds[0].fields) expect(field.value.length).toBeLessThanOrEqual(1024);
    });
});

describe('a report that cannot be posted', () => {
    test('leaves its figures in the log, since the counters are reset already', async () => {
        process.env.ANALYTICS_WEBHOOK_URL = 'https://discord.com/api/webhooks/test/token';
        axios.post.mockRejectedValue(new Error('Request failed with status code 400'));
        const errors = jest.spyOn(console, 'error').mockImplementation(() => { });
        const snapshot = makeSnapshot();
        await expect(sendReport(snapshot)).rejects.toThrow('status code 400');
        const logged = errors.mock.calls.flat().join(' ');
        expect(JSON.parse(logged.slice(logged.indexOf('{')))).toEqual(snapshot);
        expect(logged).not.toContain('webhooks/test/token');
        errors.mockRestore();
    });
});
