import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  assertRestoreScopeMatches,
  canonicalizeScene,
  DuplicateMemoryError,
  InvalidSupersedeError,
  MemoryNotFoundError,
  MergeConflictRetryError,
  MergeStagingIncompleteError,
  RestoreConflictError,
  RestoreInProgressError,
  RestoreTargetNotEmptyError,
  type ActiveRestoreSessionInfo,
  type ApplyRestoreChunkInput,
  type ApplyRestoreChunkResult,
  type BatchCreateMemoriesResult,
  type CreateDeviceTokenRecord,
  type CreateMemoryRecord,
  type CreateWebSessionRecord,
  type DeleteMemoryOptions,
  type DeviceToken,
  type ListMemoriesQuery,
  type ListMemoriesResult,
  type Memory,
  type MemorySearchResult,
  type MemoryStats,
  type MergeDbMemoryMatch,
  type MergeLookupInput,
  type MergeLookupSnapshot,
  type PublishMergeRecordsInput,
  type PublishMergeRecordsResult,
  type RememberMemoryAtomicInput,
  type RememberMemoryAtomicResult,
  type RestoreSnapshotResult,
  type SearchMemoriesQuery,
  type StartOrResumeRestoreInput,
  type StartOrResumeRestoreResult,
  type StorageAdapter,
  type UpdateMemoryRecord,
  type WebSession,
} from "../core/index.js";
import {
  ACTIVE_RESTORE_CHECK_SQL,
  buildChunkedMultiTokenFtsQueries,
  buildFtsMatchQuery,
  buildMemoryFilterClause,
  buildMultiTokenFtsSearchQuery,
  buildSceneTierExpression,
  extractSearchTokens,
  isDuplicateMemoryConstraintError,
  mapMemoryRow,
  mapMergeDbMemoryMatchRow,
  mapRestoreSessionRow,
  mapTokenRow,
  mapWebSessionRow,
  MAX_SQL_TOKEN_BRANCHES,
  MEMORIES_VERSION_SELECT_SQL,
  MERGE_MATCH_SELECT_COLUMNS,
  rankChunkedSearchRows,
  rankSearchRows,
  RELINK_SUPERSEDED_BEFORE_SCENE_CLEAR_SQL,
  resolveChunkSupersededTargets,
  RESTORE_SESSION_COLUMNS,
  type SqlParam,
  type SqlRow,
} from "./sql-helpers.js";
import { SCHEMA_STATEMENTS } from "./sql-schema.js";

const MEMORY_COLUMNS =
  "m.id, m.content, m.type, m.scene, m.priority, m.device, m.client, m.content_normalized, m.content_hash, m.superseded_by, m.created_at, m.updated_at";

const TOKEN_COLUMNS =
  "id, name, token_hash, allowed_scenes, permissions, expires_at, revoked_at, last_used_at, created_at";

const WEB_SESSION_COLUMNS =
  "id, session_hash, token_id, expires_at, created_at";

const INIT_BUSY_MAX_ATTEMPTS = 20;

function isSqliteBusyError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const errcode = (err as { errcode?: unknown }).errcode;
  if (errcode === 5 || errcode === 6) {
    return true;
  }
  const msg = err.message.toLowerCase();
  return (
    msg.includes("database is locked") ||
    msg.includes("database table is locked") ||
    msg.includes("sqlite_busy")
  );
}

