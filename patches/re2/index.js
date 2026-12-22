/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { RE2JS } from 're2js';

// re2js は Unicode の一般カテゴリを短縮名でしか受け付けないため、正式名を読み替える
const generalCategories = {
	Letter: 'L', Uppercase_Letter: 'Lu', Lowercase_Letter: 'Ll', Titlecase_Letter: 'Lt', Modifier_Letter: 'Lm', Other_Letter: 'Lo',
	Mark: 'M', Nonspacing_Mark: 'Mn', Spacing_Mark: 'Mc', Enclosing_Mark: 'Me',
	Number: 'N', Decimal_Number: 'Nd', Letter_Number: 'Nl', Other_Number: 'No',
	Punctuation: 'P', Connector_Punctuation: 'Pc', Dash_Punctuation: 'Pd', Open_Punctuation: 'Ps', Close_Punctuation: 'Pe',
	Initial_Punctuation: 'Pi', Final_Punctuation: 'Pf', Other_Punctuation: 'Po',
	Symbol: 'S', Math_Symbol: 'Sm', Currency_Symbol: 'Sc', Modifier_Symbol: 'Sk', Other_Symbol: 'So',
	Separator: 'Z', Space_Separator: 'Zs', Line_Separator: 'Zl', Paragraph_Separator: 'Zp',
	Other: 'C', Control: 'Cc', Format: 'Cf', Private_Use: 'Co',
};

// エスケープ済みの `\\p{...}` を誤って読み替えないよう、エスケープを先頭から1つずつ消費する
const escapeRegex = /\\(?:([pP])\{(?:(?:Script|sc|Script_Extensions|scx|General_Category|gc)=)?(\w+)\}|[^])/g;

/** @param {string} source */
function normalizeUnicodeProperties(source) {
	return source.replace(escapeRegex, (match, p, name) =>
		p == null ? match : `\\${p}{${Object.hasOwn(generalCategories, name) ? generalCategories[name] : name}}`);
}

/**
 * 線形時間で照合が終わる正規表現。Misskey が使う `re2` の機能だけを re2js で提供する。
 *
 * 照合は常に先頭から行い、`lastIndex` は使わない。
 */
export default class RE2 {
	global = false;
	sticky = false;
	lastIndex = 0;
	#regex;
	#anchored;

	/**
	 * @param {string} source
	 * @param {string} [flags]
	 */
	constructor(source, flags = '') {
		let re2Flags = 0;
		if (flags.includes('i')) re2Flags |= RE2JS.CASE_INSENSITIVE;
		if (flags.includes('m')) re2Flags |= RE2JS.MULTILINE;
		if (flags.includes('s')) re2Flags |= RE2JS.DOTALL;

		try {
			this.#regex = RE2JS.compile(RE2JS.translateRegExp(normalizeUnicodeProperties(source)), re2Flags);
		} catch (err) {
			throw new SyntaxError(err instanceof Error ? err.message : String(err), { cause: err });
		}
		this.#anchored = flags.includes('y');
	}

	/** @param {string} text */
	test(text) {
		return this.#anchored ? this.#regex.matcher(text).lookingAt() : this.#regex.test(text);
	}
}
