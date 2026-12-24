const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const axios = require('axios');
const { JSDOM } = require('jsdom');
const { MAX_MESSAGE_CHARS, fit } = require('../commandReply');
const { firstLine } = require('../engagementLog');

let ready = false;
let preparing = null;   // the gathering under way, if any
let gathered = [];      // the quotations, once there are any

const NOT_READY = 'Forgive me, I am still gathering my quotations. Pray ask again in a moment.';
const PAGE_TIMEOUT_MS = 10_000;            // a page that stalls must not keep the gathering from ever ending
const MAX_PAGE_BYTES = 5 * 1024 * 1024;    // far more than a page of quotations: a larger one is not parsed

const urlsToSearch = [
	"https://www.chesterton.org/quotations/essential-chesterton/",
	"https://www.chesterton.org/quotations/timeless-truths/",
	"https://www.chesterton.org/quotations/FREE-ADVICE/",
	"https://www.chesterton.org/quotations/the-cult-of-progress/",
	"https://www.chesterton.org/quotations/war-and-politics/",
	"https://www.chesterton.org/quotations/government-and-politics/",
	"https://www.chesterton.org/quotations/SOCIETY-AND-CULTURE/",
	"https://www.chesterton.org/quotations/love-and-marriage/",
	"https://www.chesterton.org/quotations/RELIGION-AND-FAITH/",
	"https://www.chesterton.org/quotations/CHRISTMAS/",
	"https://www.chesterton.org/quotations/MORALITY-AND-TRUTH/",
	"https://www.chesterton.org/quotations/economic-theory-and-distributism/",
	"https://www.chesterton.org/quotations/ART-AND-LITERATURE/",
	"https://www.chesterton.org/quotations/todays-dilemmas/",
	"https://www.chesterton.org/quotations/ATHEISM/",
	"https://www.chesterton.org/quotations/LIBERTY/",
	"https://www.chesterton.org/quotations/COURAGE/",
	"https://www.chesterton.org/quotations/FRIENDSHIP/"
];

/** The quotations of every page that can be read. A page that cannot is logged and passed over. */
async function getAllQuotes(urls) {
	const found = [];
	for (const url of urls) {
		try {
			const response = await axios.get(url, { timeout: PAGE_TIMEOUT_MS, maxContentLength: MAX_PAGE_BYTES });
			const dom = new JSDOM(response.data);
			const pageQuotes = Array.from(dom.window.document.querySelectorAll('p'))
				.filter(p => /["“”]/.test(p.textContent))
				.map(p => p.textContent.trim());
			found.push(...pageQuotes);
		} catch (err) {
			console.error(`[Quote] Quotations could not be gathered from ${url}:`, firstLine(err));
		}
	}
	return found;
}

async function prepareQuotes() {
	console.log('[Quote] Collecting quotations...');
	gathered = await getAllQuotes(urlsToSearch);
	ready = gathered.length > 0;
	if (ready) console.log(`[Quote] Ready to quote: ${gathered.length} quotations.`);
	else console.error('[Quote] The quotations could not be gathered: no page gave any.');
}

/**
 * Starts gathering the quotations unless they are ready or already being gathered. A failure (the site
 * cannot be reached) is logged, not thrown: an unhandled rejection would end the process. The next /quote
 * tries again.
 */
function ensureQuotes() {
	if (ready || preparing) return preparing;
	preparing = prepareQuotes()
		.catch((err) => console.error('[Quote] The quotations could not be gathered:', firstLine(err)))
		.finally(() => { preparing = null; });
	return preparing;
}

ensureQuotes();

module.exports = {
	data: new SlashCommandBuilder()
		.setName('quote')
		.setDescription('Hear a random quotation from G. K. Chesterton.'),
	async execute(interaction) {
		if (ready) {
			const randomQuote = gathered[Math.floor(Math.random() * gathered.length)];
			console.log("quote selected...");
			// What a web page says is not trusted to ping anyone.
			await interaction.reply({ content: fit(randomQuote), allowedMentions: { parse: [] } });
		} else {
			ensureQuotes();
			await interaction.reply({ content: NOT_READY, flags: MessageFlags.Ephemeral });
		}
	},
	_internal: { NOT_READY, MAX_MESSAGE_CHARS, ensureQuotes, isReady: () => ready },
};
