/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Buffer } from 'node:buffer';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import { append as appendVary } from 'vary';
import type { FastifyInstance } from 'fastify';

const gzip = promisify(zlib.gzip);

/** これより小さい本文は、圧縮してもほとんど小さくならないため対象にしない */
const MIN_SIZE = 1024;

/** 大きさと CPU 負荷の釣り合いを取った値。6 (既定値) に上げても 1 ポイントほどしか小さくならない */
const GZIP_LEVEL = 4;

/** JSON・HTML・XML などのテキスト。画像や動画はすでに圧縮されているため含めない */
const compressibleType = /^(?:text\/(?!event-stream)[^;]+|application\/(?:json|javascript|xml|[^;]+\+(?:json|xml)))\s*(?:;|$)/i;

/** Accept-Encoding が gzip を受け入れるか判定します。 */
export function acceptsGzip(acceptEncoding: string | string[] | undefined): boolean {
	const weights = new Map<string, number>();
	for (const part of String(acceptEncoding ?? '').split(',')) {
		const [name, ...params] = part.split(';').map(x => x.trim().toLowerCase());
		const q = params.find(x => x.startsWith('q='));
		weights.set(name, q === undefined ? 1 : Number(q.slice(2)));
	}
	return (weights.get('gzip') ?? weights.get('*') ?? 0) > 0;
}

/**
 * JSON や HTML の応答を gzip で圧縮するフックを登録します。
 *
 * リバースプロキシや CDN が利用者向けに圧縮していても、そこまでの区間は圧縮されないため、転送量を減らすにはこちらで圧縮する必要がある。
 * ファイルの配信 (Stream) は対象にしない。
 */
export function registerResponseCompression(fastify: FastifyInstance): void {
	fastify.addHook('onSend', (request, reply, payload, done) => {
		if (
			(typeof payload !== 'string' && !Buffer.isBuffer(payload)) ||
			Buffer.byteLength(payload) < MIN_SIZE ||
			request.method === 'HEAD' ||
			reply.statusCode === 206 ||
			reply.hasHeader('content-encoding') ||
			!compressibleType.test(String(reply.getHeader('content-type') ?? ''))
		) {
			done(null, payload);
			return;
		}

		// 圧縮の有無で内容が変わることを、途中のキャッシュに伝える
		reply.header('vary', appendVary(String(reply.getHeader('vary') ?? ''), 'Accept-Encoding'));

		if (!acceptsGzip(request.headers['accept-encoding'])) {
			done(null, payload);
			return;
		}

		gzip(payload, { level: GZIP_LEVEL }).then(compressed => {
			reply.header('content-encoding', 'gzip');
			reply.header('content-length', compressed.length);
			done(null, compressed);
		}, () => {
			// 圧縮できなくても、元の本文をそのまま返せばよい
			done(null, payload);
		});
	});
}
