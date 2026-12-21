const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const axios = require('axios');
const { JSDOM } = require('jsdom');
const { firstLine } = require('../engagementLog');
let ready = false;
let preparing = null;   // the gathering under way, if any

const MAX_MESSAGE_CHARS = 2000;   // Discord refuses a longer message outright
const NOT_READY = 'Forgive me, I am still gathering my quotations. Pray ask again in a moment.';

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

const quotes = [];
let allQuotes = [];

async function getAllQuotes(urls) {
  const allQuotes = [];
  for (const url of urls) {
    const response = await axios.get(url);
    const html = response.data;
    const dom = new JSDOM(html);
    const quotes = Array.from(dom.window.document.querySelectorAll('p'))
      .filter(p => /["“”]/.test(p.textContent))
      .map(p => p.textContent.trim());
    allQuotes.push(...quotes);
  }
  return allQuotes;
}

async function prepareQuotes() {
	console.log("Collecting quotes...");
	allQuotes = await getAllQuotes(urlsToSearch);
	console.log("Ready to quote!");
	const randomQuote = allQuotes[Math.floor(Math.random() * allQuotes.length)];
	console.log(randomQuote);
	ready = allQuotes.length > 0;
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

/** A quotation cut to fit in one message. */
const fit = (text) => (text.length <= MAX_MESSAGE_CHARS ? text : `${text.slice(0, MAX_MESSAGE_CHARS - 1).trimEnd()}…`);

module.exports = {
	data: new SlashCommandBuilder()
		.setName('quote')
		.setDescription('Hear a random quotation from G. K. Chesterton.'),
	async execute(interaction) {
		if (ready) {
      const randomQuote = allQuotes[Math.floor(Math.random() * allQuotes.length)];
      console.log("quote selected...");
      // What a web page says is not trusted to ping anyone.
      await interaction.reply({ content: fit(randomQuote), allowedMentions: { parse: [] } });
		} else {
			ensureQuotes();
			await interaction.reply({ content: NOT_READY, flags: MessageFlags.Ephemeral });
		}
	},
	allQuotes,
	_internal: { NOT_READY, MAX_MESSAGE_CHARS, ensureQuotes, isReady: () => ready },
};
