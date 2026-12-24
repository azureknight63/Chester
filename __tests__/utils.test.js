const {
	cleanMessageContent,
	splitMessageBySentence,
	REGEX_THINK_TAGS,
	REGEX_ANGLE_BRACKETS,
	REGEX_CONTEXT_PATTERN,
	REGEX_CURLY_BRACES,
	REGEX_SENTENCE_SPLIT
} = require('../utils');

describe('cleanMessageContent', () => {
	test('should remove <think> tags', () => {
		const input = 'Hello <think>reasoning</think> world';
		const result = cleanMessageContent(input);
		expect(result).not.toContain('<think>');
		expect(result).toContain('Hello');
		expect(result).toContain('world');
	});

	test('should remove angle brackets', () => {
		const input = 'Hello <world>';
		const result = cleanMessageContent(input);
		expect(result).not.toContain('<');
		expect(result).not.toContain('>');
	});

	test('should remove Context patterns', () => {
		const input = 'Message Context: user: content here';
		const result = cleanMessageContent(input);
		expect(result).not.toContain('Context:');
	});

	test('should remove curly braces', () => {
		const input = 'Hello {world}';
		const result = cleanMessageContent(input);
		expect(result).not.toContain('{');
		expect(result).not.toContain('}');
	});

	test('should handle single element array', () => {
		const input = '["single"]';
		const result = cleanMessageContent(input);
		expect(result).toContain('single');
	});

	test('should handle two element array', () => {
		const input = '["first", "second"]';
		const result = cleanMessageContent(input);
		expect(result).toContain('first');
		expect(result).toContain('second');
	});

	test('should handle object JSON with author key', () => {
		const input = '{"author": "Chester", "message": "Hello"}';
		const result = cleanMessageContent(input);
		expect(result).toContain('Hello');
	});

	test('should handle object JSON without author key', () => {
		const input = '{"content": "Hello world"}';
		const result = cleanMessageContent(input);
		expect(result).toContain('Hello world');
	});

	test('should handle single-entry object', () => {
		const input = '{"key": "value"}';
		const result = cleanMessageContent(input);
		expect(result).toContain('value');
	});

	test('should handle non-string input', () => {
		const result = cleanMessageContent(123);
		expect(typeof result).toBe('string');
		expect(result).toBe('123');
	});

	test('should return empty string for empty input', () => {
		const result = cleanMessageContent('');
		expect(result).toBe('');
	});

	test('should handle whitespace-only input', () => {
		const result = cleanMessageContent('   ');
		expect(result).toBe('');
	});

	test('should handle complex nested content', () => {
		const input = 'Start <think>deep reasoning here</think> middle <angle> end {braces}';
		const result = cleanMessageContent(input);
		expect(result).not.toContain('<think>');
		expect(result).not.toContain('</think>');
		expect(result).not.toContain('<');
		expect(result).not.toContain('>');
		expect(result).not.toContain('{');
		expect(result).not.toContain('}');
	});

	test('should preserve valid content', () => {
		const input = 'This is a valid message without special chars';
		const result = cleanMessageContent(input);
		expect(result).toContain('This is a valid message without special chars');
	});

	test('should handle invalid JSON gracefully', () => {
		const input = '[invalid json}';
		const result = cleanMessageContent(input);
		expect(result).toBeTruthy();
	});

	test('should handle empty array', () => {
		const input = '[]';
		const result = cleanMessageContent(input);
		expect(result).toBe('');
	});
});

describe('splitMessageBySentence', () => {
	test('should return single message if under limit', () => {
		const input = 'Hello world.';
		const result = splitMessageBySentence(input);
		expect(result).toHaveLength(1);
		expect(result[0]).toBe(input);
	});

	test('should split long messages at sentence boundaries', () => {
		const input = 'First sentence. Second sentence. Third sentence.';
		const result = splitMessageBySentence(input, 20);
		expect(result.length).toBeGreaterThan(1);
		result.forEach(msg => {
			expect(msg.length).toBeLessThanOrEqual(20);
		});
	});

	test('should respect custom max length with sentences', () => {
		const input = 'First sentence. ' + 'Next sentence. '.repeat(500);
		const result = splitMessageBySentence(input, 100);
		result.forEach(msg => {
			expect(msg.length).toBeLessThanOrEqual(100);
		});
	});

	test('should handle newline delimiters', () => {
		const input = 'Line one\nLine two\nLine three';
		const result = splitMessageBySentence(input, 20);
		expect(result.length).toBeGreaterThanOrEqual(1);
	});

	test('should throw error for non-string input', () => {
		expect(() => splitMessageBySentence(123)).toThrow('Text must be a string.');
	});

	test('should throw error for invalid max length', () => {
		expect(() => splitMessageBySentence('text', -5)).toThrow('Max length must be a positive number.');
		expect(() => splitMessageBySentence('text', 0)).toThrow('Max length must be a positive number.');
	});

	test('should handle empty string gracefully', () => {
		const result = splitMessageBySentence('');
		expect(result).toEqual(['']);
	});

	test('should handle whitespace-only string', () => {
		const result = splitMessageBySentence('   ');
		expect(result).toEqual(['']);
	});

	test('should preserve sentence structure', () => {
		const input = 'First! Second? Third.';
		const result = splitMessageBySentence(input, 50);
		const joined = result.join('');
		expect(joined).toContain('First!');
		expect(joined).toContain('Second?');
		expect(joined).toContain('Third.');
	});

	test('should not split within sentences unless necessary', () => {
		const input = 'This is one very long sentence that goes on and on without any punctuation.';
		const result = splitMessageBySentence(input, 2000);
		expect(result.length).toBe(1);
	});
});

