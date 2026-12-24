/**
 * Utility functions for Chester bot
 * These are extracted for easier testing
 */

// Cached regex patterns for performance
// A block that is never closed (the reply was cut off while the model was still thinking) runs to the end.
const REGEX_THINK_TAGS = /<think>[\s\S]*?(?:<\/think>|$)/gi;
const REGEX_ANGLE_BRACKETS = /[<>]/g;
// A "Context: Name:" prefix a model echoes back (prompts were once written that way): one short name, on one line.
const REGEX_CONTEXT_PATTERN = /Context: [^:\n]{1,40}:/g;
const REGEX_CURLY_BRACES = /[{}]/g;
// A sentence with its closing punctuation, or what is left unterminated at the end: together they match every character.
const REGEX_SENTENCE_SPLIT = /[^.!?\n]*[.!?\n]+|[^.!?\n]+$/g;

/** ["a", "b", "c"] as "a, b and c." (and an empty list as nothing). */
function asSentence(list) {
	if (list.length === 0) return '';
	if (list.length === 1) return String(list[0]) + '.';
	return list.slice(0, -1).join(', ') + ' and ' + list[list.length - 1] + '.';
}

/**
 * The words inside the JSON a model wrapped its reply in. A list of strings and numbers is read as one
 * sentence. Where a list or an object names an "author" first, the words are what comes next; otherwise
 * they are its first element or value.
 */
function wordsIn(value) {
	if (value === null || typeof value !== 'object') return String(value);
	if (Array.isArray(value)) {
		if (value.every(item => typeof item === 'string' || typeof item === 'number')) return asSentence(value);
		const [first, second] = value;
		const signed = value.length > 1 && first !== null && typeof first === 'object'
			&& Object.prototype.hasOwnProperty.call(first, 'author');
		return wordsIn(signed ? second : first);
	}
	const entries = Object.entries(value);
	if (entries.length === 0) return '';
	const signed = entries.length > 1 && entries[0][0] === 'author';
	return wordsIn(entries[signed ? 1 : 0][1]);
}

/**
 * Clean message content by removing think tags, angle brackets, context patterns, and curly braces
 * @param {string} messageContent - The content to clean
 * @returns {string} The cleaned content
 */
function cleanMessageContent(messageContent) {
	// Input validation
	if (typeof messageContent !== 'string') {
		return String(messageContent);
	}
	if (messageContent.trim() === '') {
		return '';
	}

	// Remove <think> tags and angle brackets.
	let content = messageContent.replace(REGEX_THINK_TAGS, '')
		.replace(REGEX_ANGLE_BRACKETS, '');

	try {
		const parsed = JSON.parse(content);
		if (parsed && typeof parsed === 'object') content = wordsIn(parsed);
	} catch (err) {
		// Not valid JSON, leave content as-is.
	}

	// Remove echoed "Context: Name:" prefixes.
	content = content.replace(REGEX_CONTEXT_PATTERN, '');

	// Remove curly braces.
	return content.replace(REGEX_CURLY_BRACES, '');
}

/** Cuts a piece longer than maxLength into parts that fit, at white space where there is some. */
function hardSplit(piece, maxLength) {
	const parts = [];
	let rest = piece;
	while (rest.length > maxLength) {
		// The last white space that leaves what comes before it short enough.
		let cut = rest.slice(0, maxLength + 1).search(/\s\S*$/);
		if (cut <= 0) {
			if (/^\s/.test(rest)) {
				rest = rest.trimStart();
				continue;
			}
			cut = maxLength;   // one over-long word is cut through,
			if (cut > 1 && /[\uD800-\uDBFF]/.test(rest[cut - 1])) cut -= 1;   // but not through a character (an emoji)
		}
		parts.push(rest.slice(0, cut));
		rest = rest.slice(cut);
	}
	parts.push(rest);
	return parts;
}

/**
 * Split long messages at sentence boundaries. A sentence that is too long by itself is cut at white space.
 * @param {string} text - The text to split
 * @param {number} maxLength - Maximum length per message (default 2000)
 * @returns {string[]} Array of message chunks
 */
function splitMessageBySentence(text, maxLength = 2000) {
	// Input validation
	if (typeof text !== 'string') {
		throw new Error('Text must be a string.');
	}
	if (typeof maxLength !== 'number' || maxLength < 1) {
		throw new Error('Max length must be a positive number.');
	}
	if (text.trim() === '') {
		return [''];
	}

	if (text.length <= maxLength) {
		return [text];
	}

	const messages = [];
	let currentMessage = '';

	// Split by sentences using common sentence delimiters
	const sentences = text.match(REGEX_SENTENCE_SPLIT) || [text];

	for (const sentence of sentences.flatMap(s => hardSplit(s, maxLength))) {
		// If adding this sentence would exceed the limit and we have content, start a new message
		if ((currentMessage + sentence).length > maxLength && currentMessage.length > 0) {
			messages.push(currentMessage.trim());
			currentMessage = sentence;
		} else {
			currentMessage += sentence;
		}
	}

	// Add any remaining content
	messages.push(currentMessage.trim());

	// Discord refuses an empty message.
	return messages.filter(Boolean);
}

module.exports = {
	cleanMessageContent,
	splitMessageBySentence,
	REGEX_THINK_TAGS,
	REGEX_ANGLE_BRACKETS,
	REGEX_CONTEXT_PATTERN,
	REGEX_CURLY_BRACES,
	REGEX_SENTENCE_SPLIT
};
