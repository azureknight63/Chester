'use strict';

/**
 * analyticsReport.js
 *
 * Builds and sends the weekly Chester usage-statistics report to a Discord
 * channel via an incoming webhook.
 *
 * Design principles:
 *   - No PII: a server appears only as a short keyed hash (see analytics.js), never
 *     by name or ID; user info is absent.
 *   - Self-contained: depends only on axios (already a project dep) and the
 *     stats snapshot produced by analytics.getSnapshotAndReset().
 *   - Graceful degradation: if the webhook URL is missing or the POST fails,
 *     the error is logged and the weekly cron continues without crashing.
 */

const axios = require('axios');

const MINUTE_MS = 60_000;
const WEEK_MINUTES = 7 * 24 * 60; // 10 080
const MAX_FIELD_CHARS = 1024;     // Discord refuses a longer field value, and the whole report with it

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The lines joined into one field value: whole lines only, with a count of those left out. */
function fieldValue(lines) {
    const all = lines.join('\n');
    if (all.length <= MAX_FIELD_CHARS) return all;
    const more = (n) => `...and ${n} more`;
    let room = MAX_FIELD_CHARS - more(lines.length).length;
    let shown = 0;
    while (lines[shown].length + 1 <= room) {
        room -= lines[shown].length + 1; // the line and its newline
        shown += 1;
    }
    return [...lines.slice(0, shown), more(lines.length - shown)].join('\n');
}

/**
 * Computes uptime % from heartbeat ticks vs the minutes of the reporting window.
 * Each tick represents one minute. The window runs from windowStart to now, so a
 * first, partial week is not read low and a window that covers a missed report is
 * not flattered. Without a usable windowStart, a week (10 080 minutes) is assumed.
 *
 * Minutes during which the bot was not running have no tick, which is correctly
 * reflected as < 100 % uptime.
 *
 * @param {number} ticks
 * @param {string} [windowStart]  ISO time the window began
 * @param {number} [now]          epoch milliseconds
 * @returns {string}  e.g. "98.45%"
 */
function formatUptime(ticks, windowStart, now = Date.now()) {
    const elapsed = Math.floor((now - Date.parse(windowStart)) / MINUTE_MS);
    const expected = elapsed >= 1 ? elapsed : WEEK_MINUTES; // NaN is not >= 1
    const pct = Math.min((ticks / expected) * 100, 100);
    return `${pct.toFixed(2)}%`;
}

/**
 * Computes LLM inference uptime % (successful calls / total calls).
 *
 * @param {number} success
 * @param {number} failure
 * @returns {string}
 */
function formatLlmUptime(success, failure) {
    const total = success + failure;
    if (total === 0) return 'N/A (no calls)';
    const pct = (success / total) * 100;
    return `${pct.toFixed(2)}% (${success}/${total} calls succeeded)`;
}

/**
 * Formats server count with WoW comparison.
 *
 * @param {number|null} current
 * @param {number|null} previous
 * @returns {string}
 */
function formatServerGrowth(current, previous) {
    if (current === null) return 'Unknown';
    if (previous === null) return `${current} (no prior week data)`;

    const delta = current - previous;
    const pct = previous === 0
        ? (delta > 0 ? '∞' : '0.0')
        : ((delta / previous) * 100).toFixed(1);

    const sign = delta >= 0 ? '+' : '';
    return `${current} (${sign}${delta} vs last week, ${sign}${pct}% growth)`;
}

/**
 * Formats the slash-command breakdown table.
 *
 * @param {object} commandCounts  { commandName: count }
 * @returns {string}
 */
function formatCommandCounts(commandCounts) {
    const entries = Object.entries(commandCounts);
    if (entries.length === 0) return 'No slash commands used this week.';

    return fieldValue(entries
        .sort((a, b) => b[1] - a[1]) // descending by usage
        .map(([name, count]) => `\`/${name}\`: ${count}`));
}