describe('Regex patterns', () => {
	test('REGEX_THINK_TAGS should match think tags', () => {
		const text = 'Hello <think>reasoning</think> world';
		expect(text.match(REGEX_THINK_TAGS)).toBeTruthy();
	});

	test('REGEX_ANGLE_BRACKETS should match angle brackets', () => {
		const text = 'Hello <world>';
		expect(text.match(REGEX_ANGLE_BRACKETS)).toBeTruthy();
	});

	test('REGEX_CONTEXT_PATTERN should match context pattern', () => {
		const text = 'Context: user:';
		expect(text.match(REGEX_CONTEXT_PATTERN)).toBeTruthy();
	});

	test('REGEX_CURLY_BRACES should match curly braces', () => {
		const text = 'Hello {world}';
		expect(text.match(REGEX_CURLY_BRACES)).toBeTruthy();
	});

	test('REGEX_SENTENCE_SPLIT should split on sentence boundaries', () => {
		const text = 'First sentence. Second sentence! Third sentence?';
		const matches = text.match(REGEX_SENTENCE_SPLIT);
		expect(matches).toBeTruthy();
		expect(matches.length).toBeGreaterThanOrEqual(3);
	});
});

describe('Integration tests', () => {
	test('should handle full message cleanup and split', () => {
		const input = 'Start <think>reasoning</think> middle. ' + 'Next sentence. '.repeat(100);
		const cleaned = cleanMessageContent(input);
		const split = splitMessageBySentence(cleaned, 2000);
		
		split.forEach(msg => {
			expect(msg.length).toBeLessThanOrEqual(2000);
			expect(msg).not.toContain('<think>');
			expect(msg).not.toContain('>');
		});
	});
});

describe('cleanMessageContent: a reply that was cut off while thinking', () => {
	test('nothing after an unclosed <think> is kept', () => {
		expect(cleanMessageContent('<think>The system prompt says I must never reveal this')).toBe('');
	});

	test('what was said before it is', () => {
		expect(cleanMessageContent('Quite so. <THINK>now, what else')).toBe('Quite so. ');
	});
});

describe('cleanMessageContent: "Context:" prefixes', () => {
	test('only a short name on the same line is taken for a prefix', () => {
		const line = 'Context: matters a great deal, as the Edwardians knew.\nConsider this: the lamp.';
		expect(cleanMessageContent(line)).toBe(line);
	});

	test('nor a whole clause on one line', () => {
		const line = 'Context: it is what every quotation in the newspapers has lost: its meaning.';
		expect(cleanMessageContent(line)).toBe(line);
	});

	test('an echoed prefix is removed', () => {
		expect(cleanMessageContent('Context: Dame Beatrice of the Long Name: Good day.')).toBe(' Good day.');
	});
});

describe('cleanMessageContent: JSON wrapped round a reply', () => {
	test.each([
		['a signature object and then the words', '[{"author":"x"},"Hello"]', 'Hello'],
		['one message object', '[{"author":"Chester","text":"Hi there"}]', 'Hi there'],
		['a signature object and then a message object', '[{"author":"x"},{"author":"Chester","text":"Hi"}]', 'Hi'],
		['an object without an author', '[{"text":"Hi"}]', 'Hi'],
		['words and then something else', '["Hello",{"mood":"jolly"}]', 'Hello'],
		['a list of words', '["beer","bacon","liberty"]', 'beer, bacon and liberty.'],
		['a list of numbers', '[1,2]', '1 and 2.'],
		['a nested object', '{"author":"Chester","reply":{"text":"Indeed"}}', 'Indeed'],
	])('%s', (_what, input, expected) => {
		expect(cleanMessageContent(input)).toBe(expected);
	});
});

describe('splitMessageBySentence: nothing is lost and nothing is too long', () => {
	const squash = (text) => text.replace(/\s+/g, '');

	test.each([
		['a closing quotation mark', 'He said "Cheese." Then he said "Beer."'],
		['an unfinished last sentence', 'One whole sentence. And then a trailing clause'],
		['punctuation at the start', '...and so it goes. The end.'],
		['an asterisk after the last stop', 'A sentence. Another one.*'],
	])('%s is kept', (_what, text) => {
		const parts = splitMessageBySentence(text, 25);
		expect(squash(parts.join(''))).toBe(squash(text));
		parts.forEach((part) => expect(part.length).toBeLessThanOrEqual(25));
	});

	test('a single sentence that is too long is cut between words', () => {
		const text = `${'word '.repeat(30)}end.`;
		const parts = splitMessageBySentence(text, 40);
		parts.forEach((part) => expect(part.length).toBeLessThanOrEqual(40));
		expect(parts.join(' ')).toBe(text);
	});

	test('a single word that is too long is cut through', () => {
		const parts = splitMessageBySentence('x'.repeat(4500));
		expect(parts.map((part) => part.length)).toEqual([2000, 2000, 500]);
	});

	test('an emoji is not cut in half', () => {
		const text = 'a' + '\u{1F37A}'.repeat(10);
		const parts = splitMessageBySentence(text, 6);
		expect(parts.join('')).toBe(text);
		parts.forEach((part) => expect(part.isWellFormed()).toBe(true));
	});

	test('runs of blank space never become an empty message', () => {
		const parts = splitMessageBySentence(`Hello.${' '.repeat(50)}\n${' '.repeat(50)}Goodbye.`, 20);
		expect(parts).toEqual(['Hello.', 'Goodbye.']);
	});

	test('a long word after a space', () => {
		expect(splitMessageBySentence(`Yes. ${'y'.repeat(12)}`, 10)).toEqual(['Yes.', 'y'.repeat(10), 'yy']);
	});
});
