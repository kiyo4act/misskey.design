/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { DataSource } from 'typeorm';
import { loadConfig } from '../built/config.js';
import { entities } from '../built/postgres.js';
import { isConcurrentIndexMigrationEnabled } from '../migration/js/migration-config.js';
import * as migrations from './migrations.gen.js';

// ormconfig.js と同じ設定。実行ファイルにはディスク上のファイルを探す処理を持ち込めないため、マイグレーションは静的に読み込む
export async function migrate() {
	const config = loadConfig();
	const dataSource = new DataSource({
		type: 'postgres',
		host: config.db.host,
		port: config.db.port,
		username: config.db.user,
		password: config.db.pass,
		database: config.db.db,
		extra: config.db.extra,
		entities,
		migrations: Object.values(migrations),
		migrationsTransactionMode: isConcurrentIndexMigrationEnabled() ? 'each' : 'all',
	});

	await dataSource.initialize();
	try {
		const executed = await dataSource.runMigrations();
		console.log(`Executed ${executed.length} migrations`);
	} finally {
		await dataSource.destroy();
	}
}
