import {
  canonicalizeScene,
  DuplicateMemoryError,
  InvalidSupersedeError,
  MemoryNotFoundError,
  type BatchCreateMemoriesResult,
  type CreateDeviceTokenRecord,
  type CreateMemoryRecord,
  type CreateWebSessionRecord,
  type DeviceToken,
  type ListMemoriesQuery,
  type ListMemoriesResult,
  type Memory,
  type MemorySearchResult,
  type MemoryStats,
  type SearchMemoriesQuery,
  type StorageAdapter,
  type UpdateMemoryRecord,
  type WebSession,
} from "../core/index.js";
import {
  buildChunkedMultiTokenFtsQueries,
  buildFtsMatchQuery,
  buildMemoryFilterClause,
  buildMultiTokenFtsSearchQuery,
  buildSceneTierExpression,
  extractSearchTokens,
  isDuplicateMemoryConstraintError,
  mapMemoryRow,
  mapTokenRow,
  mapWebSessionRow,
  MAX_SQL_TOKEN_BRANCHES,
  rankSearchRows,
  RELINK_SUPERSEDED_BEFORE_SCENE_CLEAR_SQL,
  selectTopChunkedCandidates,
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

  async createMemory(record: CreateMemoryRecord): Promise<Memory> {
    const supersededBy = record.superseded_by ?? null;
    try {
      await this.db
        .prepare(
          `INSERT INTO memories (
            id, content, type, scene, scene_key, priority, device, client,
            content_normalized, content_hash, superseded_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        )
        .run();
    } catch (err) {
      if (isDuplicateMemoryConstraintError(err)) {
        throw new DuplicateMemoryError(record.scene, record.content_hash);
      }
      throw err;
    }
    return { ...record, superseded_by: supersededBy };
  }

  async createMemoriesBatch(
    records: readonly CreateMemoryRecord[],
  ): Promise<BatchCreateMemoriesResult> {
    if (records.length === 0) {
      return { imported: 0, skipped: 0 };
    }

    // Pack 7 rows per multi-row INSERT statement (7 * 13 = 91 <= 100 D1 bind-parameter limit),
    // and bundle up to 1,000 rows (~143 statements) per atomic D1 batch() call (1 D1 query/chunk).
    // 20,000 items (max import_memory size) takes only 20 D1 queries (< 50 free-tier limit).
    const CHUNK_SIZE = 1_000;
    const ROWS_PER_STMT = 7;
    const rowPlaceholder = "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

    let imported = 0;
    let skipped = 0;

    for (let offset = 0; offset < records.length; offset += CHUNK_SIZE) {
      const chunk = records.slice(offset, offset + CHUNK_SIZE);
      const statements: D1PreparedStatementLike[] = [
        this.db.prepare("SELECT COUNT(*) AS total FROM memories"),
      ];

      for (let i = 0; i < chunk.length; i += ROWS_PER_STMT) {
        const group = chunk.slice(i, i + ROWS_PER_STMT);
        const placeholders = group.map(() => rowPlaceholder).join(", ");
        const sql = `INSERT OR IGNORE INTO memories (
          id, content, type, scene, scene_key, priority, device, client,
          content_normalized, content_hash, superseded_by, created_at, updated_at
        ) VALUES ${placeholders}`;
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
      const beforeTotal = Number(results[0]?.results[0]?.total ?? 0);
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
    const row = await this.db
      .prepare(`SELECT ${MEMORY_COLUMNS} FROM memories m WHERE m.id = ?`)
      .bind(id)
      .first<SqlRow>();
    return row ? mapMemoryRow(row) : null;
  }

  async getMemoriesByIds(ids: readonly string[]): Promise<Memory[]> {
    if (ids.length === 0) {
      return [];
    }
    const uniqueIds = Array.from(new Set(ids));
    const CHUNK_SIZE = 500;
    const statements: D1PreparedStatementLike[] = [];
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
    // Execute all lookup chunks in one D1 batch() call (1 D1 query total).
    const results = await this.db.batch<SqlRow>(statements);
    const out: Memory[] = [];
    for (const res of results) {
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
    const row = await this.db
      .prepare(
        `SELECT ${MEMORY_COLUMNS} FROM memories m WHERE m.scene_key = ? AND m.content_hash = ? ORDER BY m.row_id ASC LIMIT 1`,
      )
      .bind(canonicalizeScene(scene), contentHash)
      .first<SqlRow>();
    return row ? mapMemoryRow(row) : null;
  }

  async findMemoriesByHashes(
    pairs: readonly { scene: string; contentHash: string }[],
  ): Promise<Memory[]> {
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
    const statements: D1PreparedStatementLike[] = [];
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
    // Execute all hash lookup chunks in one D1 batch() call (1 D1 query total).
    const results = await this.db.batch<SqlRow>(statements);
    const out: Memory[] = [];
    for (const res of results) {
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
    const res = await this.db
      .prepare(
        "SELECT scene FROM memories GROUP BY scene ORDER BY MIN(row_id) ASC",
      )
      .all<SqlRow>();
    return res.results.map((row) => String(row.scene));
  }

  async resolveCanonicalScene(scene: string): Promise<string | null> {
    const row = await this.db
      .prepare(
        "SELECT scene FROM memories WHERE scene_key = ? ORDER BY row_id ASC LIMIT 1",
      )
      .bind(canonicalizeScene(scene))
      .first<SqlRow>();
    return row ? String(row.scene) : null;
  }

  async searchMemories(
    query: SearchMemoriesQuery,
  ): Promise<MemorySearchResult[]> {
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
          ftsQuery,
          queryTokens,
          tier,
          filter,
        });
        // Execute metadata query + all 64-token count chunks atomically in ONE D1 batch() call.
        const batchResults = await this.db.batch<SqlRow>([
          this.db.prepare(metaQuery.sql).bind(...metaQuery.params),
          ...chunkQueries.map((q) => this.db.prepare(q.sql).bind(...q.params)),
        ]);
        const metaRows = batchResults[0]?.results ?? [];
        if (metaRows.length > 0) {
          const chunkRowLists = batchResults
            .slice(1)
            .map((res) => res?.results ?? []);
          const topCandidates = selectTopChunkedCandidates(
            metaRows,
            chunkRowLists,
            query.limit,
          );
          if (topCandidates.length > 0) {
            const fullMemories = await this.getMemoriesByIds(
              topCandidates.map((c) => c.id),
            );
            const byId = new Map(fullMemories.map((m) => [m.id, m] as const));
            return topCandidates
              .map((c) => {
                const memory = byId.get(c.id);
                return memory ? { memory, score: c.score } : null;
              })
              .filter((item): item is MemorySearchResult => item !== null);
          }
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
          const res = await this.db
            .prepare(built.sql)
            .bind(...built.params)
            .all<SqlRow>();
          rows = res.results;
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
          const res = await this.db
            .prepare(sql)
            .bind(...params)
            .all<SqlRow>();
          rows = res.results;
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

    const res = await this.db
      .prepare(sql)
      .bind(...params)
      .all<SqlRow>();
    return res.results.map((row) => ({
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
      return { items: [], total: 0 };
    }

    const whereSql = filter.sql ? `WHERE ${filter.sql}` : "";
    // Bundle count + page rows into a single D1 batch() call (1 D1 query per page)
    // so exporting up to 20,000 memories stays well below D1's 50-query free-tier limit.
    const [countRes, rowsRes] = await this.db.batch<SqlRow>([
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

    try {
      if (typeof patch.superseded_by === "string") {
        // Atomically enforce that the replacement target is active in the exact same
        // D1 batch transaction as the UPDATE so concurrent writes cannot create cycles.
        const [updateRes, selfRes, targetRes] = await this.db.batch<SqlRow>([
          this.db
            .prepare(
              `UPDATE memories
               SET ${assignments.join(", ")}
               WHERE id = ?
                 AND EXISTS (
                   SELECT 1 FROM memories target
                   WHERE target.id = ?
                     AND target.id <> memories.id
                     AND target.superseded_by IS NULL
                 )
               RETURNING ${MEMORY_RETURNING_COLUMNS}`,
            )
            .bind(...params, id, patch.superseded_by),
          this.db.prepare("SELECT id FROM memories WHERE id = ?").bind(id),
          this.db
            .prepare("SELECT id, superseded_by FROM memories WHERE id = ?")
            .bind(patch.superseded_by),
        ]);

        const updatedRow = updateRes?.results[0];
        if (updatedRow) {
          return mapMemoryRow(updatedRow);
        }
        if ((selfRes?.results.length ?? 0) === 0) {
          return null;
        }
        if ((targetRes?.results.length ?? 0) === 0) {
          throw new MemoryNotFoundError();
        }
        throw new InvalidSupersedeError(
          "Replacement memory is already superseded and cannot supersede another memory",
        );
      }

      const res = await this.db
        .prepare(
          `UPDATE memories SET ${assignments.join(", ")} WHERE id = ? RETURNING ${MEMORY_RETURNING_COLUMNS}`,
        )
        .bind(...params, id)
        .all<SqlRow>();
      const updatedRow = res.results[0];
      return updatedRow ? mapMemoryRow(updatedRow) : null;
    } catch (err) {
      if (isDuplicateMemoryConstraintError(err)) {
        const existing = await this.getMemoryById(id);
        const targetScene = patch.scene ?? existing?.scene ?? "";
        const targetHash = patch.content_hash ?? existing?.content_hash ?? "";
        throw new DuplicateMemoryError(targetScene, targetHash);
      }
      throw err;
    }
  }

  async deleteMemory(id: string): Promise<boolean> {
    // Atomically relink superseded_by chains (A -> B -> C becomes A -> C when deleting B;
    // deleting head C clears superseded_by to NULL) and delete the target row in 1 D1 batch query.
    const [, deleteRes] = await this.db.batch<SqlRow>([
      this.db
        .prepare(
          `UPDATE memories
           SET superseded_by = CASE
             WHEN (SELECT superseded_by FROM memories WHERE id = ?) = id THEN NULL
             ELSE (SELECT superseded_by FROM memories WHERE id = ?)
           END
           WHERE superseded_by = ?`,
        )
        .bind(id, id, id),
      this.db
        .prepare("DELETE FROM memories WHERE id = ? RETURNING id")
        .bind(id),
    ]);
    return (deleteRes?.results.length ?? 0) > 0;
  }

  async clearMemories(scene?: string): Promise<number> {
    // D1's `meta.changes` includes FTS5 trigger shadow-table mutations, so count and delete
    // atomically in a single `batch()` transaction to return exact deleted memory rows.
    if (scene === undefined) {
      const [countRes] = await this.db.batch<SqlRow>([
        this.db.prepare("SELECT COUNT(*) AS total FROM memories"),
        this.db.prepare("DELETE FROM memories"),
      ]);
      return Number(countRes?.results[0]?.total ?? 0);
    }
    const targetKey = canonicalizeScene(scene);
    const [countRes] = await this.db.batch<SqlRow>([
      this.db
        .prepare("SELECT COUNT(*) AS total FROM memories WHERE scene_key = ?")
        .bind(targetKey),
      this.db
        .prepare(RELINK_SUPERSEDED_BEFORE_SCENE_CLEAR_SQL)
        .bind(targetKey, targetKey, targetKey, targetKey, targetKey),
      this.db
        .prepare("DELETE FROM memories WHERE scene_key = ?")
        .bind(targetKey),
    ]);
    return Number(countRes?.results[0]?.total ?? 0);
  }

  async getMemoryStats(allowedScenes: readonly string[]): Promise<MemoryStats> {
    const filter = buildMemoryFilterClause({ allowedScenes });
    if (filter.impossible) {
      return { total: 0, byScene: {}, byDevice: {} };
    }

    const whereSql = filter.sql ? `WHERE ${filter.sql}` : "";
    const deviceWhereSql = filter.sql
      ? `WHERE ${filter.sql} AND m.device IS NOT NULL`
      : "WHERE m.device IS NOT NULL";

    const [sceneRes, deviceRes] = await this.db.batch<SqlRow>([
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
}
