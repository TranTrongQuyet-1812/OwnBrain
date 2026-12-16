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
  NO_ACTIVE_RESTORE_PREDICATE,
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

const MEMORY_RETURNING_COLUMNS =
  "id, content, type, scene, priority, device, client, content_normalized, content_hash, superseded_by, created_at, updated_at";

const TOKEN_COLUMNS =
  "id, name, token_hash, allowed_scenes, permissions, expires_at, revoked_at, last_used_at, created_at";

const WEB_SESSION_COLUMNS =
  "id, session_hash, token_id, expires_at, created_at";

/**
 * Structural subset of Cloudflare Workers `D1Database` so `D1Adapter` stays
 * runtime-agnostic and compiles cleanly in both Node and Workers TypeScript builds.
 */
export interface D1MetaLike {
  changes?: number;
}

export interface D1ResultLike<T = SqlRow> {
  results: T[];
  success: boolean;
  meta?: D1MetaLike;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = SqlRow>(): Promise<T | null>;
  all<T = SqlRow>(): Promise<D1ResultLike<T>>;
  run(): Promise<D1ResultLike<unknown>>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = SqlRow>(
    statements: D1PreparedStatementLike[],
  ): Promise<D1ResultLike<T>[]>;
}

/**
 * Cloudflare D1 implementation of `StorageAdapter`.
 * Shares the exact same SQL schema, FTS5 triggers, dual-pool multi-token ranking,
 * single-parameter `json_each(?)` scene scope (supporting 100 scenes within D1's
 * 100-parameter limit), and `INSTR(...)` substring search (avoiding D1's 50-byte LIKE limit).
 */
export class D1Adapter implements StorageAdapter {
  readonly driver = "d1" as const;
  private readonly db: D1DatabaseLike;

  constructor(db: D1DatabaseLike) {
    this.db = db;
  }

  async init(): Promise<void> {
    // Execute all DDL statements + a distinct scene_key audit in a single D1 batch() call
    // (0 extra queries on a clean or already-canonical DB under D1's 50-query free-tier limit).
    const statements = [
      ...SCHEMA_STATEMENTS.map((statement) => this.db.prepare(statement)),
      this.db.prepare("SELECT DISTINCT scene, scene_key FROM memories"),
    ];
    const batchResults = await this.db.batch(statements);
    const sceneRows = batchResults[batchResults.length - 1]?.results ?? [];

    // SQLite's LOWER() in migrations/0004 only lowercases ASCII (e.g. 'Dự Án' -> 'dự Án').
    // Backfill any mismatched Unicode scene_key in one extra batch() call.
    const updates = new Map<string, string>();
    for (const row of sceneRows) {
      const scene = String(row.scene ?? "");
      const storedKey = String(row.scene_key ?? "");
      const expectedKey = canonicalizeScene(scene);
      if (storedKey !== expectedKey) {
        updates.set(scene, expectedKey);
      }
    }

    if (updates.size > 0) {
      await this.db.batch(
        Array.from(updates.entries(), ([scene, sceneKey]) =>
          this.db
            .prepare("UPDATE memories SET scene_key = ? WHERE scene = ?")
            .bind(sceneKey, scene),
        ),
      );
    }
  }

  async close(): Promise<void> {
    // D1 binding lifecycle is managed by the Cloudflare Workers runtime.
  }

  private throwIfRestoreActive(lockRes: D1ResultLike<SqlRow> | undefined): void {
    const active = lockRes?.results[0];
    if (active) {
      throw new RestoreInProgressError(undefined, String(active.id));
    }
  }

  async createMemory(record: CreateMemoryRecord): Promise<Memory> {
    const supersededBy = record.superseded_by ?? null;
    try {
      const [lockRes] = await this.db.batch<SqlRow>([
        this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
        this.db
          .prepare(
            `INSERT INTO memories (
              id, content, type, scene, scene_key, priority, device, client,
              content_normalized, content_hash, superseded_by, created_at, updated_at
            )
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            WHERE ${NO_ACTIVE_RESTORE_PREDICATE}`,
          )
          .bind(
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
          ),
      ]);
      this.throwIfRestoreActive(lockRes);
    } catch (err) {
      if (isDuplicateMemoryConstraintError(err)) {
        throw new DuplicateMemoryError(record.scene, record.content_hash);
      }
      throw err;
    }
    return { ...record, superseded_by: supersededBy };
  }