async function execWithBusyRetry(db: DatabaseSync, sql: string): Promise<void> {
  for (let attempt = 0; attempt < INIT_BUSY_MAX_ATTEMPTS; attempt++) {
    try {
      db.exec(sql);
      return;
    } catch (err) {
      if (!isSqliteBusyError(err) || attempt === INIT_BUSY_MAX_ATTEMPTS - 1) {
        throw err;
      }
      const delayMs = 15 + attempt * 10 + Math.floor(Math.random() * 15);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export interface PrivateDbFileOps {
  platform?: NodeJS.Platform;
  open?: (path: string, flags: string, mode: number) => number;
  close?: (fd: number) => void;
  chmod?: (path: string, mode: number) => void;
}

/**
 * Ensures the SQLite main DB file has 0600 permissions on POSIX without ever
 * opening and closing an extra fd on an existing file (closing any fd on POSIX
 * drops all advisory fcntl locks held by this process on that inode; see
 * sqlite.org/howtocorrupt §2.2).
 */
export function ensurePrivateDbFile(
  filePath: string,
  ops?: PrivateDbFileOps,
): void {
  const platform = ops?.platform ?? process.platform;
  if (platform === "win32") {
    return;
  }
  const open = ops?.open ?? ((p, f, m) => openSync(p, f, m));
  const close = ops?.close ?? closeSync;
  const chmod = ops?.chmod ?? chmodSync;

  try {
    const fd = open(filePath, "wx", 0o600);
    try {
      chmod(filePath, 0o600);
    } finally {
      close(fd);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      chmod(filePath, 0o600);
      return;
    }
    throw err;
  }
}

function tightenExistingSidecarFile(filePath: string): void {
  if (process.platform === "win32") {
    return;
  }
  try {
    chmodSync(filePath, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
}

export function getDefaultDbPath(): string {
  return join(homedir(), ".ownbrain", "brain.db");
}

export interface SQLiteAdapterOptions {
  /** SQLite busy_timeout pragma in milliseconds (default: 5000). */
  busyTimeoutMs?: number;
  /** Maximum attempts to acquire a write transaction when SQLITE_BUSY occurs (default: 20). */
  busyMaxAttempts?: number;
  /** Base backoff delay in milliseconds between busy retries (default: 15). */
  busyRetryBaseDelayMs?: number;
}

export class SQLiteAdapter implements StorageAdapter {
  readonly driver = "sqlite" as const;
  private readonly dbPath: string;
  private readonly busyTimeoutMs: number;
  private readonly busyMaxAttempts: number;
  private readonly busyRetryBaseDelayMs: number;
  private db: DatabaseSync | null = null;

  constructor(
    dbPath: string = getDefaultDbPath(),
    options?: SQLiteAdapterOptions,
  ) {
    this.dbPath = dbPath;
    this.busyTimeoutMs =
      options?.busyTimeoutMs !== undefined &&
      Number.isSafeInteger(options.busyTimeoutMs) &&
      options.busyTimeoutMs >= 0
        ? options.busyTimeoutMs
        : 5000;
    this.busyMaxAttempts =
      options?.busyMaxAttempts !== undefined &&
      Number.isSafeInteger(options.busyMaxAttempts) &&
      options.busyMaxAttempts >= 1
        ? options.busyMaxAttempts
        : INIT_BUSY_MAX_ATTEMPTS;
    this.busyRetryBaseDelayMs =
      options?.busyRetryBaseDelayMs !== undefined &&
      Number.isSafeInteger(options.busyRetryBaseDelayMs) &&
      options.busyRetryBaseDelayMs >= 0
        ? options.busyRetryBaseDelayMs
        : 15;
  }

  private requireDb(): DatabaseSync {
    if (!this.db) {
      throw new Error("SQLiteAdapter is not initialized. Call init() first.");
    }
    return this.db;
  }

  async init(): Promise<void> {
    if (!this.db) {
      if (this.dbPath !== ":memory:") {
        mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });
        ensurePrivateDbFile(this.dbPath);
      }
      this.db = new DatabaseSync(this.dbPath);
    }

    this.db.exec("PRAGMA foreign_keys = ON;");
    if (this.dbPath !== ":memory:") {
      // Configure busy_timeout BEFORE switching journal_mode to WAL, and retry
      // WAL + schema DDL when multiple processes initialize a brand-new DB simultaneously.
      this.db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs};`);
      await execWithBusyRetry(this.db, "PRAGMA journal_mode = WAL;");
    }

    for (let i = 0; i < SCHEMA_STATEMENTS.length; i++) {
      await execWithBusyRetry(this.db, SCHEMA_STATEMENTS[i]!);
      if (i === 0) {
        // Auto-upgrade legacy SQLite databases in-place without data loss before indexing.
        const cols = this.db
          .prepare("PRAGMA table_info(memories)")
          .all() as SqlRow[];
        if (!cols.some((col) => String(col.name) === "superseded_by")) {
          await execWithBusyRetry(
            this.db,
            "ALTER TABLE memories ADD COLUMN superseded_by TEXT DEFAULT NULL;",
          );
        }
        if (!cols.some((col) => String(col.name) === "scene_key")) {
          await execWithBusyRetry(
            this.db,
            "ALTER TABLE memories ADD COLUMN scene_key TEXT NOT NULL DEFAULT '';",
          );
        }
        // Backfill exact Unicode lowercase scene_key in JS (SQLite LOWER() is ASCII-only).
        const missingScenes = this.db
          .prepare(
            "SELECT DISTINCT scene FROM memories WHERE scene_key = '' OR scene_key IS NULL",
          )
          .all() as SqlRow[];
        if (missingScenes.length > 0) {
          const backfillStmt = this.db.prepare(
            "UPDATE memories SET scene_key = ? WHERE scene = ? AND (scene_key = '' OR scene_key IS NULL)",
          );
          for (const row of missingScenes) {
            const rawScene = String(row.scene);
            backfillStmt.run(canonicalizeScene(rawScene), rawScene);
          }
        }
      }
    }

    if (this.dbPath !== ":memory:") {
      tightenExistingSidecarFile(`${this.dbPath}-wal`);
      tightenExistingSidecarFile(`${this.dbPath}-shm`);
    }
  }

  async close(): Promise<void> {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  private assertNoActiveRestoreInTx(db: DatabaseSync): void {
    const active = db
      .prepare(ACTIVE_RESTORE_CHECK_SQL)
      .get() as SqlRow | undefined;
    if (active) {
      throw new RestoreInProgressError(undefined, String(active.id));
    }
  }

  private runReadWithRestoreGuard<T>(fn: (db: DatabaseSync) => T): T {
    const db = this.requireDb();
    db.exec("BEGIN DEFERRED");
    try {
      this.assertNoActiveRestoreInTx(db);
      const result = fn(db);
      db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure when transaction is already closed.
      }
      throw err;
    }
  }

  async createMemory(record: CreateMemoryRecord): Promise<Memory> {
    const db = this.requireDb();
    const supersededBy = record.superseded_by ?? null;
    try {
      await this.runImmediateTxWithBusyRetry(db, (txDb) => {
        this.assertNoActiveRestoreInTx(txDb);
        txDb
          .prepare(
            `INSERT INTO memories (
              id, content, type, scene, scene_key, priority, device, client,
              content_normalized, content_hash, superseded_by, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            record.id,
            record.content,
            record.type,
            record.scene,
            canonicalizeScene(record.scene),
            record.priority,
            record.device,
            record.client,
            record.content_normalized,
            record.content_hash,
            supersededBy,
            record.created_at,
            record.updated_at,
          );
      });
    } catch (err) {
      if (isDuplicateMemoryConstraintError(err)) {
        throw new DuplicateMemoryError(record.scene, record.content_hash);
      }
      throw err;
    }
    return { ...record, superseded_by: supersededBy };
  }

  private async runImmediateTxWithBusyRetry<T>(
    db: DatabaseSync,
    fn: (db: DatabaseSync) => T,
  ): Promise<T> {
    for (let attempt = 0; attempt < this.busyMaxAttempts; attempt++) {
      let txOpen = false;
      try {
        db.exec("BEGIN IMMEDIATE");
        txOpen = true;
      } catch (err) {
        if (!isSqliteBusyError(err) || attempt === this.busyMaxAttempts - 1) {
          throw err;
        }
        const delayMs =
          this.busyRetryBaseDelayMs +
          attempt * 10 +
          Math.floor(Math.random() * 15);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }

      // Run synchronously from BEGIN IMMEDIATE through COMMIT/ROLLBACK with zero
      // `await` so concurrent callers sharing one SQLite connection never interleave
      // transactions or roll back each other's transaction.
      try {
        const result = fn(db);
        db.exec("COMMIT");
        txOpen = false;
        return result;
      } catch (err) {
        if (txOpen) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // Ignore rollback failure when transaction is already closed.
          }
        }
        throw err;
      }
    }
    throw new Error(
      "Failed to acquire SQLite write transaction after busy retries",
    );
  }

  async rememberMemoryAtomic(
    input: RememberMemoryAtomicInput,
  ): Promise<RememberMemoryAtomicResult> {
    const db = this.requireDb();
    const { record, sceneKey, supersedesId, expectedSupersedesSceneKey } = input;
    return this.runImmediateTxWithBusyRetry(db, (txDb) => {
      this.assertNoActiveRestoreInTx(txDb);

      let supersedesTarget: {
        id: string;
        superseded_by: string | null;
      } | null = null;
      if (supersedesId !== undefined) {
        const targetRow = txDb
          .prepare("SELECT id, scene_key, superseded_by FROM memories WHERE id = ?")
          .get(supersedesId) as SqlRow | undefined;
        if (
          !targetRow ||
          (expectedSupersedesSceneKey !== undefined &&
            String(targetRow.scene_key) !== expectedSupersedesSceneKey)
        ) {
          return { status: "supersedes_not_found" };
        }
        supersedesTarget = {
          id: String(targetRow.id),
          superseded_by:
            targetRow.superseded_by == null
              ? null
              : String(targetRow.superseded_by),
        };
      }

      const existingRow = txDb
        .prepare(
          `SELECT m.row_id, ${MEMORY_COLUMNS}
           FROM memories m
           WHERE m.scene_key = ? AND m.content_hash = ?
           ORDER BY (m.superseded_by IS NOT NULL) ASC, m.row_id ASC
           LIMIT 1`,
        )
        .get(sceneKey, record.content_hash) as SqlRow | undefined;

      let status: "created" | "reactivated" | "duplicate";
      let winner: Memory;

      if (!existingRow) {
        // Plain INSERT (never OR IGNORE) so unexpected constraint errors such as a
        // colliding ID on a different Q3 key abort and roll back the entire transaction.
        txDb.prepare(
          `INSERT INTO memories (
            id, content, type, scene, scene_key, priority, device, client,
            content_normalized, content_hash, superseded_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        ).run(
          record.id,
          record.content,
          record.type,
          record.scene,
          sceneKey,
          record.priority,
          record.device,
          record.client,
          record.content_normalized,
          record.content_hash,
          record.created_at,
          record.updated_at,
        );
        status = "created";
        winner = { ...record, superseded_by: null };
      } else if (existingRow.superseded_by != null) {
        txDb.prepare(
          `UPDATE memories
           SET type = ?, priority = ?, superseded_by = NULL, updated_at = ?
           WHERE row_id = ?`,
        ).run(
          record.type,
          record.priority,
          record.updated_at,
          Number(existingRow.row_id),
        );
        status = "reactivated";
        winner = {
          ...mapMemoryRow(existingRow),
          type: record.type,
          priority: record.priority,
          superseded_by: null,
          updated_at: record.updated_at,
        };
      } else {
        status = "duplicate";
        winner = mapMemoryRow(existingRow);
      }

      let supersededUpdated = false;
      // Skip superfluous UPDATE when the target already points to `winner.id` (or self)
      // so idempotent retries preserve `updated_at`, `memories_version`, and snapshot hash.
      if (
        supersedesTarget !== null &&
        supersedesTarget.id !== winner.id &&
        supersedesTarget.superseded_by !== winner.id
      ) {
        txDb.prepare(
          `UPDATE memories
           SET superseded_by = ?, updated_at = ?
           WHERE id = ?`,
        ).run(winner.id, record.updated_at, supersedesTarget.id);
        supersededUpdated = true;
      }

      return { status, memory: winner, supersededUpdated };
    });
  }

  async createMemoriesBatch(
    records: readonly CreateMemoryRecord[],
  ): Promise<BatchCreateMemoriesResult> {
    const db = this.requireDb();
    return this.runImmediateTxWithBusyRetry(db, (txDb) => {
      this.assertNoActiveRestoreInTx(txDb);
      if (records.length === 0) {
        return { imported: 0, skipped: 0 };
      }
      const stmt = txDb.prepare(
        `INSERT OR IGNORE INTO memories (
          id, content, type, scene, scene_key, priority, device, client,
          content_normalized, content_hash, superseded_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      let imported = 0;
      let skipped = 0;
      for (const record of records) {
        const info = stmt.run(
          record.id,
          record.content,
          record.type,
          record.scene,
          canonicalizeScene(record.scene),
          record.priority,
          record.device,
          record.client,
          record.content_normalized,
          record.content_hash,
          record.superseded_by ?? null,
          record.created_at,
          record.updated_at,
        );
        if (Number(info.changes) > 0) {
          imported++;
        } else {
          skipped++;
        }
      }
      return { imported, skipped };
    });
  }

  async getMemoryById(id: string): Promise<Memory | null> {
    return this.runReadWithRestoreGuard((db) => {
      const row = db
        .prepare(`SELECT ${MEMORY_COLUMNS} FROM memories m WHERE m.id = ?`)
        .get(id) as SqlRow | undefined;
      return row ? mapMemoryRow(row) : null;
    });
  }

  async getMemoriesByIds(ids: readonly string[]): Promise<Memory[]> {
    return this.runReadWithRestoreGuard((db) => {
      if (ids.length === 0) {
        return [];
      }
      const uniqueIds = Array.from(new Set(ids));
      const CHUNK_SIZE = 500;
      const out: Memory[] = [];
      const stmt = db.prepare(
        `SELECT ${MEMORY_COLUMNS}
         FROM memories m
         WHERE m.id IN (SELECT value FROM json_each(?))`,
      );
      for (let offset = 0; offset < uniqueIds.length; offset += CHUNK_SIZE) {
        const chunk = uniqueIds.slice(offset, offset + CHUNK_SIZE);
        const rows = stmt.all(JSON.stringify(chunk)) as SqlRow[];
        for (const row of rows) {
          out.push(mapMemoryRow(row));
        }
      }
      return out;
    });
  }

  async findMemoryByHash(
    scene: string,
    contentHash: string,
  ): Promise<Memory | null> {
    return this.runReadWithRestoreGuard((db) => {
      const row = db
        .prepare(
          `SELECT ${MEMORY_COLUMNS} FROM memories m WHERE m.scene_key = ? AND m.content_hash = ? ORDER BY m.row_id ASC LIMIT 1`,
        )
        .get(canonicalizeScene(scene), contentHash) as SqlRow | undefined;
      return row ? mapMemoryRow(row) : null;
    });
  }

  async findMemoriesByHashes(
    pairs: readonly { scene: string; contentHash: string }[],
  ): Promise<Memory[]> {
    return this.runReadWithRestoreGuard((db) => {
      if (pairs.length === 0) {
        return [];
      }
      const wantedKeys = new Set<string>();
      const uniqueHashes = new Set<string>();
      for (const pair of pairs) {
        wantedKeys.add(`${canonicalizeScene(pair.scene)}\u0000${pair.contentHash}`);
        uniqueHashes.add(pair.contentHash);
      }

      const hashList = Array.from(uniqueHashes);
      const CHUNK_SIZE = 500;
      const out: Memory[] = [];
      const stmt = db.prepare(
        `SELECT ${MEMORY_COLUMNS}
         FROM memories m
         WHERE m.content_hash IN (SELECT value FROM json_each(?))`,
      );
      for (let offset = 0; offset < hashList.length; offset += CHUNK_SIZE) {
        const chunk = hashList.slice(offset, offset + CHUNK_SIZE);
        const rows = stmt.all(JSON.stringify(chunk)) as SqlRow[];
        for (const row of rows) {
          const mem = mapMemoryRow(row);
          if (wantedKeys.has(`${canonicalizeScene(mem.scene)}\u0000${mem.content_hash}`)) {
            out.push(mem);
          }
        }
      }
      return out;
    });
  }

  async listDistinctScenes(): Promise<string[]> {
    return this.runReadWithRestoreGuard((db) => {
      const rows = db
        .prepare(
          "SELECT scene FROM memories GROUP BY scene ORDER BY MIN(row_id) ASC",
        )
        .all() as SqlRow[];
      return rows.map((row) => String(row.scene));
    });
  }

  async resolveCanonicalScene(scene: string): Promise<string | null> {
    return this.runReadWithRestoreGuard((db) => {
      const row = db
        .prepare(
          "SELECT scene FROM memories WHERE scene_key = ? ORDER BY row_id ASC LIMIT 1",
        )
        .get(canonicalizeScene(scene)) as SqlRow | undefined;
      return row ? String(row.scene) : null;
    });
  }

  async searchMemories(
    query: SearchMemoriesQuery,
  ): Promise<MemorySearchResult[]> {
    return this.runReadWithRestoreGuard((db) => {
      const trimmedQuery = query.query.trim();
      if (trimmedQuery.length === 0 || query.limit <= 0) {
        return [];
      }

      const filter = buildMemoryFilterClause({
        allowedScenes: query.allowedScenes,
        scene: query.scene,
        type: query.type,
        device: query.device,
        includeSuperseded: query.includeSuperseded,
      });
      if (filter.impossible) {
        return [];
      }

      const tier = buildSceneTierExpression(query.currentScene, "m");
      const queryTokens = extractSearchTokens(trimmedQuery);
      const ftsQuery = buildFtsMatchQuery(trimmedQuery);

      if (ftsQuery !== null) {
        if (queryTokens.length > MAX_SQL_TOKEN_BRANCHES) {
          const { metaQuery, chunkQueries } = buildChunkedMultiTokenFtsQueries({
            memoryColumns: MEMORY_COLUMNS,
            ftsQuery,
            queryTokens,
            tier,
            filter,
          });
          const metaRows = db
            .prepare(metaQuery.sql)
            .all(...metaQuery.params) as SqlRow[];
          if (metaRows.length > 0) {
            const chunkRowLists = chunkQueries.map(
              (q) => db.prepare(q.sql).all(...q.params) as SqlRow[],
            );
            return rankChunkedSearchRows(metaRows, chunkRowLists, query.limit);
          }
        } else {
          let rows: SqlRow[];
          if (queryTokens.length >= 2) {
            const built = buildMultiTokenFtsSearchQuery({
              memoryColumns: MEMORY_COLUMNS,
              ftsQuery,
              queryTokens,
              tier,
              filter,
              limit: query.limit,
            });
            rows = db.prepare(built.sql).all(...built.params) as SqlRow[];
          } else {
            const whereClause = filter.sql
              ? `memories_fts MATCH ? AND ${filter.sql}`
              : "memories_fts MATCH ?";
            const sql = `
              SELECT
                ${MEMORY_COLUMNS},
                (${tier.sql}) AS scene_tier,
                (MAX(0.0, -bm25(memories_fts)) + (m.priority / 100.0)) AS score
              FROM memories_fts
              JOIN memories m ON m.row_id = memories_fts.rowid
              WHERE ${whereClause}
              ORDER BY scene_tier ASC, score DESC, m.created_at DESC, m.id ASC
              LIMIT ?
            `;
            const params: SqlParam[] = [
              ...tier.params,
              ftsQuery,
              ...filter.params,
              query.limit,
            ];
            rows = db.prepare(sql).all(...params) as SqlRow[];
          }

          if (rows.length > 0) {
            return rankSearchRows(rows, queryTokens, query.limit);
          }
        }
      }

      return this.searchMemoriesFallback(
        db,
        trimmedQuery,
        filter,
        tier,
        query.limit,
      );
    });
  }

  private searchMemoriesFallback(
    db: DatabaseSync,
    trimmedQuery: string,
    filter: { sql: string; params: SqlParam[] },
    tier: { sql: string; params: SqlParam[] },
    limit: number,
  ): MemorySearchResult[] {
    const instrCondition = "INSTR(m.content_normalized, ?) > 0";
    const whereClause = filter.sql
      ? `${instrCondition} AND ${filter.sql}`
      : instrCondition;

    const sql = `
      SELECT
        ${MEMORY_COLUMNS},
        (${tier.sql}) AS scene_tier,
        (m.priority / 100.0) AS score
      FROM memories m
      WHERE ${whereClause}
      ORDER BY scene_tier ASC, score DESC, m.created_at DESC, m.id ASC
      LIMIT ?
    `;

    const params: SqlParam[] = [
      ...tier.params,
      trimmedQuery.toLowerCase(),
      ...filter.params,
      limit,
    ];

    const rows = db.prepare(sql).all(...params) as SqlRow[];
    return rows.map((row) => ({
      memory: mapMemoryRow(row),
      score: Number(row.score),
    }));
  }

  async listMemories(query: ListMemoriesQuery): Promise<ListMemoriesResult> {
    return this.runReadWithRestoreGuard((db) => {
      const filter = buildMemoryFilterClause({
        allowedScenes: query.allowedScenes,
        scene: query.scene,
        type: query.type,
        device: query.device,
        normalizedContains: query.normalizedContains,
        includeSuperseded: query.includeSuperseded,
      });
      if (filter.impossible) {
        return { items: [], total: 0 };
      }

      const whereSql = filter.sql ? `WHERE ${filter.sql}` : "";
      const countRow = db
        .prepare(`SELECT COUNT(*) AS total FROM memories m ${whereSql}`)
        .get(...filter.params) as SqlRow;

      const rows = db
        .prepare(
          `SELECT ${MEMORY_COLUMNS}
           FROM memories m
           ${whereSql}
           ORDER BY m.created_at DESC, m.id ASC
           LIMIT ? OFFSET ?`,
        )
        .all(...filter.params, query.limit, query.offset) as SqlRow[];

      return {
        items: rows.map(mapMemoryRow),
        total: Number(countRow.total),
      };
    });
  }

  async updateMemory(
    id: string,
    patch: UpdateMemoryRecord,
  ): Promise<Memory | null> {
    if (typeof patch.superseded_by === "string" && patch.superseded_by === id) {
      throw new InvalidSupersedeError("A memory cannot supersede itself");
    }

    const db = this.requireDb();
    let existingScene = "";
    let existingHash = "";
    try {
      return await this.runImmediateTxWithBusyRetry(db, (txDb) => {
        this.assertNoActiveRestoreInTx(txDb);
        const existingRow = txDb
          .prepare(`SELECT ${MEMORY_COLUMNS} FROM memories m WHERE m.id = ?`)
          .get(id) as SqlRow | undefined;
        if (!existingRow) {
          return null;
        }
        const existing = mapMemoryRow(existingRow);
        existingScene = existing.scene;
        existingHash = existing.content_hash;

        if (
          patch.expected_scene_key !== undefined &&
          canonicalizeScene(existing.scene) !== patch.expected_scene_key
        ) {
          return null;
        }

        // Enforce Q3 `(scene_key, content_hash)` uniqueness atomically inside the write
        // transaction so concurrent moves to case-variant scenes (e.g. `Work` vs `work`)
        // can never create duplicate Q3 keys.
        if (patch.scene !== undefined || patch.content !== undefined) {
          const nextScene = patch.scene ?? existing.scene;
          const nextSceneKey = canonicalizeScene(nextScene);
          const nextHash = patch.content_hash ?? existing.content_hash;
          const dupRow = txDb
            .prepare(
              `SELECT id FROM memories
               WHERE scene_key = ? AND content_hash = ? AND id <> ?
               LIMIT 1`,
            )
            .get(nextSceneKey, nextHash, id) as SqlRow | undefined;
          if (dupRow) {
            throw new DuplicateMemoryError(nextScene, nextHash);
          }
        }

        const assignments: string[] = [];
        const params: SqlParam[] = [];

        if (patch.content !== undefined) {
          assignments.push(
            "content = ?",
            "content_normalized = ?",
            "content_hash = ?",
          );
          params.push(
            patch.content,
            patch.content_normalized,
            patch.content_hash,
          );
        }
        if (patch.type !== undefined) {
          assignments.push("type = ?");
          params.push(patch.type);
        }
        if (patch.scene !== undefined) {
          assignments.push("scene = ?", "scene_key = ?");
          params.push(patch.scene, canonicalizeScene(patch.scene));
        }
        if (patch.priority !== undefined) {
          assignments.push("priority = ?");
          params.push(patch.priority);
        }
        if (patch.superseded_by !== undefined) {
          assignments.push("superseded_by = ?");
          params.push(patch.superseded_by);
        }

        assignments.push("updated_at = ?");
        params.push(patch.updated_at);

        if (typeof patch.superseded_by === "string") {
          // Enforce replacement activity AND optional scene scope atomically inside the write
          // transaction so concurrent scene moves or updates can never bypass checks or create cycles.
          const targetScenePredicate =
            patch.expected_superseded_by_scene_key !== undefined
              ? "AND target.scene_key = ?"
              : "";
          const targetSceneArgs: SqlParam[] =
            patch.expected_superseded_by_scene_key !== undefined
              ? [patch.expected_superseded_by_scene_key]
              : [];
          const info = txDb
            .prepare(
              `UPDATE memories
               SET ${assignments.join(", ")}
               WHERE id = ?
                 AND EXISTS (
                   SELECT 1 FROM memories target
                   WHERE target.id = ?
                     AND target.id <> memories.id
                     AND target.superseded_by IS NULL
                     ${targetScenePredicate}
                 )`,
            )
            .run(...params, id, patch.superseded_by, ...targetSceneArgs);

          if (Number(info.changes) === 0) {
            const targetRow = txDb
              .prepare(
                "SELECT id, scene_key, superseded_by FROM memories WHERE id = ?",
              )
              .get(patch.superseded_by) as SqlRow | undefined;
            if (
              !targetRow ||
              (patch.expected_superseded_by_scene_key !== undefined &&
                String(targetRow.scene_key) !==
                  patch.expected_superseded_by_scene_key)
            ) {
              throw new MemoryNotFoundError();
            }
            throw new InvalidSupersedeError(
              "Replacement memory is already superseded and cannot supersede another memory",
            );
          }
        } else {
          txDb
            .prepare(`UPDATE memories SET ${assignments.join(", ")} WHERE id = ?`)
            .run(...params, id);
        }

        const updatedRow = txDb
          .prepare(`SELECT ${MEMORY_COLUMNS} FROM memories m WHERE m.id = ?`)
          .get(id) as SqlRow | undefined;
        return updatedRow ? mapMemoryRow(updatedRow) : null;
      });
    } catch (err) {
      if (err instanceof DuplicateMemoryError) {
        throw err;
      }
      if (isDuplicateMemoryConstraintError(err)) {
        const targetScene = patch.scene ?? existingScene;
        const targetHash = patch.content_hash ?? existingHash;
        throw new DuplicateMemoryError(targetScene, targetHash);
      }
      throw err;
    }
  }

  async deleteMemory(
    id: string,
    options?: DeleteMemoryOptions,
  ): Promise<boolean> {
    const db = this.requireDb();
    return this.runImmediateTxWithBusyRetry(db, (txDb) => {
      this.assertNoActiveRestoreInTx(txDb);
      if (options?.expectedSceneKey !== undefined) {
        const existingRow = txDb
          .prepare("SELECT scene_key FROM memories WHERE id = ?")
          .get(id) as SqlRow | undefined;
        if (
          !existingRow ||
          String(existingRow.scene_key) !== options.expectedSceneKey
        ) {
          return false;
        }
      }
      // Relink any memories that pointed to the deleted record onto its own replacement
      // (so deleting B in A -> B -> C relinks A -> C; deleting head C restores A/B to NULL).
      txDb
        .prepare(
          `UPDATE memories
           SET superseded_by = CASE
             WHEN (SELECT superseded_by FROM memories WHERE id = ?) = id THEN NULL
             ELSE (SELECT superseded_by FROM memories WHERE id = ?)
           END
           WHERE superseded_by = ?`,
        )
        .run(id, id, id);
      const info = txDb.prepare("DELETE FROM memories WHERE id = ?").run(id);
      return Number(info.changes) > 0;
    });
  }

  async clearMemories(scene?: string): Promise<number> {
    const db = this.requireDb();
    return this.runImmediateTxWithBusyRetry(db, (txDb) => {
      this.assertNoActiveRestoreInTx(txDb);
      if (scene === undefined) {
        const info = txDb.prepare("DELETE FROM memories").run();
        return Number(info.changes);
      }
      const targetKey = canonicalizeScene(scene);
      txDb
        .prepare(RELINK_SUPERSEDED_BEFORE_SCENE_CLEAR_SQL)
        .run(targetKey, targetKey, targetKey, targetKey, targetKey);
      const info = txDb
        .prepare("DELETE FROM memories WHERE scene_key = ?")
        .run(targetKey);
      return Number(info.changes);
    });
  }

  async getMemoryStats(allowedScenes: readonly string[]): Promise<MemoryStats> {
    return this.runReadWithRestoreGuard((db) => {
      const filter = buildMemoryFilterClause({ allowedScenes });
      if (filter.impossible) {
        return { total: 0, byScene: {}, byDevice: {} };
      }

      const whereSql = filter.sql ? `WHERE ${filter.sql}` : "";
      const sceneRows = db
        .prepare(
          `SELECT m.scene AS scene, COUNT(*) AS count
           FROM memories m
           ${whereSql}
           GROUP BY m.scene`,
        )
        .all(...filter.params) as SqlRow[];

      const byScene: Record<string, number> = {};
      let total = 0;
      for (const row of sceneRows) {
        const count = Number(row.count);
        Object.defineProperty(byScene, String(row.scene), {
          value: count,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        total += count;
      }

      const deviceWhereSql = filter.sql
        ? `WHERE ${filter.sql} AND m.device IS NOT NULL`
        : "WHERE m.device IS NOT NULL";
      const deviceRows = db
        .prepare(
          `SELECT m.device AS device, COUNT(*) AS count
           FROM memories m
           ${deviceWhereSql}
           GROUP BY m.device`,
        )
        .all(...filter.params) as SqlRow[];

      const byDevice: Record<string, number> = {};
      for (const row of deviceRows) {
        Object.defineProperty(byDevice, String(row.device), {
          value: Number(row.count),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }

      return { total, byScene, byDevice };
    });
  }

  async createToken(record: CreateDeviceTokenRecord): Promise<DeviceToken> {
    const db = this.requireDb();
    return this.runImmediateTxWithBusyRetry(db, (txDb) => {
      txDb
        .prepare(
          `INSERT INTO device_tokens (
            id, name, token_hash, allowed_scenes, permissions,
            expires_at, revoked_at, last_used_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          record.name,
          record.token_hash,
          JSON.stringify(record.allowed_scenes),
          record.permissions,
          record.expires_at,
          record.revoked_at,
          record.last_used_at,
          record.created_at,
        );
      return {
        ...record,
        allowed_scenes: [...record.allowed_scenes],
      };
    });
  }

  async getTokenById(id: string): Promise<DeviceToken | null> {
    const db = this.requireDb();
    const row = db
      .prepare(`SELECT ${TOKEN_COLUMNS} FROM device_tokens WHERE id = ?`)
      .get(id) as SqlRow | undefined;
    return row ? mapTokenRow(row) : null;
  }

  async getTokenByHash(tokenHash: string): Promise<DeviceToken | null> {
    const db = this.requireDb();
    const row = db
      .prepare(`SELECT ${TOKEN_COLUMNS} FROM device_tokens WHERE token_hash = ?`)
      .get(tokenHash) as SqlRow | undefined;
    return row ? mapTokenRow(row) : null;
  }

  async listTokens(): Promise<DeviceToken[]> {
    const db = this.requireDb();
    const rows = db
      .prepare(
        `SELECT ${TOKEN_COLUMNS} FROM device_tokens ORDER BY created_at DESC, id ASC`,
      )
      .all() as SqlRow[];
    return rows.map(mapTokenRow);
  }

  async revokeToken(id: string, revokedAt: string): Promise<boolean> {
    const db = this.requireDb();
    return this.runImmediateTxWithBusyRetry(db, (txDb) => {
      const info = txDb
        .prepare(
          "UPDATE device_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
        )
        .run(revokedAt, id);
      // Immediately terminate every web session linked to this token.
      txDb.prepare("DELETE FROM web_sessions WHERE token_id = ?").run(id);
      return Number(info.changes) > 0;
    });
  }

  async touchTokenLastUsed(id: string, usedAt: string): Promise<void> {
    const db = this.requireDb();
    await this.runImmediateTxWithBusyRetry(db, (txDb) => {
      txDb
        .prepare("UPDATE device_tokens SET last_used_at = ? WHERE id = ?")
        .run(usedAt, id);
    });
  }

  async createWebSession(record: CreateWebSessionRecord): Promise<WebSession> {
    const db = this.requireDb();
    return this.runImmediateTxWithBusyRetry(db, (txDb) => {
      txDb
        .prepare(
          `INSERT INTO web_sessions (
            id, session_hash, token_id, expires_at, created_at
          ) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          record.session_hash,
          record.token_id,
          record.expires_at,
          record.created_at,
        );
      return { ...record };
    });
  }

  async getWebSessionByHash(sessionHash: string): Promise<WebSession | null> {
    const db = this.requireDb();
    const row = db
      .prepare(
        `SELECT ${WEB_SESSION_COLUMNS} FROM web_sessions WHERE session_hash = ?`,
      )
      .get(sessionHash) as SqlRow | undefined;
    return row ? mapWebSessionRow(row) : null;
  }

  async deleteWebSessionByHash(sessionHash: string): Promise<boolean> {
    const db = this.requireDb();
    return this.runImmediateTxWithBusyRetry(db, (txDb) => {
      const info = txDb
        .prepare("DELETE FROM web_sessions WHERE session_hash = ?")
        .run(sessionHash);
      return Number(info.changes) > 0;
    });
  }

  async deleteWebSessionsByTokenId(tokenId: string): Promise<number> {
    const db = this.requireDb();
    return this.runImmediateTxWithBusyRetry(db, (txDb) => {
      const info = txDb
        .prepare("DELETE FROM web_sessions WHERE token_id = ?")
        .run(tokenId);
      return Number(info.changes);
    });
  }

  async deleteExpiredWebSessions(nowIso: string): Promise<number> {
    const db = this.requireDb();
    return this.runImmediateTxWithBusyRetry(db, (txDb) => {
      const info = txDb
        .prepare("DELETE FROM web_sessions WHERE expires_at <= ?")
        .run(nowIso);
      return Number(info.changes);
    });
  }

  async getActiveRestoreSession(): Promise<ActiveRestoreSessionInfo | null> {
    const db = this.requireDb();
    db.exec("BEGIN DEFERRED");
    try {
      const row = db
        .prepare(
          `SELECT ${RESTORE_SESSION_COLUMNS}
           FROM restore_sessions
           WHERE status = 'in_progress'
           LIMIT 1`,
        )
        .get() as SqlRow | undefined;
      if (!row) {
        db.exec("COMMIT");
        return null;
      }
      const countRow = db
        .prepare("SELECT COUNT(*) AS total FROM memories")
        .get() as SqlRow;
      db.exec("COMMIT");
      return {
        session: mapRestoreSessionRow(row),
        currentMemoryCount: Number(countRow.total ?? 0),
      };
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    }
  }

  async startOrResumeRestoreSession(
    input: StartOrResumeRestoreInput,
  ): Promise<StartOrResumeRestoreResult> {
    const db = this.requireDb();
    return this.runImmediateTxWithBusyRetry(db, (txDb) => {
      const activeRow = txDb
        .prepare(
          `SELECT ${RESTORE_SESSION_COLUMNS}
           FROM restore_sessions
           WHERE status = 'in_progress'
           LIMIT 1`,
        )
        .get() as SqlRow | undefined;
      const countRow = txDb
        .prepare("SELECT COUNT(*) AS total FROM memories")
        .get() as SqlRow;
      const currentMemoryCount = Number(countRow.total ?? 0);

      if (activeRow) {
        let existing = mapRestoreSessionRow(activeRow);
        if (existing.file_fingerprint !== input.file_fingerprint) {
          throw new RestoreConflictError(
            "RESTORE_IN_PROGRESS_DIFFERENT_FILE",
            `Another restore session (${existing.id}) is already in progress for a different file. Resume with the same file or abort that session first.`,
          );
        }
        // Validate against the persisted session scope (including `null` = full store)
        // BEFORE mutating anything on the session.
        if (input.source_scope_scene_specified) {
          assertRestoreScopeMatches(
            existing.source_scope_scene,
            input.source_scope_scene,
          );
        }
        // Persist upgraded source-verification requirement when added on resume/finalize
        // (never downgrade 1 -> 0 and NEVER alter `source_scope_scene`).
        if (input.require_source_check && !existing.require_source_check) {
          txDb
            .prepare(
              `UPDATE restore_sessions
               SET require_source_check = 1,
                   updated_at = ?
               WHERE id = ? AND status = 'in_progress' AND require_source_check = 0`,
            )
            .run(input.now_iso, existing.id);
          const upgradedRow = txDb
            .prepare(
              `SELECT ${RESTORE_SESSION_COLUMNS} FROM restore_sessions WHERE id = ?`,
            )
            .get(existing.id) as SqlRow | undefined;
          if (upgradedRow) {
            existing = mapRestoreSessionRow(upgradedRow);
          }
        }
        return {
          session: existing,
          resumed: true,
          currentMemoryCount,
        };
      }

      if (currentMemoryCount > 0) {
        throw new RestoreTargetNotEmptyError();
      }

      txDb
        .prepare(
          `INSERT INTO restore_sessions (
            id, file_fingerprint, status, batch_size, max_batch_bytes,
            total_items, total_batches, next_batch_index,
            expected_active_count, expected_links_count, expected_manifest_hash,
            require_source_check, source_scope_scene,
            started_at, updated_at, finished_at
          ) VALUES (?, ?, 'in_progress', ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          input.id,
          input.file_fingerprint,
          input.batch_size,
          input.max_batch_bytes,
          input.total_items,
          input.total_batches,
          input.expected_active_count,
          input.expected_links_count,
          input.expected_manifest_hash,
          input.require_source_check ? 1 : 0,
          input.source_scope_scene,
          input.now_iso,
          input.now_iso,
        );

      const createdRow = txDb
        .prepare(
          `SELECT ${RESTORE_SESSION_COLUMNS} FROM restore_sessions WHERE id = ?`,
        )
        .get(input.id) as SqlRow;

      return {
        session: mapRestoreSessionRow(createdRow),
        resumed: false,
        currentMemoryCount: 0,
      };
    });
  }

  async applyRestoreChunk(
    input: ApplyRestoreChunkInput,
  ): Promise<ApplyRestoreChunkResult> {
    const db = this.requireDb();
    return this.runImmediateTxWithBusyRetry(db, (txDb) => {
      const sessionRow = txDb
        .prepare(
          `SELECT ${RESTORE_SESSION_COLUMNS}
           FROM restore_sessions
           WHERE id = ? AND file_fingerprint = ? AND status = 'in_progress'
           LIMIT 1`,
        )
        .get(input.session_id, input.file_fingerprint) as SqlRow | undefined;
      if (!sessionRow) {
        throw new RestoreConflictError(
          "RESTORE_SESSION_NOT_ACTIVE",
          "Restore session is not active or does not match the provided file_fingerprint",
        );
      }

      const session = mapRestoreSessionRow(sessionRow);
      if (
        input.batch_index < 0 ||
        input.batch_index >= session.total_batches
      ) {
        throw new RestoreConflictError(
          "RESTORE_BATCH_OUT_OF_ORDER",
          `Restore batch_index ${input.batch_index} is out of valid range 0..${session.total_batches - 1}`,
        );
      }

      if (input.batch_index < session.next_batch_index) {
        return {
          status: "already_applied",
          imported: 0,
          skipped: input.records.length,
          next_batch_index: session.next_batch_index,
          total_batches: session.total_batches,
        };
      }

      if (input.batch_index > session.next_batch_index) {
        throw new RestoreConflictError(
          "RESTORE_BATCH_OUT_OF_ORDER",
          `Expected restore batch_index ${session.next_batch_index}, received ${input.batch_index}`,
        );
      }

      // Look up any superseded_target hashes from prior committed chunks inside the same write tx.
      const externalHashes = new Set<string>();
      for (const r of input.records) {
        if (r.superseded_target !== null) {
          externalHashes.add(r.superseded_target.content_hash);
        }
      }
      const priorDbTargets: Memory[] = [];
      if (externalHashes.size > 0) {
        const hashList = Array.from(externalHashes);
        const stmt = txDb.prepare(
          `SELECT ${MEMORY_COLUMNS}
           FROM memories m
           WHERE m.content_hash IN (SELECT value FROM json_each(?))`,
        );
        for (let offset = 0; offset < hashList.length; offset += 500) {
          const rows = stmt.all(
            JSON.stringify(hashList.slice(offset, offset + 500)),
          ) as SqlRow[];
          for (const row of rows) {
            priorDbTargets.push(mapMemoryRow(row));
          }
        }
      }

      const resolvedRecords = resolveChunkSupersededTargets(
        input.records,
        priorDbTargets,
      );

      const insertStmt = txDb.prepare(
        `INSERT OR IGNORE INTO memories (
          id, content, type, scene, scene_key, priority, device, client,
          content_normalized, content_hash, superseded_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let imported = 0;
      let skipped = 0;
      for (const record of resolvedRecords) {
        const info = insertStmt.run(
          record.id,
          record.content,
          record.type,
          record.scene,
          canonicalizeScene(record.scene),
          record.priority,
          record.device,
          record.client,
          record.content_normalized,
          record.content_hash,
          record.superseded_by ?? null,
          record.created_at,
          record.updated_at,
        );
        if (Number(info.changes) > 0) {
          imported++;
        } else {
          skipped++;
        }
      }

      const updateInfo = txDb
        .prepare(
          `UPDATE restore_sessions
           SET next_batch_index = next_batch_index + 1, updated_at = ?
           WHERE id = ?
             AND file_fingerprint = ?
             AND status = 'in_progress'
             AND next_batch_index = ?
             AND next_batch_index < total_batches`,
        )
        .run(
          input.now_iso,
          input.session_id,
          input.file_fingerprint,
          input.batch_index,
        );
      if (Number(updateInfo.changes) === 0) {
        throw new RestoreConflictError(
          "RESTORE_SESSION_NOT_ACTIVE",
          "Restore session state changed concurrently while applying chunk",
        );
      }

      return {
        status: "applied",
        imported,
        skipped,
        next_batch_index: input.batch_index + 1,
        total_batches: session.total_batches,
      };
    });
  }

  async readRestoreSnapshot(
    sessionId: string,
  ): Promise<RestoreSnapshotResult | null> {
    const db = this.requireDb();
    db.exec("BEGIN DEFERRED");
    try {
      const sessionRow = db
        .prepare(
          `SELECT ${RESTORE_SESSION_COLUMNS}
           FROM restore_sessions
           WHERE id = ? AND status = 'in_progress'
           LIMIT 1`,
        )
        .get(sessionId) as SqlRow | undefined;
      if (!sessionRow) {
        db.exec("COMMIT");
        return null;
      }
      const rows = db
        .prepare(
          `SELECT ${MEMORY_COLUMNS}
           FROM memories m
           ORDER BY m.created_at DESC, m.id ASC`,
        )
        .all() as SqlRow[];
      db.exec("COMMIT");
      return {
        session: mapRestoreSessionRow(sessionRow),
        memories: rows.map(mapMemoryRow),
      };
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    }
  }

  async completeRestoreSession(
    sessionId: string,
    finishedAt: string,
    options?: { allowWhenSourceCheckRequired?: boolean },
  ): Promise<boolean> {
    const db = this.requireDb();
    const allowFlag = options?.allowWhenSourceCheckRequired ? 1 : 0;
    return this.runImmediateTxWithBusyRetry(db, (txDb) => {
      const info = txDb
        .prepare(
          `UPDATE restore_sessions
           SET status = 'completed', finished_at = ?, updated_at = ?
           WHERE id = ?
             AND status = 'in_progress'
             AND next_batch_index = total_batches
             AND (SELECT COUNT(*) FROM memories) = total_items
             AND (? = 1 OR require_source_check = 0)`,
        )
        .run(finishedAt, finishedAt, sessionId, allowFlag);
      return Number(info.changes) > 0;
    });
  }

  async abortRestoreSession(
    sessionId: string,
    finishedAt: string,
  ): Promise<boolean> {
    const db = this.requireDb();
    return this.runImmediateTxWithBusyRetry(db, (txDb) => {
      txDb
        .prepare(
          `DELETE FROM memories
           WHERE EXISTS (
             SELECT 1 FROM restore_sessions
             WHERE id = ? AND status = 'in_progress'
           )`,
        )
        .run(sessionId);
      const info = txDb
        .prepare(
          `UPDATE restore_sessions
           SET status = 'aborted', finished_at = ?, updated_at = ?
           WHERE id = ? AND status = 'in_progress'`,
        )
        .run(finishedAt, finishedAt, sessionId);
      return Number(info.changes) > 0;
    });
  }

  async readMergeLookupSnapshot(
    input: MergeLookupInput,
  ): Promise<MergeLookupSnapshot> {
    return this.runReadWithRestoreGuard((db) => {
      const versionRow = db
        .prepare(MEMORIES_VERSION_SELECT_SQL)
        .get() as SqlRow | undefined;
      const memoriesVersion = Number(versionRow?.version ?? 0);

      const sceneRows = db
        .prepare("SELECT scene FROM memories GROUP BY scene ORDER BY MIN(row_id) ASC")
        .all() as SqlRow[];
      const distinctScenes = sceneRows.map((r) => String(r.scene));

      const matchedByHash: MergeDbMemoryMatch[] = [];
      if (input.contentHashes.length > 0) {
        const uniqueHashes = Array.from(new Set(input.contentHashes));
        const stmt = db.prepare(
          `SELECT ${MERGE_MATCH_SELECT_COLUMNS}
           FROM memories m
           LEFT JOIN memories t ON m.superseded_by = t.id
           WHERE m.content_hash IN (SELECT value FROM json_each(?))`,
        );
        for (let offset = 0; offset < uniqueHashes.length; offset += 500) {
          const slice = uniqueHashes.slice(offset, offset + 500);
          const rows = stmt.all(JSON.stringify(slice)) as SqlRow[];
          for (const row of rows) {
            matchedByHash.push(mapMergeDbMemoryMatchRow(row));
          }
        }
      }

      const externalById: MergeDbMemoryMatch[] = [];
      if (input.externalIds.length > 0) {
        const uniqueIds = Array.from(new Set(input.externalIds));
        const stmt = db.prepare(
          `SELECT ${MERGE_MATCH_SELECT_COLUMNS}
           FROM memories m
           LEFT JOIN memories t ON m.superseded_by = t.id
           WHERE m.id IN (SELECT value FROM json_each(?))`,
        );
        for (let offset = 0; offset < uniqueIds.length; offset += 500) {
          const slice = uniqueIds.slice(offset, offset + 500);
          const rows = stmt.all(JSON.stringify(slice)) as SqlRow[];
          for (const row of rows) {
            externalById.push(mapMergeDbMemoryMatchRow(row));
          }
        }
      }

      return {
        memoriesVersion,
        distinctScenes,
        matchedByHash,
        externalById,
      };
    });
  }

  async publishMergeRecordsAtomic(
    input: PublishMergeRecordsInput,
  ): Promise<PublishMergeRecordsResult> {
    if (input.records.length === 0) {
      return { imported: 0, versionAfter: input.expectedVersion };
    }

    const db = this.requireDb();
    return this.runImmediateTxWithBusyRetry(db, (txDb) => {
      this.assertNoActiveRestoreInTx(txDb);

      const verRow = txDb
        .prepare(MEMORIES_VERSION_SELECT_SQL)
        .get() as SqlRow | undefined;
      const actualVersion = Number(verRow?.version ?? 0);
      if (actualVersion !== input.expectedVersion) {
        throw new MergeConflictRetryError();
      }

      // Plain INSERT (never OR IGNORE): any unexpected duplicate or constraint anomaly aborts
      // the entire BEGIN IMMEDIATE transaction with 0 partial rows committed.
      const insertStmt = txDb.prepare(
        `INSERT INTO memories (
          id, content, type, scene, scene_key, priority, device, client,
          content_normalized, content_hash, superseded_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of input.records) {
        insertStmt.run(
          r.id,
          r.content,
          r.type,
          r.scene,
          canonicalizeScene(r.scene),
          r.priority,
          r.device,
          r.client,
          r.content_normalized,
          r.content_hash,
          r.superseded_by ?? null,
          r.created_at,
          r.updated_at,
        );
      }

      const afterVerRow = txDb
        .prepare(MEMORIES_VERSION_SELECT_SQL)
        .get() as SqlRow | undefined;
      const versionAfter = Number(afterVerRow?.version ?? 0);
      if (versionAfter !== actualVersion + input.records.length) {
        throw new MergeStagingIncompleteError(
          `Expected ${input.records.length} published merge rows, but version advanced by ${versionAfter - actualVersion}`,
        );
      }

      return { imported: input.records.length, versionAfter };
    });
  }
}
