/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import * as Redis from 'ioredis';
import { DataSource, IsNull, LessThan, QueryFailedError, Not } from 'typeorm';
import type { SelectQueryBuilder } from 'typeorm';
import { DI } from '@/di-symbols.js';
import { MiNoteFavorite, MiNoteReaction, MiUserNotePining } from '@/models/_.js';
import type { MiMeta, MiNote, NotesRepository } from '@/models/_.js';
import type { SystemQueue } from '@/core/QueueModule.js';
import type Logger from '@/logger.js';
import { bindThis } from '@/decorators.js';
import { IdService } from '@/core/IdService.js';
import { QueueLoggerService } from '../QueueLoggerService.js';
import type * as Bull from 'bullmq';

// 走査位置はジョブを跨いで引き継ぐ
// Redisが飛んだ場合は先頭からやり直すだけで、データ不整合は起きない
const CURSOR_REDIS_KEY = 'cleanRemoteNotes:cursor';
const CURSOR_ORIGIN = '0';

// 先頭からの走査を始めた日時
const SCAN_STARTED_AT_REDIS_KEY = 'cleanRemoteNotes:scanStartedAt';

// 末尾まで走査し終えても、次回はその続き(新しく保持期間を過ぎたノート)だけを処理する。
// 残すことになったノートを毎回読み直すのは負荷が高いため、先頭からの走査はこの間隔でだけ行う
const FULL_SCAN_INTERVAL = 1000 * 60 * 60 * 24 * 30;

// 1度に走査するノートの数。処理にかかった時間に応じて増減させる
const INITIAL_WINDOW_SIZE = 100;
const MINIMUM_WINDOW_SIZE = 10;
const MAXIMUM_WINDOW_SIZE = 5000;

// 1つのクエリに指定するノートの数
const SELECT_CHUNK_SIZE = 500;
const DELETE_CHUNK_SIZE = 200;

type NoteRow = Pick<MiNote, 'id' | 'replyId' | 'renoteId'> & {
	/** ノート自体の情報だけで判断できる範囲で、削除してよいかどうか */
	isRemovable: boolean;
};

function isStatementTimeout(e: unknown): boolean {
	return e instanceof QueryFailedError && e.driverError?.code === '57014';
}

@Injectable()
export class CleanRemoteNotesProcessorService {
	private logger: Logger;

	constructor(
		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		@Inject(DI.db)
		private db: DataSource,

		@Inject(DI.redis)
		private redisClient: Redis.Redis,

		@Inject('queue:system')
		private systemQueue: SystemQueue,

		private idService: IdService,
		private queueLoggerService: QueueLoggerService,
	) {
		this.logger = this.queueLoggerService.logger.createSubLogger('clean-remote-notes');
	}

	@bindThis
	private computeProgress(minId: string, maxId: string, cursorLeft: string) {
		const minTs = this.idService.parse(minId).date.getTime();
		const maxTs = this.idService.parse(maxId).date.getTime();
		const cursorTs = this.idService.parse(cursorLeft).date.getTime();

		return ((cursorTs - minTs) / (maxTs - minTs)) * 100;
	}

	/**
	 * ノートのIDを指定するクエリを、適当な数に分けて実行する。
	 * タイムアウトした場合はさらに細かく分けてやり直し、1件だけにしても終わらなかったIDは unresolved として返す
	 */
	@bindThis
	private async queryByNoteIds<T>(noteIds: MiNote['id'][], chunkSize: number, query: (noteIds: MiNote['id'][]) => Promise<T[]>): Promise<{
		rows: T[];
		unresolved: MiNote['id'][];
	}> {
		const rows: T[] = [];
		const unresolved: MiNote['id'][] = [];

		for (let i = 0; i < noteIds.length; i += chunkSize) {
			const chunk = noteIds.slice(i, i + chunkSize);
			try {
				for (const row of await query(chunk)) rows.push(row);
			} catch (e) {
				if (!isStatementTimeout(e)) throw e;

				if (chunk.length === 1) {
					unresolved.push(chunk[0]);
				} else {
					const retried = await this.queryByNoteIds(chunk, Math.ceil(chunk.length / 4), query);
					for (const row of retried.rows) rows.push(row);
					for (const id of retried.unresolved) unresolved.push(id);
				}
			}
		}

		return { rows, unresolved };
	}

