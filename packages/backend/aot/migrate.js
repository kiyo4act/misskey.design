/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { setTimeout } from 'node:timers/promises';
import { DataSource, MigrationExecutor } from 'typeorm';
import { loadConfig } from '../built/config.js';
import { entities } from '../built/postgres.js';
import { isConcurrentIndexMigrationEnabled } from '../migration/js/migration-config.js';
import * as migrations from './migrations.gen.js';

// 複数のプロセスが同時に起動しても、マイグレーションは1つずつ実行する。値は他の用途と重ならなければ何でもよい
const MIGRATION_LOCK_KEY = 1835624306;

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
		// インデックスの作成などは時間がかかるため、サーバー用のタイムアウトは適用しない
		extra: { ...config.db.extra, statement_timeout: 0 },
		entities,
		migrations: Object.values(migrations),
	});

	await dataSource.initialize();
	try {
		// ロックはマイグレーションと同じ接続で取る。途中でプロセスが強制終了されてもDB側の処理(CREATE INDEXなど)は
		// 終わるまで続くことがあり、別の接続だとロックだけ先に外れて次のプロセスの処理と衝突する
		const queryRunner = dataSource.createQueryRunner();

		// 待つ側がクエリを実行したままだと CREATE INDEX CONCURRENTLY がその終了を待って進めなくなるため、
		// pg_advisory_lock ではなく pg_try_advisory_lock を繰り返す
		for (let waiting = false; ; waiting = true) {
			const [{ locked }] = await queryRunner.query('SELECT pg_try_advisory_lock($1) AS locked', [MIGRATION_LOCK_KEY]);
			if (locked) break;
			if (!waiting) console.log('Waiting for migrations running in another process...');
			await setTimeout(1000);
		}

		const executor = new MigrationExecutor(dataSource, queryRunner);
		executor.transaction = isConcurrentIndexMigrationEnabled() ? 'each' : 'all';
		const executed = await executor.executePendingMigrations();
		console.log(`Executed ${executed.length} migrations`);

		await queryRunner.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
		await queryRunner.release();
	} finally {
		await dataSource.destroy();
	}
}
