const { SlashCommandBuilder, AttachmentBuilder } = require('discord.js');
const fs = require('fs');
const path = require('path');

const LIBRARY_DIR = path.join(__dirname, '..', 'library');

// Formats a book may be offered in, in the order we fall back to them.
const FORMATS = {
  pdf: { label: 'PDF', ext: '.pdf' },
  epub: { label: 'EPUB', ext: '.epub' },
  txt: { label: 'plain text', ext: '.txt' },
};
const DEFAULT_FORMAT = 'pdf';
// Discord's default upload ceiling for bots in unboosted servers.
const DEFAULT_UPLOAD_LIMIT = 10 * 1024 * 1024;

/** Lower-case and strip punctuation so "whats wrong" matches "Whats_Wrong_With_The_World". */
function normalize(s) {
  return s.toLowerCase().replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Read the library directory: one sub-folder per book, each holding the book in one or more formats.
 * @returns {{folder:string, title:string, key:string, files:Object<string,string>}[]} sorted by title
 */
function loadLibrary(dir = LIBRARY_DIR) {
  const books = [];
  for (const folder of fs.readdirSync(dir)) {
    const full = path.join(dir, folder);
    if (!fs.statSync(full).isDirectory()) continue;
    const files = {};
    for (const f of fs.readdirSync(full)) {
      const ext = path.extname(f).toLowerCase();
      const fmt = Object.keys(FORMATS).find((k) => FORMATS[k].ext === ext);
      if (fmt && !files[fmt]) files[fmt] = path.join(full, f);
    }
    if (Object.keys(files).length === 0) continue;
    const title = folder.replace(/_/g, ' ');
    books.push({ folder, title, key: normalize(title), files });
  }
  return books.sort((a, b) => a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }));
}

/**
 * Find the books a search term refers to. An exact (normalised) title wins outright;
 * otherwise every title containing all of the words in the term is returned.
 */
function findMatches(books, term) {
  const q = normalize(term);
  if (!q) return [];
  const exact = books.filter((b) => b.key === q);
  if (exact.length) return exact;
  const words = q.split(' ');
  return books.filter((b) => words.every((w) => b.key.includes(w)));
}

/** The requested format if the book has it, otherwise the nearest alternative (never nothing). */
function pickFile(book, wanted, sizeLimit = DEFAULT_UPLOAD_LIMIT) {
  const order = [wanted, ...Object.keys(FORMATS).filter((f) => f !== wanted)];
  const tooBig = [];
  for (const fmt of order) {
    const file = book.files[fmt];
    if (!file) continue;
    if (fs.statSync(file).size > sizeLimit) { tooBig.push(fmt); continue; }
    return { fmt, file, substituted: fmt !== wanted };
  }
  return { fmt: null, file: null, substituted: false, tooBig };
}

const listBooks = (books) => books.map((b, i) => `${i + 1}: ${b.title}`);

// Discord caps a message at 2000 characters; split long listings on line boundaries.
function chunkLines(header, lines, max = 1900) {
  const chunks = [];
  let cur = header;
  for (const line of lines) {
    if ((cur + line + '\n').length > max) { chunks.push(cur.trimEnd()); cur = ''; }
    cur += line + '\n';
  }
  if (cur.trim()) chunks.push(cur.trimEnd());
  return chunks;
}

let cached = null;
const getBooks = () => (cached || (cached = loadLibrary()));

module.exports = {
  data: new SlashCommandBuilder()
    .setName('library')
    .setDescription('Provides a list of the existing library or a particular library entry, if specified and valid.')
    .addStringOption((option) =>
      option.setName('title')
        .setDescription('The title of the manuscript you are looking for. Partial matches are acceptable.')
        .setMaxLength(50))
    .addStringOption((option) =>
      option.setName('format')
        .setDescription('The binding you prefer: PDF (the default), EPUB for e-readers, or plain text.')
        .addChoices(
          { name: 'PDF - typeset book', value: 'pdf' },
          { name: 'EPUB - for e-readers', value: 'epub' },
          { name: 'Plain text', value: 'txt' },
        )),

  async execute(interaction) {
    const books = getBooks();
    const title = (interaction.options.getString('title') ?? 'all').trim();
    const wanted = interaction.options.getString('format') ?? DEFAULT_FORMAT;

    if (title.toLowerCase() === 'all') {
      const header = 'Here are all of the titles I have available '
        + '(each comes as a PDF, an EPUB or plain text - say which you prefer with the `format` option): \n\n';
      const [first, ...rest] = chunkLines(header, listBooks(books));
      await interaction.reply(first);
      for (const more of rest) await interaction.followUp(more);
      return;
    }

    await interaction.deferReply();
    const matches = findMatches(books, title);

    if (matches.length === 0) {
      await interaction.editReply("My deepest apologies, but I could not find the title you requested. Use '/library all' "
        + 'to see my full collection.');
      return;
    }
    if (matches.length > 1) {
      const shown = matches.slice(0, 12).map((b) => `- ${b.title}`).join('\n');
      const more = matches.length > 12 ? `\n...and ${matches.length - 12} more.` : '';
      await interaction.editReply(`Several volumes answer to that description, and I cannot hand you all of them at once:\n\n${shown}${more}\n\n`
        + 'Pray name the one you want a little more exactly.');
      return;
    }

    const book = matches[0];
    const limit = interaction.attachmentSizeLimit || DEFAULT_UPLOAD_LIMIT;
    const choice = pickFile(book, wanted, limit);
    if (!choice.file) {
      await interaction.editReply(`I have ${book.title} on my shelves, but every binding of it is too heavy for this room to carry.`);
      return;
    }
    const attachment = new AttachmentBuilder(choice.file);
    const note = choice.substituted
      ? ` (I have no ${FORMATS[wanted].label} binding of it, so here is the ${FORMATS[choice.fmt].label} instead)`
      : ` (${FORMATS[choice.fmt].label})`;
    try {
      await interaction.editReply({ content: `Here is your requested copy of ${book.title}${note}!`, files: [attachment] });
    } catch (err) {
      console.error('Error sending attachment: ', err);
      await interaction.editReply('Alas, the volume slipped from my hands on the way to you. Pray try again in a moment.').catch(() => { });
    }
  },

  // exported for tests
  _internal: { normalize, loadLibrary, findMatches, pickFile, chunkLines, listBooks, FORMATS },
};