  async rememberMemoryAtomic(
    input: RememberMemoryAtomicInput,
  ): Promise<RememberMemoryAtomicResult> {
    const { record, sceneKey, supersedesId, expectedSupersedesSceneKey } = input;
    const hasSupersedes = supersedesId !== undefined;
    const hasExpectedScene =
      hasSupersedes && expectedSupersedesSceneKey !== undefined;

    const supersedesExistsSql = hasExpectedScene
      ? "EXISTS (SELECT 1 FROM memories WHERE id = ? AND scene_key = ?)"
      : "EXISTS (SELECT 1 FROM memories WHERE id = ?)";
    const supersedesExistsParams: SqlParam[] = hasSupersedes
      ? hasExpectedScene
        ? [supersedesId, expectedSupersedesSceneKey]
        : [supersedesId]
      : [];

    const statements: D1PreparedStatementLike[] = [
      this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
    ];

    let targetCheckIdx = -1;
    if (hasSupersedes) {
      targetCheckIdx = statements.length;
      statements.push(
        this.db
          .prepare("SELECT id, scene_key FROM memories WHERE id = ?")
          .bind(supersedesId),
      );
    }

    const reactivateIdx = statements.length;
    statements.push(
      this.db
        .prepare(
          `UPDATE memories
           SET type = ?, priority = ?, superseded_by = NULL, updated_at = ?
           WHERE row_id = (
             SELECT row_id FROM memories
             WHERE scene_key = ? AND content_hash = ?
             ORDER BY (superseded_by IS NOT NULL) ASC, row_id ASC
             LIMIT 1
           )
             AND superseded_by IS NOT NULL
             AND ${NO_ACTIVE_RESTORE_PREDICATE}
             ${hasSupersedes ? `AND ${supersedesExistsSql}` : ""}
           RETURNING ${MEMORY_RETURNING_COLUMNS}`,
        )
        .bind(
          record.type,
          record.priority,
          record.updated_at,
          sceneKey,
          record.content_hash,
          ...supersedesExistsParams,
        ),
    );

    const insertIdx = statements.length;
    // Plain conditional INSERT (never OR IGNORE) so unexpected constraint violations
    // such as a colliding ID with a different Q3 key roll back the entire D1 batch.
    statements.push(
      this.db
        .prepare(
          `INSERT INTO memories (
             id, content, type, scene, scene_key, priority, device, client,
             content_normalized, content_hash, superseded_by, created_at, updated_at
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?
           WHERE ${NO_ACTIVE_RESTORE_PREDICATE}
             AND NOT EXISTS (SELECT 1 FROM memories WHERE scene_key = ? AND content_hash = ?)
             ${hasSupersedes ? `AND ${supersedesExistsSql}` : ""}
           RETURNING ${MEMORY_RETURNING_COLUMNS}`,
        )
        .bind(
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
          sceneKey,
          record.content_hash,
          ...supersedesExistsParams,
        ),
    );

    let linkIdx = -1;
    if (hasSupersedes) {
      linkIdx = statements.length;
      const winnerIdSubquery =
        "SELECT id FROM memories WHERE scene_key = ? AND content_hash = ? AND superseded_by IS NULL ORDER BY row_id ASC LIMIT 1";
      // `superseded_by IS NOT (...)` skips no-op writes when the target already points to C,
      // preserving `updated_at`, `memories_version`, and snapshot hash on idempotent retries.
      statements.push(
        this.db
          .prepare(
            `UPDATE memories
             SET superseded_by = (${winnerIdSubquery}), updated_at = ?
             WHERE id = ?
               ${hasExpectedScene ? "AND scene_key = ?" : ""}
               AND ${NO_ACTIVE_RESTORE_PREDICATE}
               AND EXISTS (
                 SELECT 1 FROM memories
                 WHERE scene_key = ? AND content_hash = ? AND superseded_by IS NULL
               )
               AND id != (${winnerIdSubquery})
               AND superseded_by IS NOT (${winnerIdSubquery})
             RETURNING id, superseded_by`,
          )
          .bind(
            sceneKey,
            record.content_hash,
            record.updated_at,
            supersedesId,
            ...(hasExpectedScene ? [expectedSupersedesSceneKey] : []),
            sceneKey,
            record.content_hash,
            sceneKey,
            record.content_hash,
            sceneKey,
            record.content_hash,
          ),
      );
    }

    const readIdx = statements.length;
    statements.push(
      this.db
        .prepare(
          `SELECT ${MEMORY_COLUMNS}
           FROM memories m
           WHERE m.scene_key = ? AND m.content_hash = ?
           ORDER BY (m.superseded_by IS NOT NULL) ASC, m.row_id ASC
           LIMIT 1`,
        )
        .bind(sceneKey, record.content_hash),
    );

    const results = await this.db.batch<SqlRow>(statements);
    this.throwIfRestoreActive(results[0]);

    if (hasSupersedes) {
      const targetRow = results[targetCheckIdx]?.results[0];
      if (
        !targetRow ||
        (hasExpectedScene &&
          String(targetRow.scene_key) !== expectedSupersedesSceneKey)
      ) {
        return { status: "supersedes_not_found" };
      }
    }

    const reactivatedRow = results[reactivateIdx]?.results[0];
    const insertedRow = results[insertIdx]?.results[0];
    const linkedRow = hasSupersedes ? results[linkIdx]?.results[0] : undefined;
    const winnerRow = insertedRow ?? reactivatedRow ?? results[readIdx]?.results[0];
    if (!winnerRow) {
      throw new Error(
        "Atomic remember failed to resolve winning memory record",
      );
    }

    const status: "created" | "reactivated" | "duplicate" = insertedRow
      ? "created"
      : reactivatedRow
        ? "reactivated"
        : "duplicate";

    return {
      status,
      memory: mapMemoryRow(winnerRow),
      supersededUpdated: Boolean(linkedRow),
    };
  }

