/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { getElementsByTagName } from 'domutils';
import type { SummalyResult } from '@misskey-dev/summaly';
import type { HttpRequestService } from '@/core/HttpRequestService.js';
import { StatusError } from '@/misc/status-error.js';
import { hasClass, parseUntrustedHtml } from '@/misc/parse-untrusted-html.js';
import { truncate } from '@/misc/truncate.js';
import { query } from '@/misc/prelude/url.js';

const XFOLIO_ORIGIN = 'https://xfolio.jp';

type XfolioOEmbed = {
	title: string;
	author_name?: unknown;
	thumbnail_url?: unknown;
	html?: unknown;
};

/**
 * 作者が「Bot対策機能」を有効にしている Xfolio のページでは、作品の代わりにBot判定の確認画面が返ってくる。
 * 確認画面にはページのタイトルが無いため、summaly は代わりにホスト名をタイトルとして返す。
 */
export function isXfolioBotCheckPage(summary: SummalyResult): boolean {
	const url = new URL(summary.url);
	return url.hostname === 'xfolio.jp'
		&& /^\/(?:[a-z]{2}\/)?portfolio\/./.test(url.pathname)
		&& summary.player.url == null
		&& summary.title === url.hostname;
}

/**
 * Xfolio が外部サービス向けに公開している oEmbed から、確認画面の代わりに表示する情報を取得する。
 * ショップやシリーズなど oEmbed に対応していないページでは、作者のポートフォリオの情報を使う。
 * それも取得できないとき (作者が埋め込みを許可していない場合など) は、Xfolio のページであることだけを示す。
 */
export async function fetchXfolioSummary(
	summary: SummalyResult,
	httpRequestService: Pick<HttpRequestService, 'getJson' | 'getHtml'>,
	userAgent: string,
): Promise<SummalyResult> {
	const headers = { 'User-Agent': userAgent };

	// oEmbed は言語付きのパス (/en/portfolio/...) を受け付けない
	const path = new URL(summary.url).pathname.replace(/^\/[a-z]{2}\//, '/');
	const portfolioPath = path.split('/', 3).join('/');
	const oEmbed = await fetchOEmbed(path, httpRequestService, headers)
		?? (path !== portfolioPath ? await fetchOEmbed(portfolioPath, httpRequestService, headers) : null);
	if (oEmbed == null) {
		return { ...summary, title: 'Xfolio', thumbnail: null };
	}

	const embedUrl = getEmbedUrl(oEmbed.html);

	return {
		...summary,
		title: truncate(oEmbed.title, 100),
		description: typeof oEmbed.author_name === 'string' ? truncate(oEmbed.author_name, 300) : null,
		thumbnail: typeof oEmbed.thumbnail_url === 'string' && oEmbed.thumbnail_url.startsWith('https://') ? oEmbed.thumbnail_url : null,
		thumbnailStyle: 'summary_large_image',
		sitename: 'Xfolio',
		// 確認画面を経由しないページで summaly が返す値に揃える
		player: embedUrl == null ? summary.player : {
			url: embedUrl,
			width: 1200,
			height: 630,
			allow: ['clipboard-write', 'encrypted-media', 'picture-in-picture', 'web-share', 'fullscreen'],
		},
		sensitive: embedUrl == null || await isAgeRestricted(embedUrl, httpRequestService, headers),
	};
}

/** oEmbed が用意されていないページでは null を返す */
async function fetchOEmbed(
	path: string,
	httpRequestService: Pick<HttpRequestService, 'getJson'>,
	headers: Record<string, string>,
): Promise<XfolioOEmbed | null> {
	const url = `${XFOLIO_ORIGIN}/oembed?${query({ url: XFOLIO_ORIGIN + path, format: 'json' })}`;
	try {
		const oEmbed = await httpRequestService.getJson<XfolioOEmbed & { version?: unknown } | null>(url, undefined, headers);
		if (oEmbed?.version !== '1.0' || typeof oEmbed.title !== 'string' || oEmbed.title === '') {
			throw new Error('Invalid oEmbed response from Xfolio');
		}
		return oEmbed;
	} catch (err) {
		if (err instanceof StatusError && err.statusCode === 404) return null;
		throw err;
	}
}

function getEmbedUrl(html: unknown): string | null {
	const src = typeof html === 'string' ? html.match(/^<iframe src="([^"]+)"/)?.[1] : null;
	return src?.startsWith(`${XFOLIO_ORIGIN}/embed/`) ? src : null;
}

/**
 * oEmbed には年齢制限の有無が含まれないため、埋め込み用のページで画像にぼかしが指定されているかどうかで判定する。
 * 判定できないときは、年齢制限のある画像をそのまま表示しないように true を返す。
 */
async function isAgeRestricted(
	embedUrl: string,
	httpRequestService: Pick<HttpRequestService, 'getHtml'>,
	headers: Record<string, string>,
): Promise<boolean> {
	try {
		const html = await httpRequestService.getHtml(embedUrl, undefined, headers);
		const images = getElementsByTagName('img', parseUntrustedHtml(html)).filter(image => hasClass(image, 'embed__image'));
		return images.length === 0 || images.some(image => image.attribs.class.includes('r18'));
	} catch {
		return true;
	}
}
