/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import RE2 from 're2';

describe('RE2', () => {
	test.each([
		['abc', '', 'xabcx', true],
		['abc', '', 'ABC', false],
		['abc', 'i', 'ABC', true],
		['^b$', '', 'a\nb', false],
		['^b$', 'm', 'a\nb', true],
		['a.b', '', 'a\nb', false],
		['a.b', 's', 'a\nb', true],
		['b', 'y', 'ab', false],
		['a', 'y', 'ab', true],
		['ネタ.*バレ', '', 'ネタのバレ', true],
		['(?<x>あ)', 'u', 'あ', true],
		['\\u3042', '', 'あ', true],
		['\\s', '', '全角　スペース', true],
	])('/%s/%s on %j', (source, flags, text, expected) => {
		expect(new RE2(source, flags).test(text)).toBe(expected);
	});

	test.each([
		['\\p{Script=Han}', '漢', 'かな'],
		['\\p{sc=Hiragana}', 'かな', '漢'],
		['\\p{Letter}', 'a', '1'],
		['\\p{General_Category=Decimal_Number}', '1', 'a'],
		['\\P{Letter}', '1', 'a'],
	])('accepts the property syntax of JavaScript: %s', (source, match, miss) => {
		expect(new RE2(source, 'u').test(match)).toBe(true);
		expect(new RE2(source, 'u').test(miss)).toBe(false);
	});

	test('does not rewrite an escaped backslash', () => {
		expect(new RE2('\\\\p{2}').test('\\pp')).toBe(true);
	});

	test.each(['[', '(', '(?=a)', '(a)\\1', 'a{1001}', '((a{100}){100}){100}', '\\p{Foo}'])('throws a SyntaxError for /%s/', source => {
		expect(() => new RE2(source)).toThrow(SyntaxError);
	});

	test.each(['(a+)+$', '(a|a)*b', '(.*a){20}', '(\\w+\\s?)+$'])('finishes in linear time for /%s/', source => {
		const startedAt = performance.now();
		new RE2(source).test('a'.repeat(20000) + '!');
		expect(performance.now() - startedAt).toBeLessThan(1000);
	});
});