  async createMemoriesBatch(
    records: readonly CreateMemoryRecord[],
  ): Promise<BatchCreateMemoriesResult> {
    if (records.length === 0) {
      const [lockRes] = await this.db.batch<SqlRow>([
        this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
      ]);
      this.throwIfRestoreActive(lockRes);
      return { imported: 0, skipped: 0 };
    }

    // Pack 7 rows per multi-row INSERT statement (7 * 13 = 91 <= 100 D1 bind-parameter limit),
    // guarded by `NOT EXISTS (active restore)` in the same atomic D1 batch() call.
    const CHUNK_SIZE = 1_000;
    const ROWS_PER_STMT = 7;
    const rowPlaceholder = "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

    let imported = 0;
    let skipped = 0;

    for (let offset = 0; offset < records.length; offset += CHUNK_SIZE) {
      const chunk = records.slice(offset, offset + CHUNK_SIZE);
      const statements: D1PreparedStatementLike[] = [
        this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
        this.db.prepare("SELECT COUNT(*) AS total FROM memories"),
      ];

      for (let i = 0; i < chunk.length; i += ROWS_PER_STMT) {
        const group = chunk.slice(i, i + ROWS_PER_STMT);
        const placeholders = group.map(() => rowPlaceholder).join(", ");
        const sql = `INSERT OR IGNORE INTO memories (
          id, content, type, scene, scene_key, priority, device, client,
          content_normalized, content_hash, superseded_by, created_at, updated_at
        )
        SELECT * FROM (VALUES ${placeholders})
        WHERE ${NO_ACTIVE_RESTORE_PREDICATE}`;
        const params: SqlParam[] = [];
        for (const record of group) {
          params.push(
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
        }
        statements.push(this.db.prepare(sql).bind(...params));
      }

      statements.push(
        this.db.prepare("SELECT COUNT(*) AS total FROM memories"),
      );

      const results = await this.db.batch<SqlRow>(statements);
      this.throwIfRestoreActive(results[0]);
      const beforeTotal = Number(results[1]?.results[0]?.total ?? 0);
      const afterTotal = Number(
        results[results.length - 1]?.results[0]?.total ?? beforeTotal,
      );
      const chunkImported = Math.max(0, afterTotal - beforeTotal);
      imported += chunkImported;
      skipped += chunk.length - chunkImported;
    }

    return { imported, skipped };
  }

  async getMemoryById(id: string): Promise<Memory | null> {
    const [lockRes, dataRes] = await this.db.batch<SqlRow>([
      this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
      this.db
        .prepare(`SELECT ${MEMORY_COLUMNS} FROM memories m WHERE m.id = ?`)
        .bind(id),
    ]);
    this.throwIfRestoreActive(lockRes);
    const row = dataRes?.results[0];
    return row ? mapMemoryRow(row) : null;
  }

  async getMemoriesByIds(ids: readonly string[]): Promise<Memory[]> {
    if (ids.length === 0) {
      const [lockRes] = await this.db.batch<SqlRow>([
        this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
      ]);
      this.throwIfRestoreActive(lockRes);
      return [];
    }
    const uniqueIds = Array.from(new Set(ids));
    const CHUNK_SIZE = 500;
    const statements: D1PreparedStatementLike[] = [
      this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
    ];
    for (let offset = 0; offset < uniqueIds.length; offset += CHUNK_SIZE) {
      const chunk = uniqueIds.slice(offset, offset + CHUNK_SIZE);
      statements.push(
        this.db
          .prepare(
            `SELECT ${MEMORY_COLUMNS}
             FROM memories m
             WHERE m.id IN (SELECT value FROM json_each(?))`,
          )
          .bind(JSON.stringify(chunk)),
      );
    }
    // Execute lock check + all lookup chunks in one atomic D1 batch() call.
    const results = await this.db.batch<SqlRow>(statements);
    this.throwIfRestoreActive(results[0]);
    const out: Memory[] = [];
    for (const res of results.slice(1)) {
      for (const row of res.results) {
        out.push(mapMemoryRow(row));
      }
    }
    return out;
  }

  async findMemoryByHash(
    scene: string,
    contentHash: string,
  ): Promise<Memory | null> {
    const [lockRes, dataRes] = await this.db.batch<SqlRow>([
      this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
      this.db
        .prepare(
          `SELECT ${MEMORY_COLUMNS} FROM memories m WHERE m.scene_key = ? AND m.content_hash = ? ORDER BY m.row_id ASC LIMIT 1`,
        )
        .bind(canonicalizeScene(scene), contentHash),
    ]);
    this.throwIfRestoreActive(lockRes);
    const row = dataRes?.results[0];
    return row ? mapMemoryRow(row) : null;
  }

  async findMemoriesByHashes(
    pairs: readonly { scene: string; contentHash: string }[],
  ): Promise<Memory[]> {
    if (pairs.length === 0) {
      const [lockRes] = await this.db.batch<SqlRow>([
        this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
      ]);
      this.throwIfRestoreActive(lockRes);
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
    const statements: D1PreparedStatementLike[] = [
      this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
    ];
    for (let offset = 0; offset < hashList.length; offset += CHUNK_SIZE) {
      const chunk = hashList.slice(offset, offset + CHUNK_SIZE);
      statements.push(
        this.db
          .prepare(
            `SELECT ${MEMORY_COLUMNS}
             FROM memories m
             WHERE m.content_hash IN (SELECT value FROM json_each(?))`,
          )
          .bind(JSON.stringify(chunk)),
      );
    }
    // Execute lock check + all hash lookup chunks in one atomic D1 batch() call.
    const results = await this.db.batch<SqlRow>(statements);
    this.throwIfRestoreActive(results[0]);
    const out: Memory[] = [];
    for (const res of results.slice(1)) {
      for (const row of res.results) {
        const mem = mapMemoryRow(row);
        if (wantedKeys.has(`${canonicalizeScene(mem.scene)}\u0000${mem.content_hash}`)) {
          out.push(mem);
        }
      }
    }
    return out;
  }

  async listDistinctScenes(): Promise<string[]> {
    const [lockRes, dataRes] = await this.db.batch<SqlRow>([
      this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
      this.db.prepare(
        "SELECT scene FROM memories GROUP BY scene ORDER BY MIN(row_id) ASC",
      ),
    ]);
    this.throwIfRestoreActive(lockRes);
    return (dataRes?.results ?? []).map((row) => String(row.scene));
  }

  async resolveCanonicalScene(scene: string): Promise<string | null> {
    const [lockRes, dataRes] = await this.db.batch<SqlRow>([
      this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
      this.db
        .prepare(
          "SELECT scene FROM memories WHERE scene_key = ? ORDER BY row_id ASC LIMIT 1",
        )
        .bind(canonicalizeScene(scene)),
    ]);
    this.throwIfRestoreActive(lockRes);
    const row = dataRes?.results[0];
    return row ? String(row.scene) : null;
  }

  async searchMemories(
    query: SearchMemoriesQuery,
  ): Promise<MemorySearchResult[]> {
    const trimmedQuery = query.query.trim();
    const filter = buildMemoryFilterClause({
      allowedScenes: query.allowedScenes,
      scene: query.scene,
      type: query.type,
      device: query.device,
      includeSuperseded: query.includeSuperseded,
    });
    if (trimmedQuery.length === 0 || query.limit <= 0 || filter.impossible) {
      const [lockRes] = await this.db.batch<SqlRow>([
        this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
      ]);
      this.throwIfRestoreActive(lockRes);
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
        // Execute restore lock check + full-row metadata query + all 64-token count chunks
        // atomically in ONE D1 batch() call.
        const batchResults = await this.db.batch<SqlRow>([
          this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
          this.db.prepare(metaQuery.sql).bind(...metaQuery.params),
          ...chunkQueries.map((q) => this.db.prepare(q.sql).bind(...q.params)),
        ]);
        this.throwIfRestoreActive(batchResults[0]);
        const metaRows = batchResults[1]?.results ?? [];
        if (metaRows.length > 0) {
          const chunkRowLists = batchResults
            .slice(2)
            .map((res) => res?.results ?? []);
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
          const [lockRes, dataRes] = await this.db.batch<SqlRow>([
            this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
            this.db.prepare(built.sql).bind(...built.params),
          ]);
          this.throwIfRestoreActive(lockRes);
          rows = dataRes?.results ?? [];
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
          const [lockRes, dataRes] = await this.db.batch<SqlRow>([
            this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
            this.db.prepare(sql).bind(...params),
          ]);
          this.throwIfRestoreActive(lockRes);
          rows = dataRes?.results ?? [];
        }

        if (rows.length > 0) {
          return rankSearchRows(rows, queryTokens, query.limit);
        }
      }
    }

    return this.searchMemoriesFallback(trimmedQuery, filter, tier, query.limit);
  }

  private async searchMemoriesFallback(
    trimmedQuery: string,
    filter: { sql: string; params: SqlParam[] },
    tier: { sql: string; params: SqlParam[] },
    limit: number,
  ): Promise<MemorySearchResult[]> {
    // Use INSTR(...) instead of LIKE to avoid Cloudflare D1's 50-byte LIKE limit
    // and match `%`, `_`, `\` literally without escaping hazards.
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

    const [lockRes, dataRes] = await this.db.batch<SqlRow>([
      this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
      this.db.prepare(sql).bind(...params),
    ]);
    this.throwIfRestoreActive(lockRes);
    return (dataRes?.results ?? []).map((row) => ({
      memory: mapMemoryRow(row),
      score: Number(row.score),
    }));
  }

  async listMemories(query: ListMemoriesQuery): Promise<ListMemoriesResult> {
    const filter = buildMemoryFilterClause({
      allowedScenes: query.allowedScenes,
      scene: query.scene,
      type: query.type,
      device: query.device,
      normalizedContains: query.normalizedContains,
      includeSuperseded: query.includeSuperseded,
    });
    if (filter.impossible) {
      const [lockRes] = await this.db.batch<SqlRow>([
        this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
      ]);
      this.throwIfRestoreActive(lockRes);
      return { items: [], total: 0 };
    }

    const whereSql = filter.sql ? `WHERE ${filter.sql}` : "";
    // Bundle lock check + count + page rows into ONE atomic D1 batch() call.
    const [lockRes, countRes, rowsRes] = await this.db.batch<SqlRow>([
      this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
      this.db
        .prepare(`SELECT COUNT(*) AS total FROM memories m ${whereSql}`)
        .bind(...filter.params),
      this.db
        .prepare(
          `SELECT ${MEMORY_COLUMNS}
           FROM memories m
           ${whereSql}
           ORDER BY m.created_at DESC, m.id ASC
           LIMIT ? OFFSET ?`,
        )
        .bind(...filter.params, query.limit, query.offset),
    ]);
    this.throwIfRestoreActive(lockRes);

    return {
      items: (rowsRes?.results ?? []).map(mapMemoryRow),
      total: Number(countRes?.results[0]?.total ?? 0),
    };
  }

  async updateMemory(
    id: string,
    patch: UpdateMemoryRecord,
  ): Promise<Memory | null> {
    if (typeof patch.superseded_by === "string" && patch.superseded_by === id) {
      throw new InvalidSupersedeError("A memory cannot supersede itself");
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

    const checksQ3 = patch.scene !== undefined || patch.content !== undefined;
    const targetSceneKey =
      patch.scene !== undefined ? canonicalizeScene(patch.scene) : undefined;
    const targetHash =
      patch.content !== undefined ? patch.content_hash : undefined;
    const dupWhereScene = targetSceneKey !== undefined ? "?" : "memories.scene_key";
    const dupWhereHash = targetHash !== undefined ? "?" : "memories.content_hash";
    const dupDiagScene = targetSceneKey !== undefined ? "?" : "self.scene_key";
    const dupDiagHash = targetHash !== undefined ? "?" : "self.content_hash";
    const dupParams: SqlParam[] = [
      ...(targetSceneKey !== undefined ? [targetSceneKey] : []),
      ...(targetHash !== undefined ? [targetHash] : []),
    ];
    const q3GuardSql = checksQ3
      ? `AND NOT EXISTS (
           SELECT 1 FROM memories dup
           WHERE dup.id <> memories.id
             AND dup.scene_key = ${dupWhereScene}
             AND dup.content_hash = ${dupWhereHash}
         )`
      : "";

    try {
      const statements: D1PreparedStatementLike[] = [
        this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
      ];
      const expectedSceneGuardSql =
        patch.expected_scene_key !== undefined ? "AND scene_key = ?" : "";
      const expectedSceneParams: SqlParam[] =
        patch.expected_scene_key !== undefined ? [patch.expected_scene_key] : [];
      const targetSceneGuardSql =
        patch.expected_superseded_by_scene_key !== undefined
          ? "AND target.scene_key = ?"
          : "";
      const targetSceneParams: SqlParam[] =
        patch.expected_superseded_by_scene_key !== undefined
          ? [patch.expected_superseded_by_scene_key]
          : [];

      if (typeof patch.superseded_by === "string") {
        // Atomically enforce no active restore, expected scene scope, Q3 uniqueness,
        // and active replacement target (including scene scope) in the exact same D1 batch.
        statements.push(
          this.db
            .prepare(
              `UPDATE memories
               SET ${assignments.join(", ")}
               WHERE id = ?
                 ${expectedSceneGuardSql}
                 AND ${NO_ACTIVE_RESTORE_PREDICATE}
                 ${q3GuardSql}
                 AND EXISTS (
                   SELECT 1 FROM memories target
                   WHERE target.id = ?
                     AND target.id <> memories.id
                     AND target.superseded_by IS NULL
                     ${targetSceneGuardSql}
                 )
               RETURNING ${MEMORY_RETURNING_COLUMNS}`,
            )
            .bind(
              ...params,
              id,
              ...expectedSceneParams,
              ...dupParams,
              patch.superseded_by,
              ...targetSceneParams,
            ),
        );
      } else {
        statements.push(
          this.db
            .prepare(
              `UPDATE memories
               SET ${assignments.join(", ")}
               WHERE id = ?
                 ${expectedSceneGuardSql}
                 AND ${NO_ACTIVE_RESTORE_PREDICATE}
                 ${q3GuardSql}
               RETURNING ${MEMORY_RETURNING_COLUMNS}`,
            )
            .bind(...params, id, ...expectedSceneParams, ...dupParams),
        );
      }

      const selfIdx = statements.length;
      statements.push(
        this.db
          .prepare(
            "SELECT id, scene, scene_key, content_hash FROM memories WHERE id = ?",
          )
          .bind(id),
      );

      let dupIdx = -1;
      if (checksQ3) {
        dupIdx = statements.length;
        statements.push(
          this.db
            .prepare(
              `SELECT dup.id
               FROM memories self
               JOIN memories dup
                 ON dup.id <> self.id
                AND dup.scene_key = ${dupDiagScene}
                AND dup.content_hash = ${dupDiagHash}
               WHERE self.id = ?
               LIMIT 1`,
            )
            .bind(...dupParams, id),
        );
      }

      let targetIdx = -1;
      if (typeof patch.superseded_by === "string") {
        targetIdx = statements.length;
        statements.push(
          this.db
            .prepare(
              "SELECT id, scene_key, superseded_by FROM memories WHERE id = ?",
            )
            .bind(patch.superseded_by),
        );
      }

      const results = await this.db.batch<SqlRow>(statements);
      this.throwIfRestoreActive(results[0]);

      const updatedRow = results[1]?.results[0];
      if (updatedRow) {
        return mapMemoryRow(updatedRow);
      }

      const selfRow = results[selfIdx]?.results[0];
      if (
        !selfRow ||
        (patch.expected_scene_key !== undefined &&
          String(selfRow.scene_key) !== patch.expected_scene_key)
      ) {
        return null;
      }

      if (dupIdx >= 0 && (results[dupIdx]?.results.length ?? 0) > 0) {
        throw new DuplicateMemoryError(
          patch.scene ?? String(selfRow.scene),
          patch.content_hash ?? String(selfRow.content_hash),
        );
      }

      if (targetIdx >= 0) {
        const targetRow = results[targetIdx]?.results[0];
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

      return null;
    } catch (err) {
      if (err instanceof DuplicateMemoryError) {
        throw err;
      }
      if (isDuplicateMemoryConstraintError(err)) {
        const existing = await this.getMemoryById(id);
        const targetScene = patch.scene ?? existing?.scene ?? "";
        const targetHash = patch.content_hash ?? existing?.content_hash ?? "";
        throw new DuplicateMemoryError(targetScene, targetHash);
      }
      throw err;
    }
  }

  async deleteMemory(
    id: string,
    options?: DeleteMemoryOptions,
  ): Promise<boolean> {
    const expectedSceneKey = options?.expectedSceneKey;
    const relinkSql =
      expectedSceneKey !== undefined
        ? `UPDATE memories
           SET superseded_by = CASE
             WHEN (SELECT superseded_by FROM memories WHERE id = ?) = id THEN NULL
             ELSE (SELECT superseded_by FROM memories WHERE id = ?)
           END
           WHERE superseded_by = ?
             AND EXISTS (
               SELECT 1 FROM memories doomed
               WHERE doomed.id = ? AND doomed.scene_key = ?
             )
             AND ${NO_ACTIVE_RESTORE_PREDICATE}`
        : `UPDATE memories
           SET superseded_by = CASE
             WHEN (SELECT superseded_by FROM memories WHERE id = ?) = id THEN NULL
             ELSE (SELECT superseded_by FROM memories WHERE id = ?)
           END
           WHERE superseded_by = ? AND ${NO_ACTIVE_RESTORE_PREDICATE}`;
    const relinkParams: SqlParam[] =
      expectedSceneKey !== undefined
        ? [id, id, id, id, expectedSceneKey]
        : [id, id, id];
    const deleteSql =
      expectedSceneKey !== undefined
        ? `DELETE FROM memories WHERE id = ? AND scene_key = ? AND ${NO_ACTIVE_RESTORE_PREDICATE} RETURNING id`
        : `DELETE FROM memories WHERE id = ? AND ${NO_ACTIVE_RESTORE_PREDICATE} RETURNING id`;
    const deleteParams: SqlParam[] =
      expectedSceneKey !== undefined ? [id, expectedSceneKey] : [id];
    // Atomically enforce no active restore, expected scene scope, relink chains, and delete in 1 D1 batch.
    const [lockRes, , deleteRes] = await this.db.batch<SqlRow>([
      this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
      this.db.prepare(relinkSql).bind(...relinkParams),
      this.db.prepare(deleteSql).bind(...deleteParams),
    ]);
    this.throwIfRestoreActive(lockRes);
    return (deleteRes?.results.length ?? 0) > 0;
  }

  async clearMemories(scene?: string): Promise<number> {
    // Count, relink, and delete atomically in a single `batch()` guarded against active restore.
    if (scene === undefined) {
      const [lockRes, countRes] = await this.db.batch<SqlRow>([
        this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
        this.db.prepare("SELECT COUNT(*) AS total FROM memories"),
        this.db.prepare(
          `DELETE FROM memories WHERE ${NO_ACTIVE_RESTORE_PREDICATE}`,
        ),
      ]);
      this.throwIfRestoreActive(lockRes);
      return Number(countRes?.results[0]?.total ?? 0);
    }
    const targetKey = canonicalizeScene(scene);
    const [lockRes, countRes] = await this.db.batch<SqlRow>([
      this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
      this.db
        .prepare("SELECT COUNT(*) AS total FROM memories WHERE scene_key = ?")
        .bind(targetKey),
      this.db
        .prepare(RELINK_SUPERSEDED_BEFORE_SCENE_CLEAR_SQL)
        .bind(targetKey, targetKey, targetKey, targetKey, targetKey),
      this.db
        .prepare(
          `DELETE FROM memories WHERE scene_key = ? AND ${NO_ACTIVE_RESTORE_PREDICATE}`,
        )
        .bind(targetKey),
    ]);
    this.throwIfRestoreActive(lockRes);
    return Number(countRes?.results[0]?.total ?? 0);
  }

  async getMemoryStats(allowedScenes: readonly string[]): Promise<MemoryStats> {
    const filter = buildMemoryFilterClause({ allowedScenes });
    if (filter.impossible) {
      const [lockRes] = await this.db.batch<SqlRow>([
        this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
      ]);
      this.throwIfRestoreActive(lockRes);
      return { total: 0, byScene: {}, byDevice: {} };
    }

    const whereSql = filter.sql ? `WHERE ${filter.sql}` : "";
    const deviceWhereSql = filter.sql
      ? `WHERE ${filter.sql} AND m.device IS NOT NULL`
      : "WHERE m.device IS NOT NULL";

    const [lockRes, sceneRes, deviceRes] = await this.db.batch<SqlRow>([
      this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
      this.db
        .prepare(
          `SELECT m.scene AS scene, COUNT(*) AS count
           FROM memories m
           ${whereSql}
           GROUP BY m.scene`,
        )
        .bind(...filter.params),
      this.db
        .prepare(
          `SELECT m.device AS device, COUNT(*) AS count
           FROM memories m
           ${deviceWhereSql}
           GROUP BY m.device`,
        )
        .bind(...filter.params),
    ]);
    this.throwIfRestoreActive(lockRes);

    const byScene: Record<string, number> = {};
    let total = 0;
    for (const row of sceneRes?.results ?? []) {
      const count = Number(row.count);
      Object.defineProperty(byScene, String(row.scene), {
        value: count,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      total += count;
    }

    const byDevice: Record<string, number> = {};
    for (const row of deviceRes?.results ?? []) {
      Object.defineProperty(byDevice, String(row.device), {
        value: Number(row.count),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }

    return { total, byScene, byDevice };
  }

  async createToken(record: CreateDeviceTokenRecord): Promise<DeviceToken> {
    await this.db
      .prepare(
        `INSERT INTO device_tokens (
          id, name, token_hash, allowed_scenes, permissions,
          expires_at, revoked_at, last_used_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        record.id,
        record.name,
        record.token_hash,
        JSON.stringify(record.allowed_scenes),
        record.permissions,
        record.expires_at,
        record.revoked_at,
        record.last_used_at,
        record.created_at,
      )
      .run();
    return {
      ...record,
      allowed_scenes: [...record.allowed_scenes],
    };
  }

  async getTokenById(id: string): Promise<DeviceToken | null> {
    const row = await this.db
      .prepare(`SELECT ${TOKEN_COLUMNS} FROM device_tokens WHERE id = ?`)
      .bind(id)
      .first<SqlRow>();
    return row ? mapTokenRow(row) : null;
  }

  async getTokenByHash(tokenHash: string): Promise<DeviceToken | null> {
    const row = await this.db
      .prepare(`SELECT ${TOKEN_COLUMNS} FROM device_tokens WHERE token_hash = ?`)
      .bind(tokenHash)
      .first<SqlRow>();
    return row ? mapTokenRow(row) : null;
  }

  async listTokens(): Promise<DeviceToken[]> {
    const res = await this.db
      .prepare(
        `SELECT ${TOKEN_COLUMNS} FROM device_tokens ORDER BY created_at DESC, id ASC`,
      )
      .all<SqlRow>();
    return res.results.map(mapTokenRow);
  }

  async revokeToken(id: string, revokedAt: string): Promise<boolean> {
    // Atomically mark token revoked and purge all web sessions tied to it in one D1 batch query.
    const [updateRes] = await this.db.batch<SqlRow>([
      this.db
        .prepare(
          "UPDATE device_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL RETURNING id",
        )
        .bind(revokedAt, id),
      this.db
        .prepare("DELETE FROM web_sessions WHERE token_id = ?")
        .bind(id),
    ]);
    return (updateRes?.results.length ?? 0) > 0;
  }

  async touchTokenLastUsed(id: string, usedAt: string): Promise<void> {
    await this.db
      .prepare("UPDATE device_tokens SET last_used_at = ? WHERE id = ?")
      .bind(usedAt, id)
      .run();
  }

  async createWebSession(record: CreateWebSessionRecord): Promise<WebSession> {
    await this.db
      .prepare(
        `INSERT INTO web_sessions (
          id, session_hash, token_id, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(
        record.id,
        record.session_hash,
        record.token_id,
        record.expires_at,
        record.created_at,
      )
      .run();
    return { ...record };
  }

  async getWebSessionByHash(sessionHash: string): Promise<WebSession | null> {
    const row = await this.db
      .prepare(
        `SELECT ${WEB_SESSION_COLUMNS} FROM web_sessions WHERE session_hash = ?`,
      )
      .bind(sessionHash)
      .first<SqlRow>();
    return row ? mapWebSessionRow(row) : null;
  }

  async deleteWebSessionByHash(sessionHash: string): Promise<boolean> {
    const res = await this.db
      .prepare("DELETE FROM web_sessions WHERE session_hash = ? RETURNING id")
      .bind(sessionHash)
      .all<SqlRow>();
    return res.results.length > 0;
  }

  async deleteWebSessionsByTokenId(tokenId: string): Promise<number> {
    const res = await this.db
      .prepare("DELETE FROM web_sessions WHERE token_id = ? RETURNING id")
      .bind(tokenId)
      .all<SqlRow>();
    return res.results.length;
  }

  async deleteExpiredWebSessions(nowIso: string): Promise<number> {
    const res = await this.db
      .prepare("DELETE FROM web_sessions WHERE expires_at <= ? RETURNING id")
      .bind(nowIso)
      .all<SqlRow>();
    return res.results.length;
  }

  async getActiveRestoreSession(): Promise<ActiveRestoreSessionInfo | null> {
    const [sessionRes, countRes] = await this.db.batch<SqlRow>([
      this.db.prepare(
        `SELECT ${RESTORE_SESSION_COLUMNS}
         FROM restore_sessions
         WHERE status = 'in_progress'
         LIMIT 1`,
      ),
      this.db.prepare("SELECT COUNT(*) AS total FROM memories"),
    ]);
    const row = sessionRes?.results[0];
    if (!row) {
      return null;
    }
    return {
      session: mapRestoreSessionRow(row),
      currentMemoryCount: Number(countRes?.results[0]?.total ?? 0),
    };
  }

  async startOrResumeRestoreSession(
    input: StartOrResumeRestoreInput,
  ): Promise<StartOrResumeRestoreResult> {
    const [insertRes, activeRes, countRes] = await this.db.batch<SqlRow>([
      this.db
        .prepare(
          `INSERT INTO restore_sessions (
            id, file_fingerprint, status, batch_size, max_batch_bytes,
            total_items, total_batches, next_batch_index,
            expected_active_count, expected_links_count, expected_manifest_hash,
            require_source_check, source_scope_scene,
            started_at, updated_at, finished_at
          )
          SELECT ?, ?, 'in_progress', ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, NULL
          WHERE ${NO_ACTIVE_RESTORE_PREDICATE}
            AND (SELECT COUNT(*) FROM memories) = 0
          RETURNING ${RESTORE_SESSION_COLUMNS}`,
        )
        .bind(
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
        ),
      this.db.prepare(
        `SELECT ${RESTORE_SESSION_COLUMNS}
         FROM restore_sessions
         WHERE status = 'in_progress'
         LIMIT 1`,
      ),
      this.db.prepare("SELECT COUNT(*) AS total FROM memories"),
    ]);

    const insertedRow = insertRes?.results[0];
    if (insertedRow) {
      return {
        session: mapRestoreSessionRow(insertedRow),
        resumed: false,
        currentMemoryCount: 0,
      };
    }

    const activeRow = activeRes?.results[0];
    const currentMemoryCount = Number(countRes?.results[0]?.total ?? 0);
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
        const [upgradeRes] = await this.db.batch<SqlRow>([
          this.db
            .prepare(
              `UPDATE restore_sessions
               SET require_source_check = 1,
                   updated_at = ?
               WHERE id = ?
                 AND status = 'in_progress'
                 AND file_fingerprint = ?
                 AND require_source_check = 0
               RETURNING ${RESTORE_SESSION_COLUMNS}`,
            )
            .bind(input.now_iso, existing.id, input.file_fingerprint),
        ]);
        const upgradedRow = upgradeRes?.results[0];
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

    throw new RestoreTargetNotEmptyError();
  }

  async applyRestoreChunk(
    input: ApplyRestoreChunkInput,
  ): Promise<ApplyRestoreChunkResult> {
    // Step 1: Read active session + any prior-chunk superseded_target rows in 1 atomic D1 batch().
    const externalHashes = new Set<string>();
    for (const r of input.records) {
      if (r.superseded_target !== null) {
        externalHashes.add(r.superseded_target.content_hash);
      }
    }
    const hashList = Array.from(externalHashes);
    const lookupStatements: D1PreparedStatementLike[] = [
      this.db
        .prepare(
          `SELECT ${RESTORE_SESSION_COLUMNS}
           FROM restore_sessions
           WHERE id = ? AND file_fingerprint = ? AND status = 'in_progress'
           LIMIT 1`,
        )
        .bind(input.session_id, input.file_fingerprint),
    ];
    for (let offset = 0; offset < hashList.length; offset += 500) {
      lookupStatements.push(
        this.db
          .prepare(
            `SELECT ${MEMORY_COLUMNS}
             FROM memories m
             WHERE m.content_hash IN (SELECT value FROM json_each(?))`,
          )
          .bind(JSON.stringify(hashList.slice(offset, offset + 500))),
      );
    }

    const lookupResults = await this.db.batch<SqlRow>(lookupStatements);
    const sessionRow = lookupResults[0]?.results[0];
    if (!sessionRow) {
      throw new RestoreConflictError(
        "RESTORE_SESSION_NOT_ACTIVE",
        "Restore session is not active or does not match the provided file_fingerprint",
      );
    }

    const session = mapRestoreSessionRow(sessionRow);
    if (input.batch_index < 0 || input.batch_index >= session.total_batches) {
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

    const priorDbTargets: Memory[] = [];
    for (const res of lookupResults.slice(1)) {
      for (const row of res.results) {
        priorDbTargets.push(mapMemoryRow(row));
      }
    }
    const resolvedRecords = resolveChunkSupersededTargets(
      input.records,
      priorDbTargets,
    );

    // Step 2: Atomically guard session + batch bounds, insert records, and advance next_batch_index
    // in ONE D1 batch() call (7 rows * 13 + 3 guard params = 94 <= 100 D1 bind-parameter limit).
    const ROWS_PER_STMT = 7;
    const rowPlaceholder = "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
    const writeStatements: D1PreparedStatementLike[] = [
      this.db.prepare("SELECT COUNT(*) AS total FROM memories"),
    ];

    for (let i = 0; i < resolvedRecords.length; i += ROWS_PER_STMT) {
      const group = resolvedRecords.slice(i, i + ROWS_PER_STMT);
      const placeholders = group.map(() => rowPlaceholder).join(", ");
      const sql = `INSERT OR IGNORE INTO memories (
        id, content, type, scene, scene_key, priority, device, client,
        content_normalized, content_hash, superseded_by, created_at, updated_at
      )
      SELECT * FROM (VALUES ${placeholders})
      WHERE EXISTS (
        SELECT 1 FROM restore_sessions
        WHERE id = ?
          AND file_fingerprint = ?
          AND status = 'in_progress'
          AND next_batch_index = ?
          AND next_batch_index < total_batches
      )`;
      const params: SqlParam[] = [];
      for (const record of group) {
        params.push(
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
      }
      params.push(input.session_id, input.file_fingerprint, input.batch_index);
      writeStatements.push(this.db.prepare(sql).bind(...params));
    }

    const updateStmtIndex = writeStatements.length;
    writeStatements.push(
      this.db
        .prepare(
          `UPDATE restore_sessions
           SET next_batch_index = next_batch_index + 1, updated_at = ?
           WHERE id = ?
             AND file_fingerprint = ?
             AND status = 'in_progress'
             AND next_batch_index = ?
             AND next_batch_index < total_batches
           RETURNING ${RESTORE_SESSION_COLUMNS}`,
        )
        .bind(
          input.now_iso,
          input.session_id,
          input.file_fingerprint,
          input.batch_index,
        ),
    );
    const afterCountIndex = writeStatements.length;
    writeStatements.push(
      this.db.prepare("SELECT COUNT(*) AS total FROM memories"),
    );
    const diagSessionIndex = writeStatements.length;
    writeStatements.push(
      this.db
        .prepare(
          `SELECT ${RESTORE_SESSION_COLUMNS} FROM restore_sessions WHERE id = ?`,
        )
        .bind(input.session_id),
    );

    const writeResults = await this.db.batch<SqlRow>(writeStatements);
    const updatedRow = writeResults[updateStmtIndex]?.results[0];
    if (updatedRow) {
      const updatedSession = mapRestoreSessionRow(updatedRow);
      const beforeTotal = Number(writeResults[0]?.results[0]?.total ?? 0);
      const afterTotal = Number(
        writeResults[afterCountIndex]?.results[0]?.total ?? beforeTotal,
      );
      const imported = Math.max(0, afterTotal - beforeTotal);
      return {
        status: "applied",
        imported,
        skipped: Math.max(0, resolvedRecords.length - imported),
        next_batch_index: updatedSession.next_batch_index,
        total_batches: updatedSession.total_batches,
      };
    }

    const diagRow = writeResults[diagSessionIndex]?.results[0];
    if (diagRow) {
      const diagSession = mapRestoreSessionRow(diagRow);
      if (
        diagSession.status === "in_progress" &&
        diagSession.file_fingerprint === input.file_fingerprint &&
        diagSession.next_batch_index > input.batch_index
      ) {
        return {
          status: "already_applied",
          imported: 0,
          skipped: input.records.length,
          next_batch_index: diagSession.next_batch_index,
          total_batches: diagSession.total_batches,
        };
      }
    }

    throw new RestoreConflictError(
      "RESTORE_SESSION_NOT_ACTIVE",
      "Restore session is no longer active or its state changed concurrently",
    );
  }

  async readRestoreSnapshot(
    sessionId: string,
  ): Promise<RestoreSnapshotResult | null> {
    const [sessionRes, rowsRes] = await this.db.batch<SqlRow>([
      this.db
        .prepare(
          `SELECT ${RESTORE_SESSION_COLUMNS}
           FROM restore_sessions
           WHERE id = ? AND status = 'in_progress'
           LIMIT 1`,
        )
        .bind(sessionId),
      this.db.prepare(
        `SELECT ${MEMORY_COLUMNS}
         FROM memories m
         ORDER BY m.created_at DESC, m.id ASC`,
      ),
    ]);
    const sessionRow = sessionRes?.results[0];
    if (!sessionRow) {
      return null;
    }
    return {
      session: mapRestoreSessionRow(sessionRow),
      memories: (rowsRes?.results ?? []).map(mapMemoryRow),
    };
  }

  async completeRestoreSession(
    sessionId: string,
    finishedAt: string,
    options?: { allowWhenSourceCheckRequired?: boolean },
  ): Promise<boolean> {
    const allowFlag = options?.allowWhenSourceCheckRequired ? 1 : 0;
    const res = await this.db
      .prepare(
        `UPDATE restore_sessions
         SET status = 'completed', finished_at = ?, updated_at = ?
         WHERE id = ?
           AND status = 'in_progress'
           AND next_batch_index = total_batches
           AND (SELECT COUNT(*) FROM memories) = total_items
           AND (? = 1 OR require_source_check = 0)
         RETURNING id`,
      )
      .bind(finishedAt, finishedAt, sessionId, allowFlag)
      .all<SqlRow>();
    return res.results.length > 0;
  }

  async abortRestoreSession(
    sessionId: string,
    finishedAt: string,
  ): Promise<boolean> {
    const [, updateRes] = await this.db.batch<SqlRow>([
      this.db
        .prepare(
          `DELETE FROM memories
           WHERE EXISTS (
             SELECT 1 FROM restore_sessions
             WHERE id = ? AND status = 'in_progress'
           )`,
        )
        .bind(sessionId),
      this.db
        .prepare(
          `UPDATE restore_sessions
           SET status = 'aborted', finished_at = ?, updated_at = ?
           WHERE id = ? AND status = 'in_progress'
           RETURNING id`,
        )
        .bind(finishedAt, finishedAt, sessionId),
    ]);
    return (updateRes?.results.length ?? 0) > 0;
  }

  async readMergeLookupSnapshot(
    input: MergeLookupInput,
  ): Promise<MergeLookupSnapshot> {
    const uniqueHashes = Array.from(new Set(input.contentHashes));
    const uniqueIds = Array.from(new Set(input.externalIds));

    const stmts: D1PreparedStatementLike[] = [
      this.db.prepare(ACTIVE_RESTORE_CHECK_SQL),
      this.db.prepare(MEMORIES_VERSION_SELECT_SQL),
      this.db.prepare(
        "SELECT scene FROM memories GROUP BY scene ORDER BY MIN(row_id) ASC",
      ),
    ];

    const hashStmtStart = stmts.length;
    for (let offset = 0; offset < uniqueHashes.length; offset += 500) {
      const slice = uniqueHashes.slice(offset, offset + 500);
      stmts.push(
        this.db
          .prepare(
            `SELECT ${MERGE_MATCH_SELECT_COLUMNS}
             FROM memories m
             LEFT JOIN memories t ON m.superseded_by = t.id
             WHERE m.content_hash IN (SELECT value FROM json_each(?))`,
          )
          .bind(JSON.stringify(slice)),
      );
    }
    const hashStmtEnd = stmts.length;

    const idStmtStart = stmts.length;
    for (let offset = 0; offset < uniqueIds.length; offset += 500) {
      const slice = uniqueIds.slice(offset, offset + 500);
      stmts.push(
        this.db
          .prepare(
            `SELECT ${MERGE_MATCH_SELECT_COLUMNS}
             FROM memories m
             LEFT JOIN memories t ON m.superseded_by = t.id
             WHERE m.id IN (SELECT value FROM json_each(?))`,
          )
          .bind(JSON.stringify(slice)),
      );
    }
    const idStmtEnd = stmts.length;

    const results = await this.db.batch<SqlRow>(stmts);
    this.throwIfRestoreActive(results[0]);

    const memoriesVersion = Number(results[1]?.results[0]?.version ?? 0);
    const distinctScenes = (results[2]?.results ?? []).map((r) => String(r.scene));

    const matchedByHash: MergeDbMemoryMatch[] = [];
    for (let idx = hashStmtStart; idx < hashStmtEnd; idx++) {
      for (const row of results[idx]?.results ?? []) {
        matchedByHash.push(mapMergeDbMemoryMatchRow(row));
      }
    }

    const externalById: MergeDbMemoryMatch[] = [];
    for (let idx = idStmtStart; idx < idStmtEnd; idx++) {
      for (const row of results[idx]?.results ?? []) {
        externalById.push(mapMergeDbMemoryMatchRow(row));
      }
    }

    return {
      memoriesVersion,
      distinctScenes,
      matchedByHash,
      externalById,
    };
  }

  async publishMergeRecordsAtomic(
    input: PublishMergeRecordsInput,
  ): Promise<PublishMergeRecordsResult> {
    const expectedCount = input.records.length;
    if (expectedCount === 0) {
      return { imported: 0, versionAfter: input.expectedVersion };
    }

    // M1-a: stage ALL clean records into `merge_staging` with contiguous row_order `0..N-1`
    // and ONE run-level `created_epoch` (6 rows × 16 columns = 96 <= 100 D1 bind params/stmt,
    // <= 1,000 rows per db.batch()). Zero rows enter `memories` during staging.
    const STAGE_ROWS_PER_STMT = 6;
    const STAGE_ROWS_PER_BATCH = 1_000;
    const STALE_STAGING_TTL_SECONDS = 3_600;
    const staleCutoff = input.nowEpochSeconds - STALE_STAGING_TTL_SECONDS;

    try {
      for (
        let batchOffset = 0;
        batchOffset < expectedCount;
        batchOffset += STAGE_ROWS_PER_BATCH
      ) {
        const batchEnd = Math.min(batchOffset + STAGE_ROWS_PER_BATCH, expectedCount);
        const stmts: D1PreparedStatementLike[] = [];

        if (batchOffset === 0) {
          // Prune ONLY abandoned runs whose ENTIRE group is older than TTL; NEVER prune rows of an active run.
          stmts.push(
            this.db
              .prepare(
                `DELETE FROM merge_staging
                 WHERE merge_id IN (
                   SELECT merge_id FROM merge_staging
                   GROUP BY merge_id
                   HAVING MAX(created_epoch) < ?
                 )`,
              )
              .bind(staleCutoff),
          );
        }

        for (let i = batchOffset; i < batchEnd; i += STAGE_ROWS_PER_STMT) {
          const sliceEnd = Math.min(i + STAGE_ROWS_PER_STMT, batchEnd);
          const placeholders: string[] = [];
          const params: SqlParam[] = [];
          for (let rowOrder = i; rowOrder < sliceEnd; rowOrder++) {
            const r = input.records[rowOrder]!;
            placeholders.push(
              "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            );
            params.push(
              input.mergeId,
              rowOrder,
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
              input.nowEpochSeconds,
            );
          }
          stmts.push(
            this.db
              .prepare(
                `INSERT INTO merge_staging (
                  merge_id, row_order, id, content, type, scene, scene_key, priority,
                  device, client, content_normalized, content_hash, superseded_by,
                  created_at, updated_at, created_epoch
                ) VALUES ${placeholders.join(", ")}`,
              )
              .bind(...params),
          );
        }

        await this.db.batch(stmts);
      }

      // Step 2: Single atomic D1 db.batch() publishing ALL staged records in 1 plain INSERT statement
      // guarded by `WITH guard(ok) AS MATERIALIZED (...)`:
      // - no active restore session,
      // - `memories_version === expectedVersion`,
      // - exact contiguous staging completeness (`COUNT(0 <= row_order < N) = N` AND `COUNT(all) = N`).
      // Uses plain `INSERT INTO memories` (never `OR IGNORE`) so ANY anomaly aborts the entire transaction.
      const [preRes, , postRes] = await this.db.batch<SqlRow>([
        this.db
          .prepare(
            `SELECT
              (SELECT COUNT(*) FROM memories) AS before_cnt,
              COALESCE((SELECT int_value FROM storage_meta WHERE key = 'memories_version'), 0) AS ver_before,
              (SELECT COUNT(*) FROM restore_sessions WHERE status = 'in_progress') AS restore_active,
              (SELECT COUNT(*) FROM merge_staging WHERE merge_id = ? AND row_order >= 0 AND row_order < ?) AS staged_valid,
              (SELECT COUNT(*) FROM merge_staging WHERE merge_id = ?) AS staged_total`,
          )
          .bind(input.mergeId, expectedCount, input.mergeId),
        this.db
          .prepare(
            `WITH guard(ok) AS MATERIALIZED (
              SELECT 1
              WHERE ${NO_ACTIVE_RESTORE_PREDICATE}
                AND COALESCE((SELECT int_value FROM storage_meta WHERE key = 'memories_version'), 0) = ?
                AND (SELECT COUNT(*) FROM merge_staging WHERE merge_id = ? AND row_order >= 0 AND row_order < ?) = ?
                AND (SELECT COUNT(*) FROM merge_staging WHERE merge_id = ?) = ?
            )
            INSERT INTO memories (
              id, content, type, scene, scene_key, priority, device, client,
              content_normalized, content_hash, superseded_by, created_at, updated_at
            )
            SELECT
              s.id, s.content, s.type, s.scene, s.scene_key, s.priority, s.device, s.client,
              s.content_normalized, s.content_hash, s.superseded_by, s.created_at, s.updated_at
            FROM merge_staging s
            JOIN guard ON guard.ok = 1
            WHERE s.merge_id = ?
            ORDER BY s.row_order ASC`,
          )
          .bind(
            input.expectedVersion,
            input.mergeId,
            expectedCount,
            expectedCount,
            input.mergeId,
            expectedCount,
            input.mergeId,
          ),
        this.db.prepare(
          `SELECT
            (SELECT COUNT(*) FROM memories) AS after_cnt,
            COALESCE((SELECT int_value FROM storage_meta WHERE key = 'memories_version'), 0) AS ver_after`,
        ),
        this.db
          .prepare("DELETE FROM merge_staging WHERE merge_id = ?")
          .bind(input.mergeId),
      ]);

      const pre = preRes?.results[0];
      const post = postRes?.results[0];
      const restoreActive = Number(pre?.restore_active ?? 0);
      const beforeCnt = Number(pre?.before_cnt ?? 0);
      const verBefore = Number(pre?.ver_before ?? 0);
      const stagedValid = Number(pre?.staged_valid ?? 0);
      const stagedTotal = Number(pre?.staged_total ?? 0);
      const afterCnt = Number(post?.after_cnt ?? 0);
      const verAfter = Number(post?.ver_after ?? 0);

      if (restoreActive > 0) {
        throw new RestoreInProgressError();
      }
      if (verBefore !== input.expectedVersion) {
        throw new MergeConflictRetryError();
      }
      if (stagedValid !== expectedCount || stagedTotal !== expectedCount) {
        throw new MergeStagingIncompleteError(
          `Staging incomplete for merge ${input.mergeId}: valid=${stagedValid}, total=${stagedTotal}, expected=${expectedCount}; 0 rows committed`,
        );
      }
      if (
        afterCnt - beforeCnt !== expectedCount ||
        verAfter !== verBefore + expectedCount
      ) {
        throw new MergeStagingIncompleteError(
          `Merge publish verification failed: inserted=${afterCnt - beforeCnt}, version_delta=${verAfter - verBefore}, expected=${expectedCount}`,
        );
      }

      return { imported: expectedCount, versionAfter: verAfter };
    } catch (err) {
      // Best-effort cleanup of staged rows on staging failure or rolled-back insert anomaly.
      await this.db
        .prepare("DELETE FROM merge_staging WHERE merge_id = ?")
        .bind(input.mergeId)
        .run()
        .catch(() => {});
      throw err;
    }
  }
}
