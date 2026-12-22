/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// `bun compile` で作る単一実行ファイルのエントリポイント
//   ./misskey          サーバーを起動する
//   ./misskey migrate  マイグレーションを実行して終了する
if (process.argv[2] === 'migrate') {
	const { migrate } = await import('./migrate.js');
	await migrate();
	process.exit(0);
} else {
	await import('../built/entry.js');
}
