/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { apiUrl } from '@@/js/config.js';
import { unisonReload } from '@/utility/unison-reload.js';
import * as os from '@/os.js';
import { miLocalStorage } from '@/local-storage.js';
import { fetchCustomEmojis } from '@/custom-emojis.js';
import { fetchInstance } from '@/instance.js';
import { clearAppliedThemeCache } from '@/theme.js';

export async function clearCache() {
	os.waiting();
	miLocalStorage.removeItem('instance');
	miLocalStorage.removeItem('instanceCachedAt');
	miLocalStorage.removeItem('emojis');
	miLocalStorage.removeItem('lastEmojisFetchedAt');
	clearAppliedThemeCache();
	// misskeyApiGet は credentials: 'omit' で送るため、ブラウザが応答の Clear-Site-Data を無視してしまう
	await window.fetch(`${apiUrl}/clear-browser-cache`, { credentials: 'same-origin', cache: 'no-store' }).catch(() => {
		// ignore
	});
	await fetchInstance(true);
	await fetchCustomEmojis(true);
	unisonReload();
}
