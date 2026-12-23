/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Readable } from 'node:stream';
import { gunzipSync, gzipSync } from 'node:zlib';
import Fastify, { type FastifyInstance } from 'fastify';
import { vary } from 'vary';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { acceptsGzip, registerResponseCompression } from '@/server/response-compression.js';

const notes = Array.from({ length: 30 }, (_, i) => ({ id: `note${i}`, text: 'こんにちは😀 & <b>', cw: null }));
const html = `<!DOCTYPE html><html><body>${'<p>Misskey</p>'.repeat(200)}</body></html>`;

describe('registerResponseCompression', () => {
	let fastify: FastifyInstance;

	beforeEach(async () => {
		fastify = Fastify({ logger: false });
		registerResponseCompression(fastify);

		// 実際のサーバーと同じく、別のプラグインの中で定義した応答にも適用されることを確認する
		fastify.register(async (instance) => {
			instance.post('/notes', async () => notes);
			instance.get('/notes', async () => notes);
			instance.get('/error', async (_request, reply) => reply.code(400).send({ error: { message: 'x'.repeat(2000) } }));
			instance.get('/empty', async (_request, reply) => reply.code(204).send());
		}, { prefix: '/api' });
		fastify.get('/small', async () => ({ ok: true }));
		fastify.get('/html', async (_request, reply) => reply.type('text/html; charset=utf-8').send(html));
		fastify.get('/activity', async (_request, reply) => {
			vary(reply.raw, 'Accept');
			return reply.type('application/activity+json; charset=utf-8').send({ orderedItems: notes });
		});
		fastify.get('/buffer', async (_request, reply) => reply.type('application/json').send(Buffer.from(JSON.stringify(notes))));
		fastify.get('/image', async (_request, reply) => reply.type('image/webp').send(Buffer.alloc(5000)));
		fastify.get('/event-stream', async (_request, reply) => reply.type('text/event-stream').send('data: x\n\n'.repeat(500)));
		fastify.get('/stream', async (_request, reply) => reply.type('text/plain').send(Readable.from(['x'.repeat(5000)])));
		fastify.get('/partial', async (_request, reply) => reply.code(206).type('text/plain').header('content-range', 'bytes 0-4999/9000').send('x'.repeat(5000)));
		fastify.get('/encoded', async (_request, reply) => reply.type('application/json').header('content-encoding', 'gzip').send(gzipSync(JSON.stringify(notes), { level: 0 })));
		await fastify.ready();
	});

	afterEach(async () => {
		await fastify.close();
	});

	const get = (url: string, acceptEncoding: string | undefined = 'br, gzip') => fastify.inject({
		method: 'GET',
		url,
		headers: acceptEncoding === '' ? {} : { 'accept-encoding': acceptEncoding },
	});

	test.each([
		['/api/notes', 'application/json; charset=utf-8', JSON.stringify(notes)],
		['/api/error', 'application/json; charset=utf-8', JSON.stringify({ error: { message: 'x'.repeat(2000) } })],
		['/html', 'text/html; charset=utf-8', html],
		['/activity', 'application/activity+json; charset=utf-8', JSON.stringify({ orderedItems: notes })],
		['/buffer', 'application/json', JSON.stringify(notes)],
	])('%s を圧縮し、展開すると元の本文に戻る', async (url, contentType, body) => {
		const res = await get(url);

		expect(res.headers['content-encoding']).toBe('gzip');
		expect(res.headers['content-type']).toBe(contentType);
		expect(res.headers['content-length']).toBe(String(res.rawPayload.length));
		expect(res.rawPayload.length).toBeLessThan(Buffer.byteLength(body) / 2);
		expect(gunzipSync(res.rawPayload).toString('utf8')).toBe(body);
	});

	test('POST の応答も圧縮する', async () => {
		const res = await fastify.inject({ method: 'POST', url: '/api/notes', headers: { 'accept-encoding': 'gzip' } });

		expect(res.headers['content-encoding']).toBe('gzip');
		expect(JSON.parse(gunzipSync(res.rawPayload).toString('utf8'))).toEqual(notes);
	});

	test('ステータスコードは変わらない', async () => {
		expect((await get('/api/error')).statusCode).toBe(400);
		expect((await get('/api/empty')).statusCode).toBe(204);
	});

	test.each(['', 'identity', 'br', 'gzip;q=0'])('Accept-Encoding が "%s" なら圧縮せず、Vary だけを付ける', async (acceptEncoding) => {
		const res = await get('/api/notes', acceptEncoding);

		expect(res.headers['content-encoding']).toBeUndefined();
		expect(res.headers['vary']).toBe('Accept-Encoding');
		expect(res.json()).toEqual(notes);
	});

	test('すでにある Vary を残す', async () => {
		expect((await get('/activity')).headers['vary']).toBe('Accept, Accept-Encoding');
	});

	test.each([
		['小さい本文', '/small'],
		['画像', '/image'],
		['イベントストリーム', '/event-stream'],
		['Stream', '/stream'],
		['範囲を指定した応答', '/partial'],
		['本文のない応答', '/api/empty'],
	])('%sには何もしない', async (_name, url) => {
		const res = await get(url);

		expect(res.headers['content-encoding']).toBeUndefined();
		expect(res.headers['vary']).toBeUndefined();
	});

	test('すでに圧縮された応答を二重に圧縮しない', async () => {
		const res = await get('/encoded');

		expect(gunzipSync(res.rawPayload).toString('utf8')).toBe(JSON.stringify(notes));
	});

	test('HEAD では本文を返さない', async () => {
		const res = await fastify.inject({ method: 'HEAD', url: '/api/notes', headers: { 'accept-encoding': 'gzip' } });

		expect(res.statusCode).toBe(200);
		expect(res.headers['content-encoding']).toBeUndefined();
		expect(res.rawPayload.length).toBe(0);
	});
});

describe('acceptsGzip', () => {
	test.each([
		['gzip', true],
		['br, gzip', true],
		['GZIP;q=0.5', true],
		['*', true],
		['gzip;q=0, *', false],
		['gzip; q=0.0', false],
		['br;q=1.0, *;q=0', false],
		['xgzip', false],
		['', false],
		[undefined, false],
	])('%s → %s', (value, expected) => {
		expect(acceptsGzip(value)).toBe(expected);
	});
});
