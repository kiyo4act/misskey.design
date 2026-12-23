/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

const isConcurrentIndexMigrationEnabled = process.env.MISSKEY_MIGRATION_CREATE_INDEX_CONCURRENTLY === '1';

const chartTables = ['notes', 'reaction', 'pv', 'following', 'drive']
	.flatMap(name => [`__chart__per_user_${name}`, `__chart_day__per_user_${name}`]);

const indexes = [
	...chartTables.map(table => ({ name: `IDX_${table}_group_date`, on: `"${table}" ("group", "date")` })),
	{ name: 'IDX_HASHTAG_NAME_PATTERN', on: '"hashtag" ("name" varchar_pattern_ops)' },
];

export class ChartGroupIndexAndHashtagNamePattern1797997868784 {
	name = 'ChartGroupIndexAndHashtagNamePattern1797997868784';
	transaction = isConcurrentIndexMigrationEnabled ? false : undefined;

	async up(queryRunner) {
		for (const index of indexes) {
			await this.ensureValidIndex(queryRunner, index);
		}
	}

	async down(queryRunner) {
		const concurrently = isConcurrentIndexMigrationEnabled ? 'CONCURRENTLY' : '';

		for (const { name } of indexes.toReversed()) {
			await queryRunner.query(`DROP INDEX ${concurrently} IF EXISTS "public"."${name}"`);
		}
	}

	async ensureValidIndex(queryRunner, { name, on }) {
		if (isConcurrentIndexMigrationEnabled) {
			// 途中で中断されると無効なインデックスが残るため、有効なものがなければ作り直す
			const hasValidIndex = await queryRunner.query(`SELECT indisvalid FROM pg_index INNER JOIN pg_class ON pg_index.indexrelid = pg_class.oid WHERE pg_class.relname = '${name}'`);
			if (hasValidIndex.length === 0 || hasValidIndex[0].indisvalid !== true) {
				await queryRunner.query(`DROP INDEX IF EXISTS "${name}"`);
				await queryRunner.query(`CREATE INDEX CONCURRENTLY "${name}" ON ${on}`);
			}
		} else {
			await queryRunner.query(`CREATE INDEX IF NOT EXISTS "${name}" ON ${on}`);
		}
	}
}