	@bindThis
	private createNoteRowQuery(): SelectQueryBuilder<MiNote> {
		return this.notesRepository.createQueryBuilder('note')
			.select('note.id', 'id')
			.addSelect('note.replyId', 'replyId')
			.addSelect('note.renoteId', 'renoteId')
			.addSelect('(note."userHost" IS NOT NULL AND note."clippedCount" = 0 AND note."pageCount" = 0)', 'isRemovable');
	}

	/**
	 * ピン留め・お気に入り・ローカルユーザーのリアクションのいずれかがあり、残すべきノートを探す。
	 * 確認しきれなかったノートも残す
	 */
	@bindThis
	private async findProtectedNoteIds(noteIds: MiNote['id'][]): Promise<Set<MiNote['id']>> {
		const queries: ((noteIds: MiNote['id'][]) => Promise<{ noteId: MiNote['id'] }[]>)[] = [
			noteIds => this.db.createQueryBuilder(MiUserNotePining, 'pining')
				.select('pining.noteId', 'noteId')
				.where('pining.noteId = ANY(:noteIds)', { noteIds })
				.getRawMany(),
			noteIds => this.db.createQueryBuilder(MiNoteFavorite, 'favorite')
				.select('favorite.noteId', 'noteId')
				.where('favorite.noteId = ANY(:noteIds)', { noteIds })
				.getRawMany(),
			noteIds => this.db.createQueryBuilder(MiNoteReaction, 'reaction')
				.select('DISTINCT reaction.noteId', 'noteId')
				.innerJoin('reaction.user', 'user')
				.where('reaction.noteId = ANY(:noteIds)', { noteIds })
				.andWhere('user.host IS NULL')
				.getRawMany(),
		];

		const protectedNoteIds = new Set<MiNote['id']>();
		for (const query of queries) {
			const { rows, unresolved } = await this.queryByNoteIds(noteIds.filter(id => !protectedNoteIds.has(id)), SELECT_CHUNK_SIZE, query);
			for (const { noteId } of rows) protectedNoteIds.add(noteId);
			for (const id of unresolved) protectedNoteIds.add(id);
		}
		return protectedNoteIds;
	}

	/**
	 * 返信でもリノートでもないノート(ルート)を起点に返信・リノートをたどり、削除してよいノートのIDを返す。
	 * たどった先に1つでも残すべきノートがあれば、そのルートからたどれるノートはまとめて残す。
	 *
	 * 条件をすべて1つのSQLにまとめると、件数によってはDBがリアクションなどのテーブル全体を読む実行計画を選んでしまう。
	 * そのため、対象のIDを必ず指定する単純なクエリに分けている
	 *
	 * @returns 途中で中断しても残りを次の走査で見つけられるよう、返信・リノートがその元より先に並ぶ
	 */
	@bindThis
	private async findRemovableNoteIds(rootIds: MiNote['id'][], newestLimit: MiNote['id']): Promise<MiNote['id'][]> {
		// 引用つきの返信などは、複数のルートからたどれる
		const rootIdsOf = new Map<MiNote['id'], Set<MiNote['id']>>(rootIds.map(id => [id, new Set([id])]));
		const retainedRootIds = new Set<MiNote['id']>();

		const retain = (noteId: MiNote['id']) => {
			for (const rootId of rootIdsOf.get(noteId)!) retainedRootIds.add(rootId);
		};
		// 残すと決まったルートからしかたどれないノートは、それ以上調べなくてよい
		const isRemovable = (noteId: MiNote['id']) => !rootIdsOf.get(noteId)!.isSubsetOf(retainedRootIds);

		let frontier = rootIds;
		while (frontier.length > 0) {
			for (const id of await this.findProtectedNoteIds(frontier)) retain(id);

			const next = new Set<MiNote['id']>();

			// replyId と renoteId は別々のインデックスを使うため、条件をORでつながず2回に分けて探す
			for (const column of ['replyId', 'renoteId'] as const) {
				const { rows, unresolved } = await this.queryByNoteIds(
					frontier.filter(isRemovable),
					SELECT_CHUNK_SIZE,
					noteIds => this.createNoteRowQuery().where(`note.${column} = ANY(:noteIds)`, { noteIds }).getRawMany<NoteRow>(),
				);

				for (const id of unresolved) retain(id);

				for (const row of rows) {
					const known = rootIdsOf.get(row.id) ?? new Set();
					const merged = known.union(rootIdsOf.get(row[column]!)!);
					if (merged.size === known.size) continue;

					rootIdsOf.set(row.id, merged);
					next.add(row.id);
					if (!row.isRemovable || row.id >= newestLimit) retain(row.id);
				}
			}

			frontier = [...next].filter(isRemovable);
		}

		return [...rootIdsOf.keys()].filter(isRemovable).reverse();
	}

