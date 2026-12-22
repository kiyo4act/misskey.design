/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 使い方: `pnpm build` の後に `node aot/build.mjs [出力先]`
import { execFileSync } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const backendDir = resolve(import.meta.dirname, '..');
const require = createRequire(resolve(backendDir, 'package.json'));
const outfile = resolve(backendDir, process.argv[2] ?? 'built/misskey');

const files = readdirSync(resolve(backendDir, 'migration')).filter(name => name.endsWith('.js')).sort();
writeFileSync(resolve(import.meta.dirname, 'migrations.gen.js'), files.map(name => `export * from '../migration/${name}';\n`).join(''));

execFileSync('bun', [
	'compile', '--compile-in-place',
	resolve(import.meta.dirname, 'entry.js'),
	// 依存パッケージが変数経由で require するため、静的に解析できないもの
	...['reflect-metadata', 'ipaddr.js', 'pg'].map(name => require.resolve(name)),
	'--outfile', outfile,
], { cwd: backendDir, stdio: ['ignore', 'ignore', 'inherit'] });
