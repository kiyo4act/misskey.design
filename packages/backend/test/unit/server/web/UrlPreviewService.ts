/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { SummalyResult } from '@misskey-dev/summaly';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { StatusError } from '@/misc/status-error.js';
import { UrlPreviewService } from '@/server/web/UrlPreviewService.js';

const { summaly } = vi.hoisted(() => ({ summaly: vi.fn() }));
vi.mock('@misskey-dev/summaly', () => ({ createSummaly: () => summaly }));

const workUrl = 'https://xfolio.jp/portfolio/alice/works/1';
const embedUrl = 'https://xfolio.jp/embed/works/alice/1';

/** Bot判定の確認画面を summaly が解析した結果 */
const botCheckPage: SummalyResult = {
	title: 'xfolio.jp',
	icon: 'https://xfolio.jp/assets/images/common/favicon.ico',
	description: null,
	thumbnail: 'https://xfolio.jp/assets/images/common/web_clip_icon.png',
	thumbnailStyle: 'summary_large_image',
	player: { url: null, width: null, height: null, allow: ['autoplay', 'encrypted-media', 'fullscreen'] },
	sitename: 'xfolio.jp',
	sensitive: false,
	activityPub: null,
	fediverseCreator: null,
	url: workUrl,
};

const oEmbed = {
	type: 'rich',
	version: '1.0',
	title: '作品名',
	author_name: 'アリス',
	author_url: 'https://xfolio.jp/portfolio/alice',
	provider_name: 'Xfolio',
	provider_url: 'https://xfolio.jp',
	html: `<iframe src="${embedUrl}" width="1200" height="630" frameborder="0" allowfullscreen allow="accelerometer;clipboard-write;encrypted-media;gyroscope;picture-in-picture;web-share"></iframe>`,
	width: 1200,
	height: 630,
	thumbnail_url: 'https://xfolio.jp/ogp_asset.php?id=abc%3D%3D&ogp=yes',
	cache_age: 3600,
};

const embedPage = (imageClass: string) => `<!DOCTYPE html><html><head><style>.r18-blur { filter: blur(10px); }</style></head>
<body><div class="embed"><img class="${imageClass}" src="https://assets.xfolio.jp/1.webp" loading="eager"></div></body></html>`;