function formatChatByGuild(chatByGuild) {
    const entries = Object.entries(chatByGuild);
    if (entries.length === 0) return 'No chat interactions this week.';

    return fieldValue(entries
        .sort((a, b) => b[1] - a[1])
        .map(([hash, count], i) => `Server ${i + 1} (\`${hash}\`): ${count}`));
}

/**
 * Formats the LLM models used and their relative frequency.
 *
 * @param {object} modelCounts  { modelName: count }
 * @returns {string}
 */
function formatModelCounts(modelCounts) {
    const entries = Object.entries(modelCounts);
    if (entries.length === 0) return 'No models used this week.';

    const total = entries.reduce((sum, [_, count]) => sum + count, 0);

    return fieldValue(entries
        .sort((a, b) => b[1] - a[1]) // descending by usage
        .map(([name, count]) => {
            const pct = ((count / total) * 100).toFixed(1);
            return `\`${name}\`: ${pct}% (${count})`;
        }));
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Sends the weekly analytics embed to the configured Discord webhook.
 *
 * @param {object} snapshot  Stats snapshot returned by analytics.getSnapshotAndReset().
 * @returns {Promise<boolean>}  true on success.
 * @throws If the webhook URL is configured but the POST fails.
 */
async function sendReport(snapshot) {
    const webhookUrl = process.env.ANALYTICS_WEBHOOK_URL;

    if (!webhookUrl) {
        console.warn('[Analytics] ANALYTICS_WEBHOOK_URL is not set — skipping weekly report.');
        return false;
    }

    const {
        commandCounts = {},
        chatByGuild = {},
        chatTotal = 0,
        llmSuccess = 0,
        llmFailure = 0,
        modelCounts = {},
        uptimeTicks = 0,
        windowStart = 'unknown',
        currentServerCount = null,
        previousServerCount = null,
    } = snapshot;

    const serverCount = typeof currentServerCount === 'number' ? currentServerCount : null;
    const guildCount = Object.keys(chatByGuild).length; // guilds that chatted

    const reportDate = new Date().toUTCString();

    const embed = {
        title: '📊 Chester Weekly Usage Report',
        description:
            `Reporting window: <t:${Math.floor(new Date(windowStart).getTime() / 1000)}:f> → ${reportDate}\n` +
            `*No names or IDs of users or servers are stored: a server appears only as a pseudonymous hash.*`,
        color: 0x5865F2, // Discord blurple
        fields: [
            {
                name: '🌐 Servers Hosting Chester',
                value: formatServerGrowth(serverCount, previousServerCount),
                inline: false,
            },
            {
                name: '⚡ Slash Command Usage',
                value: formatCommandCounts(commandCounts),
                inline: false,
            },
            {
                name: `💬 Chat Interactions — ${chatTotal} total across ${guildCount} server(s)`,
                value: formatChatByGuild(chatByGuild),
                inline: false,
            },
            {
                name: '🟢 Bot Process Uptime',
                value: formatUptime(uptimeTicks, windowStart),
                inline: true,
            },
            {
                name: '🤖 LLM Inference Uptime',
                value: formatLlmUptime(llmSuccess, llmFailure),
                inline: true,
            },
            {
                name: '🧠 LLM Models Used',
                value: formatModelCounts(modelCounts),
                inline: false,
            },
        ],
        footer: { text: 'Chester Analytics • anonymous usage stats' },
        timestamp: new Date().toISOString(),
    };

    try {
        await axios.post(webhookUrl, { embeds: [embed] }, {
            headers: { 'Content-Type': 'application/json' },
            timeout: 10_000,
        });
    } catch (err) {
        // The counters were reset before this was sent, so the log now holds the only copy of the week's figures.
        console.error('[Analytics] The report could not be posted. Its figures:', JSON.stringify(snapshot));
        throw err;
    }

    console.log('[Analytics] Weekly report sent successfully.');
    return true;
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
    sendReport,
    // Exported for testing:
    formatUptime,
    formatLlmUptime,
    formatServerGrowth,
    formatCommandCounts,
    formatChatByGuild,
    formatModelCounts,
};
