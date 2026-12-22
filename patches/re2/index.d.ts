/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export default class RE2 {
	readonly global: boolean;
	readonly sticky: boolean;
	lastIndex: number;
	constructor(source: string, flags?: string);
	test(text: string): boolean;
}