describe('UrlPreviewService', () => {
	const getJson = vi.fn();
	const getHtml = vi.fn();
	let service: UrlPreviewService;

	beforeEach(() => {
		vi.stubGlobal('_SUMMALY_VERSION_', '0.0.0');
		const logger = { info: () => {}, succ: () => {}, warn: () => {} };
		service = new UrlPreviewService(
			{ url: 'https://misskey.local', mediaProxy: 'https://misskey.local/proxy' } as never,
			{ urlPreviewEnabled: true, urlPreviewUserAgent: null, urlPreviewSummaryProxyUrl: null, urlPreviewSensitiveList: [] } as never,
			{ getJson, getHtml } as never,
			{ isKeyWordIncluded: () => false } as never,
			{ getLogger: () => logger } as never,
		);
		getJson.mockResolvedValue(oEmbed);
		getHtml.mockResolvedValue(embedPage('embed__image is-active'));
	});

	afterEach(() => {
		service.dispose();
		vi.resetAllMocks();
		vi.unstubAllGlobals();
	});

	async function preview(summary: SummalyResult) {
		summaly.mockResolvedValue(summary);
		const reply = { code: vi.fn(), header: vi.fn() };
		const body = await service.handle({ query: { url: summary.url } } as never, reply as never);
		return { status: reply.code.mock.calls[0]?.[0] ?? 200, body };
	}

	describe('Xfolio', () => {
		test('Bot判定の確認画面が返ってきたら oEmbed の情報を使う', async () => {
			const { status, body } = await preview(botCheckPage);

			expect(status).toBe(200);
			expect(body).toStrictEqual({
				...botCheckPage,
				title: '作品名',
				description: 'アリス',
				icon: `https://misskey.local/proxy/preview.webp?url=${encodeURIComponent(botCheckPage.icon!)}&preview=1`,
				thumbnail: `https://misskey.local/proxy/preview.webp?url=${encodeURIComponent(oEmbed.thumbnail_url)}&preview=1`,
				sitename: 'Xfolio',
				player: {
					url: embedUrl,
					width: 1200,
					height: 630,
					allow: ['clipboard-write', 'encrypted-media', 'picture-in-picture', 'web-share', 'fullscreen'],
				},
				sensitive: false,
			});

			const headers = { 'User-Agent': 'SummalyBot/0.0.0 (https://misskey.local; +https://github.com/misskey-dev/summaly/blob/master/README.md)' };
			expect(getJson).toHaveBeenCalledExactlyOnceWith(`https://xfolio.jp/oembed?url=${encodeURIComponent(workUrl)}&format=json`, undefined, headers);
			expect(getHtml).toHaveBeenCalledExactlyOnceWith(embedUrl, undefined, headers);
		});

		test('言語付きの URL は言語を除いて問い合わせる', async () => {
			const url = 'https://xfolio.jp/en/portfolio/alice/works/1?utm_source=x';
			const { body } = await preview({ ...botCheckPage, url });

			expect(body).toMatchObject({ title: '作品名', url });
			expect(getJson.mock.calls[0][0]).toBe(`https://xfolio.jp/oembed?url=${encodeURIComponent(workUrl)}&format=json`);
		});

		test.each([
			['画像にぼかしが指定されている', () => getHtml.mockResolvedValue(embedPage('embed__image is-active r18-blur'))],
			['埋め込み用のページに画像が無い', () => getHtml.mockResolvedValue('<!DOCTYPE html><html><body></body></html>')],
			['埋め込み用のページを取得できない', () => getHtml.mockRejectedValue(new Error('timeout'))],
		])('%sときは閲覧注意にする', async (_, setup) => {
			setup();
			const { status, body } = await preview(botCheckPage);

			expect(status).toBe(200);
			expect(body).toMatchObject({ title: '作品名', sensitive: true });
		});

		test.each([
			['iframe が無い', undefined],
			['Xfolio 以外を埋め込もうとしている', oEmbed.html.replace('https://xfolio.jp/', 'https://xfolio.jp.example.com/')],
		])('%sときはプレーヤーを付けず閲覧注意にする', async (_, html) => {
			getJson.mockResolvedValue({ ...oEmbed, html });
			const { body } = await preview(botCheckPage);

			expect(body).toMatchObject({ title: '作品名', player: { url: null }, sensitive: true });
			expect(getHtml).not.toHaveBeenCalled();
		});

		describe('oEmbed に対応していないページ', () => {
			const oEmbedUrl = (url: string) => `https://xfolio.jp/oembed?url=${encodeURIComponent(url)}&format=json`;
			const portfolioUrl = 'https://xfolio.jp/portfolio/alice';
			const notFound = new StatusError('404 Not Found', 404, 'Not Found');

			test.each([
				'https://xfolio.jp/portfolio/alice/shop',
				'https://xfolio.jp/en/portfolio/alice/shop?page=1',
				'https://xfolio.jp/portfolio/alice/series/1',
			])('%s では作者のポートフォリオの情報を使う', async (url) => {
				const portfolioEmbedUrl = 'https://xfolio.jp/embed/portfolio/alice';
				getJson.mockImplementation(async (requested: string) => {
					if (requested !== oEmbedUrl(portfolioUrl)) throw notFound;
					return { ...oEmbed, title: 'アリスのポートフォリオ', html: oEmbed.html.replace(embedUrl, portfolioEmbedUrl) };
				});
				const { status, body } = await preview({ ...botCheckPage, url });

				expect(status).toBe(200);
				expect(body).toMatchObject({ title: 'アリスのポートフォリオ', description: 'アリス', player: { url: portfolioEmbedUrl }, sensitive: false, url });
				expect(getHtml).toHaveBeenCalledExactlyOnceWith(portfolioEmbedUrl, undefined, expect.anything());
			});

			test.each([
				['https://xfolio.jp/portfolio/alice/shop', 2],
				['https://xfolio.jp/portfolio/alice', 1],
				['https://xfolio.jp/portfolio/alice/', 2],
			])('%s でポートフォリオの情報も取得できなければ、サイト名だけを表示する', async (url, requests) => {
				getJson.mockRejectedValue(notFound);
				const { status, body } = await preview({ ...botCheckPage, url });

				expect(status).toBe(200);
				expect(body).toMatchObject({ title: 'Xfolio', description: null, thumbnail: null, player: { url: null }, sitename: 'xfolio.jp', url });
				expect(getJson).toHaveBeenCalledTimes(requests);
				expect(getHtml).not.toHaveBeenCalled();
			});
		});

		test.each([
			['エラーが返ってきた', () => getJson.mockRejectedValue(new StatusError('503 Service Unavailable', 503, 'Service Unavailable'))],
			['不正な内容が返ってきた', () => getJson.mockResolvedValue({ ...oEmbed, title: '' })],
		])('oEmbed で%sときは失敗にする', async (_, setup) => {
			setup();
			const { status, body } = await preview(botCheckPage);

			expect(status).toBe(422);
			expect(body).toMatchObject({ error: { code: 'URL_PREVIEW_FAILED' } });
			expect(getJson).toHaveBeenCalledTimes(1);
		});

		test('確認画面以外のページや別のサイトでは oEmbed に問い合わせない', async () => {
			const normalPage: SummalyResult = {
				...botCheckPage,
				title: 'Xfolio の使い方',
				thumbnail: 'https://xfolio.jp/ogp_asset.php?id=abc%3D%3D&ogp=yes',
			};
			expect((await preview(normalPage)).body).toMatchObject({ title: 'Xfolio の使い方', sitename: 'xfolio.jp', sensitive: false });
			expect((await preview({ ...botCheckPage, url: 'https://xfolio.jp/' })).body).toMatchObject({ title: 'xfolio.jp' });
			expect((await preview({ ...botCheckPage, url: 'https://example.com/portfolio/alice/works/1' })).body).toMatchObject({ title: 'xfolio.jp' });
			expect(getJson).not.toHaveBeenCalled();
			expect(getHtml).not.toHaveBeenCalled();
		});
	});
});
