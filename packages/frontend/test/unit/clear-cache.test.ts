/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { clearCache } from '@/utility/clear-cache.js';
import { unisonReload } from '@/utility/unison-reload.js';

vi.mock('@/os.js', () => ({ waiting: vi.fn() }));
vi.mock('@/custom-emojis.js', () => ({ fetchCustomEmojis: vi.fn() }));
vi.mock('@/instance.js', () => ({ fetchInstance: vi.fn() }));
vi.mock('@/theme.js', () => ({ clearAppliedThemeCache: vi.fn() }));
vi.mock('@/utility/unison-reload.js', () => ({ unisonReload: vi.fn() }));

afterEach(() => {
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

test('ブラウザが Clear-Site-Data を処理するように、credentials を省かずに送る', async () => {
	const fetch = vi.spyOn(window, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
	await clearCache();

	expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\/api\/clear-browser-cache$/), expect.objectContaining({ credentials: 'same-origin' }));
	expect(unisonReload).toHaveBeenCalledOnce();
});

test('キャッシュの削除に失敗しても再読み込みする', async () => {
	vi.spyOn(window, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
	await clearCache();

	expect(unisonReload).toHaveBeenCalledOnce();
});