	@bindThis
	public async process(job: Bull.Job<Record<string, unknown>>): Promise<{
		deletedCount: number;
		oldest: number | null;
		newest: number | null;
		cursor: string | null;
		skipped: boolean;
		transientErrors: number;
	}> {
		const getConfig = () => {
			return {
				enabled: this.meta.enableRemoteNotesCleaning,
				maxDuration: this.meta.remoteNotesCleaningMaxProcessingDurationInMinutes * 60 * 1000, // Convert minutes to milliseconds
				// The date limit for the newest note to be considered for deletion.
				// All notes newer than this limit will always be retained.
				newestLimit: this.idService.gen(Date.now() - (1000 * 60 * 60 * 24 * this.meta.remoteNotesCleaningExpiryDaysForEachNotes)),
			};
		};

		const storedCursor = await this.redisClient.get(CURSOR_REDIS_KEY);

		const initialConfig = getConfig();
		if (!this.meta.enableRemoteNotesCleaning) {
			this.logger.info('Remote notes cleaning is disabled, skipping...');
			return {
				deletedCount: 0,
				oldest: null,
				newest: null,
				cursor: storedCursor,
				skipped: true,
				transientErrors: 0,
			};
		}

		// サーバーの再起動で中断したジョブが再開すると、定期実行と重なることがある。
		// 同じ範囲を二重に処理するうえ、systemキューのワーカーを占有して他のジョブを止めてしまうため、後から始まった方をやめる
		const activeJobs = await this.systemQueue.getActive();
		if (activeJobs.some(activeJob => activeJob.name === job.name && activeJob.id !== job.id)) {
			this.logger.info('Another cleaning job is already running, skipping...');
			return {
				deletedCount: 0,
				oldest: null,
				newest: null,
				cursor: storedCursor,
				skipped: true,
				transientErrors: 0,
			};
		}

		this.logger.info('cleaning remote notes...');

		const startAt = Date.now();

		const minId = (await this.notesRepository.createQueryBuilder('note')
			.select('MIN(note.id)', 'minId')
			.where({
				id: LessThan(initialConfig.newestLimit),
				userHost: Not(IsNull()),
				replyId: IsNull(),
				renoteId: IsNull(),
			})
			.getRawOne<{ minId?: MiNote['id'] }>())?.minId;

		if (!minId) {
			this.logger.info('No notes can possibly be deleted, skipping...');
			await this.redisClient.del(CURSOR_REDIS_KEY);
			return {
				deletedCount: 0,
				oldest: null,
				newest: null,
				cursor: null,
				skipped: false,
				transientErrors: 0,
			};
		}

		let windowSize = INITIAL_WINDOW_SIZE;

		let cursorLeft = (storedCursor !== null && storedCursor < initialConfig.newestLimit) ? storedCursor : CURSOR_ORIGIN;
		if (cursorLeft !== CURSOR_ORIGIN) {
			job.log(`Resuming from the cursor left by a previous run: ${cursorLeft}`);
		}

		let scanStartedAt = Number(await this.redisClient.get(SCAN_STARTED_AT_REDIS_KEY));
		if (cursorLeft === CURSOR_ORIGIN || !scanStartedAt) {
			scanStartedAt = startAt;
			await this.redisClient.set(SCAN_STARTED_AT_REDIS_KEY, scanStartedAt);
		}

		// クリップ解除やお気に入り解除で後から削除可能になったノートを拾い直すために、ときどき先頭から走査し直す
		const finishScan = async () => {
			if (Date.now() - scanStartedAt < FULL_SCAN_INTERVAL) {
				job.log('No more notes to clean. The next run will continue from here.');
				return;
			}

			job.log('No more notes to clean. The next run will start from the beginning.');
			await this.redisClient.del(CURSOR_REDIS_KEY);
			cursorLeft = CURSOR_ORIGIN;
		};

		const stats = {
			deletedCount: 0,
			oldest: null as MiNote['id'] | null,
			newest: null as MiNote['id'] | null,
		};

		let lowThroughputWarned = false;
		let transientErrors = 0;
		for (;;) {
			const { enabled, maxDuration, newestLimit } = getConfig();
			if (!enabled) {
				this.logger.info('Remote notes cleaning is disabled, processing stopped...');
				break;
			}
			//#region check time
			const batchBeginAt = Date.now();

			const elapsed = batchBeginAt - startAt;

			const progress = this.computeProgress(minId, newestLimit, cursorLeft > minId ? cursorLeft : minId);

			if (elapsed >= maxDuration) {
				job.log(`Reached maximum duration of ${maxDuration}ms, stopping... (last cursor: ${cursorLeft}, final progress ${progress}%)`);
				job.updateProgress(100);
				break;
			}

			const wallClockUsage = elapsed / maxDuration;
			if (wallClockUsage > 0.5 && progress < 50 && !lowThroughputWarned) {
				const msg = `Not projected to finish in time! (wall clock usage ${wallClockUsage * 100}% at ${progress}%, window size ${windowSize})`;
				this.logger.warn(msg);
				job.log(msg);
				lowThroughputWarned = true;
			}
			job.updateProgress(progress);
			//#endregion

			const windowBegin = performance.now();
			let notes: NoteRow[];

			try {
				notes = await this.createNoteRowQuery()
					.where('note.id > :cursorLeft', { cursorLeft })
					.andWhere('note.id < :newestLimit', { newestLimit })
					.orderBy('note.id', 'ASC')
					.limit(windowSize)
					.getRawMany<NoteRow>();
			} catch (e) {
				if (!isStatementTimeout(e) || windowSize <= MINIMUM_WINDOW_SIZE) throw e;
				windowSize = Math.max(MINIMUM_WINDOW_SIZE, Math.floor(windowSize * 0.25));
				continue;
			}

			if (notes.length === 0) {
				await finishScan();
				break;
			}

			const removableNoteIds = await this.findRemovableNoteIds(
				notes.filter(note => note.isRemovable && note.replyId == null && note.renoteId == null).map(note => note.id),
				newestLimit,
			);

			let deletedCount = 0;
			const { unresolved } = await this.queryByNoteIds(removableNoteIds, DELETE_CHUNK_SIZE, async noteIds => {
				try {
					await this.notesRepository.delete(noteIds);
				} catch (e) {
					// check for integrity violation errors (class 23) that might have occurred between the check and the delete
					// we can safely continue to the next batch
					if (e instanceof QueryFailedError && e.driverError?.code?.startsWith('23')) {
						transientErrors++;
						job.log(`Error deleting notes: ${e} (transient race condition?)`);
						return [];
					}
					throw e;
				}

				deletedCount += noteIds.length;
				for (const id of noteIds) {
					if (stats.oldest === null || id < stats.oldest) stats.oldest = id;
					if (stats.newest === null || id > stats.newest) stats.newest = id;
				}
				return [];
			});
			if (unresolved.length > 0) {
				job.log(`Could not delete some notes in time: ${unresolved.join(', ')}`);
			}
			stats.deletedCount += deletedCount;

			cursorLeft = notes.at(-1)!.id;
			// 途中でジョブが落ちても進捗を失わないよう、バッチごとに保存する
			await this.redisClient.set(CURSOR_REDIS_KEY, cursorLeft);

			job.log(`Deleted ${deletedCount} notes; ${notes.length} scanned; ${Date.now() - batchBeginAt}ms`);

			// 1回の処理が1〜3秒程度になるように調整する
			const windowDuration = performance.now() - windowBegin;
			if (windowDuration > 3000) {
				windowSize = Math.max(MINIMUM_WINDOW_SIZE, Math.floor(windowSize * 0.5));
			} else if (windowDuration < 1000) {
				windowSize = Math.min(MAXIMUM_WINDOW_SIZE, Math.ceil(windowSize * 1.5));
			}
		};

		if (transientErrors > 0) {
			const msg = `${transientErrors} transient errors occurred while cleaning remote notes. You may need a second pass to complete the cleaning.`;
			this.logger.warn(msg);
			job.log(msg);
		}
		this.logger.succ('cleaning of remote notes completed.');

		return {
			deletedCount: stats.deletedCount,
			oldest: stats.oldest !== null ? this.idService.parse(stats.oldest).date.getTime() : null,
			newest: stats.newest !== null ? this.idService.parse(stats.newest).date.getTime() : null,
			cursor: cursorLeft === CURSOR_ORIGIN ? null : cursorLeft,
			skipped: false,
			transientErrors,
		};
	}
}
