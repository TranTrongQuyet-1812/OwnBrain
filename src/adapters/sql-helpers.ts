import {
  canonicalizeScene,
  DEFAULT_SCENE,
  RestoreConflictError,
  WILDCARD_SCENE,
  type CreateMemoryRecord,
  type DeviceToken,
  type Memory,
  type MemorySearchResult,
  type MemoryType,
  type MergeDbMemoryMatch,
  type RestoreChunkRecordInput,
  type RestoreSession,
  type RestoreSessionStatus,
  type TokenPermission,
  type WebSession,
} from "../core/index.js";

export type SqlParam = string | number | null;

export interface SqlWhereClause {
  /** True when the scope/filter combination can never match any row (fail-closed). */
  impossible: boolean;
  /** Parameterized SQL predicate (without leading WHERE), or empty string if unrestricted. */
  sql: string;
  params: SqlParam[];
}

export interface MemoryFilterOptions {
  allowedScenes: readonly string[];
  scene?: string;
  type?: MemoryType;
  device?: string;
  normalizedContains?: string;
  includeSuperseded?: boolean;
}

const FTS_TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;
// Keeps total SQL bind parameters well below Cloudflare D1's 100-parameter limit
// (64 token checks + 1 OR query + <=2 scene tier + <=4 filters + 1 LIMIT = <=72 params).
export const MAX_SQL_TOKEN_BRANCHES = 64;

export interface SqlPreparedQuery {
  sql: string;
  params: SqlParam[];
}

/**
 * Builds a single exact-ranking FTS5 query for multi-token searches (`2 .. 64` tokens)
 * that computes distinct matched query token count in SQL BEFORE `LIMIT` via
 * uncorrelated FTS5 `IN (SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?)`
 * checks (zero `UNION ALL` compound SELECTs, zero extra JOIN tables, well under D1's
 * 100-bind-parameter and compound-SELECT limits).
 *
 * Works identically on SQLite and Cloudflare D1 with zero candidate-cutoff truncation,
 * guaranteeing that top-K is always a strict prefix of top-(K+M) regardless of dataset size.
 */
export function buildMultiTokenFtsSearchQuery(options: {
  memoryColumns: string;
  ftsQuery: string;
  queryTokens: readonly string[];
  tier: { sql: string; params: SqlParam[] };
  filter: { sql: string; params: SqlParam[] };
  limit: number;
}): SqlPreparedQuery {
  const { memoryColumns, ftsQuery, queryTokens, tier, filter, limit } = options;
  const matchedCountExpr = queryTokens
    .map(
      () =>
        "(CASE WHEN fc.row_id IN (SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?) THEN 1 ELSE 0 END)",
    )
    .join(" + ");
  const whereSql = filter.sql ? `WHERE ${filter.sql}` : "";

  const sql = `
    WITH fts_candidates AS (
      SELECT
        memories_fts.rowid AS row_id,
        MAX(0.0, -bm25(memories_fts)) AS bm25_score
      FROM memories_fts
      WHERE memories_fts MATCH ?
    )
    SELECT
      ${memoryColumns},
      (${tier.sql}) AS scene_tier,
      (fc.bm25_score + (m.priority / 100.0)) AS score,
      (${matchedCountExpr}) AS matched_count
    FROM fts_candidates fc
    JOIN memories m ON m.row_id = fc.row_id
    ${whereSql}
    ORDER BY matched_count DESC, scene_tier ASC, score DESC, m.created_at DESC, m.id ASC
    LIMIT ?
  `;

  const params: SqlParam[] = [
    ftsQuery,
    ...tier.params,
    ...queryTokens.map((token) => `"${token}"`),
    ...filter.params,
    limit,
  ];

  return { sql, params };
}

/**
 * Builds chunked exact-counting FTS5 queries for queries exceeding `MAX_SQL_TOKEN_BRANCHES`
 * (`> 64` unique tokens) so EVERY query token is counted BEFORE cutting at `limit` while
 * every individual SQL statement stays under Cloudflare D1's 100-bind-parameter limit.
 *
 * Includes all memory columns in `metaQuery` so ranking AND returned memory content are
 * read from the exact same atomic transaction (`db.batch()` on D1, `BEGIN DEFERRED` on SQLite).
 */
export function buildChunkedMultiTokenFtsQueries(options: {
  memoryColumns: string;
  ftsQuery: string;
  queryTokens: readonly string[];
  tier: { sql: string; params: SqlParam[] };
  filter: { sql: string; params: SqlParam[] };
}): { metaQuery: SqlPreparedQuery; chunkQueries: SqlPreparedQuery[] } {
  const { memoryColumns, ftsQuery, queryTokens, tier, filter } = options;
  const whereSql = filter.sql ? `WHERE ${filter.sql}` : "";

  const metaQuery: SqlPreparedQuery = {
    sql: `
      WITH fts_candidates AS (
        SELECT
          memories_fts.rowid AS row_id,
          MAX(0.0, -bm25(memories_fts)) AS bm25_score
        FROM memories_fts
        WHERE memories_fts MATCH ?
      )
      SELECT
        m.row_id AS row_id,
        ${memoryColumns},
        (${tier.sql}) AS scene_tier,
        (fc.bm25_score + (m.priority / 100.0)) AS score
      FROM fts_candidates fc
      JOIN memories m ON m.row_id = fc.row_id
      ${whereSql}
    `,
    params: [ftsQuery, ...tier.params, ...filter.params],
  };

  const chunkQueries: SqlPreparedQuery[] = [];
  for (let offset = 0; offset < queryTokens.length; offset += MAX_SQL_TOKEN_BRANCHES) {
    const chunk = queryTokens.slice(offset, offset + MAX_SQL_TOKEN_BRANCHES);
    const expr = chunk
      .map(
        () =>
          "(CASE WHEN fc.row_id IN (SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?) THEN 1 ELSE 0 END)",
      )
      .join(" + ");
    chunkQueries.push({
      sql: `
        WITH fts_candidates AS (
          SELECT memories_fts.rowid AS row_id
          FROM memories_fts
          WHERE memories_fts MATCH ?
        )
        SELECT
          fc.row_id AS row_id,
          (${expr}) AS chunk_count
        FROM fts_candidates fc
        JOIN memories m ON m.row_id = fc.row_id
        ${whereSql}
      `,
      params: [
        ftsQuery,
        ...chunk.map((token) => `"${token}"`),
        ...filter.params,
      ],
    });
  }

  return { metaQuery, chunkQueries };
}

/**
 * Aggregates exact per-chunk matched token counts across all chunks and returns the
 * top-`limit` `MemorySearchResult`s directly from the same atomic snapshot.
 */
export function rankChunkedSearchRows(
  metaRows: readonly SqlRow[],
  chunkRowLists: readonly (readonly SqlRow[])[],
  limit: number,
): MemorySearchResult[] {
  if (metaRows.length === 0 || limit <= 0) {
    return [];
  }

  const totalByRowId = new Map<number, number>();
  for (const chunkRows of chunkRowLists) {
    for (const row of chunkRows) {
      const rowId = Number(row.row_id);
      totalByRowId.set(rowId, (totalByRowId.get(rowId) ?? 0) + Number(row.chunk_count));
    }
  }

  const ranked = metaRows.map((row) => ({
    row,
    id: String(row.id),
    createdAt: String(row.created_at),
    sceneTier: Number(row.scene_tier),
    score: Number(row.score),
    matchedCount: totalByRowId.get(Number(row.row_id)) ?? 0,
  }));

  ranked.sort((a, b) => {
    if (b.matchedCount !== a.matchedCount) {
      return b.matchedCount - a.matchedCount;
    }
    if (a.sceneTier !== b.sceneTier) {
      return a.sceneTier - b.sceneTier;
    }
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    if (b.createdAt !== a.createdAt) {
      return b.createdAt.localeCompare(a.createdAt);
    }
    return a.id.localeCompare(b.id);
  });

  return ranked.slice(0, limit).map(({ row, score }) => ({
    memory: mapMemoryRow(row),
    score,
  }));
}

/**
 * Escapes `\`, `%`, and `_` for parameterized `LIKE ? ESCAPE '\'` queries so
 * wildcards in user input are matched literally.
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

/**
 * Extracts unique normalized tokens for FTS5 matching. Stopword filtering happens
 * earlier in `src/core/normalize.ts` on accented text so unaccented Vietnamese
 * homographs (`thi`, `sao`, `an`, `o`, `de`, `va`, `the`) are never dropped here.
 */
export function extractSearchTokens(normalizedQuery: string): string[] {
  const rawTokens = normalizedQuery.match(FTS_TOKEN_PATTERN);
  if (!rawTokens || rawTokens.length === 0) {
    return [];
  }
  return Array.from(new Set(rawTokens));
}

/**
 * Counts how many distinct query tokens appear in `contentNormalized`.
 */
export function countMatchedSearchTokens(
  contentNormalized: string,
  queryTokens: readonly string[],
): number {
  if (queryTokens.length === 0) {
    return 0;
  }
  const contentTokens = new Set(contentNormalized.match(FTS_TOKEN_PATTERN) ?? []);
  let matched = 0;
  for (const token of queryTokens) {
    if (contentTokens.has(token)) {
      matched++;
    }
  }
  return matched;
}

/**
 * Builds a safe FTS5 MATCH expression by extracting Unicode letter/digit tokens,
 * removing common Vietnamese/English stopwords (falling back to all tokens if every
 * token is a stopword), quoting each unique token as a literal, and joining with `OR`.
 * Quoting neutralizes FTS5 operators (`OR`, `AND`, `NOT`, `NEAR`) and syntax characters.
 * Returns `null` when no alphanumeric tokens exist (caller should use LIKE fallback).
 */
export function buildFtsMatchQuery(normalizedQuery: string): string | null {
  const selected = extractSearchTokens(normalizedQuery);
  if (selected.length === 0) {
    return null;
  }
  return selected.map((token) => `"${token}"`).join(" OR ");
}

/**
 * Builds parameterized SQL predicates enforcing `allowedScenes` and optional
 * filters directly inside SQL before `LIMIT`/`OFFSET`.
 */
export function buildMemoryFilterClause(
  options: MemoryFilterOptions,
  tableAlias = "m",
): SqlWhereClause {
  const {
    allowedScenes,
    scene,
    type,
    device,
    normalizedContains,
    includeSuperseded = false,
  } = options;

  // Fail closed on empty scene scope.
  if (allowedScenes.length === 0) {
    return { impossible: true, sql: "", params: [] };
  }

  const hasWildcard = allowedScenes.includes(WILDCARD_SCENE);
  const allowedSceneKeys = hasWildcard
    ? []
    : Array.from(new Set(allowedScenes.map(canonicalizeScene)));
  const requestedSceneKey =
    scene !== undefined ? canonicalizeScene(scene) : undefined;

  if (
    requestedSceneKey !== undefined &&
    !hasWildcard &&
    !allowedSceneKeys.includes(requestedSceneKey)
  ) {
    return { impossible: true, sql: "", params: [] };
  }

  const conditions: string[] = [];
  const params: SqlParam[] = [];

  if (requestedSceneKey !== undefined) {
    conditions.push(`${tableAlias}.scene_key = ?`);
    params.push(requestedSceneKey);
  } else if (!hasWildcard) {
    if (allowedSceneKeys.length === 1) {
      conditions.push(`${tableAlias}.scene_key = ?`);
      params.push(allowedSceneKeys[0]!);
    } else {
      // Pass all allowed scene keys as a single JSON array parameter via `json_each(?)`
      // so tokens with up to 100 scenes stay well under Cloudflare D1's 100-bind-parameter limit.
      conditions.push(
        `${tableAlias}.scene_key IN (SELECT value FROM json_each(?))`,
      );
      params.push(JSON.stringify(allowedSceneKeys));
    }
  }

  if (type !== undefined) {
    conditions.push(`${tableAlias}.type = ?`);
    params.push(type);
  }

  if (device !== undefined) {
    conditions.push(`${tableAlias}.device = ?`);
    params.push(device);
  }

  if (normalizedContains !== undefined && normalizedContains.length > 0) {
    // Use INSTR(...) instead of LIKE so patterns > 50 bytes never trigger Cloudflare D1's
    // 50-byte LIKE limit and `%`, `_`, `\` are matched literally.
    conditions.push(`INSTR(${tableAlias}.content_normalized, ?) > 0`);
    params.push(normalizedContains.toLowerCase());
  }

  if (!includeSuperseded) {
    conditions.push(`${tableAlias}.superseded_by IS NULL`);
  }

  return {
    impossible: false,
    sql: conditions.join(" AND "),
    params,
  };
}

/**
 * Builds the parameterized `CASE` expression implementing the 3-tier scene
 * ranking order (`currentScene` -> `General` -> other scenes) inside SQL.
 */
export function buildSceneTierExpression(
  currentScene: string | undefined,
  tableAlias = "m",
): { sql: string; params: SqlParam[] } {
  const defaultKey = canonicalizeScene(DEFAULT_SCENE);
  if (currentScene !== undefined) {
    return {
      sql: `CASE WHEN ${tableAlias}.scene_key = ? THEN 0 WHEN ${tableAlias}.scene_key = ? THEN 1 ELSE 2 END`,
      params: [canonicalizeScene(currentScene), defaultKey],
    };
  }
  return {
    sql: `CASE WHEN ${tableAlias}.scene_key = ? THEN 1 ELSE 2 END`,
    params: [defaultKey],
  };
}

export type SqlRow = Record<string, unknown>;

export function mapMemoryRow(row: SqlRow): Memory {
  return {
    id: String(row.id),
    content: String(row.content),
    type: String(row.type) as MemoryType,
    scene: String(row.scene),
    priority: Number(row.priority),
    device: row.device == null ? null : String(row.device),
    client: row.client == null ? null : String(row.client),
    content_normalized: String(row.content_normalized),
    content_hash: String(row.content_hash),
    superseded_by: row.superseded_by == null ? null : String(row.superseded_by),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function mapTokenRow(row: SqlRow): DeviceToken {
  const parsedScenes = JSON.parse(String(row.allowed_scenes)) as unknown;
  const allowedScenes = Array.isArray(parsedScenes)
    ? parsedScenes.filter((s): s is string => typeof s === "string")
    : [];

  return {
    id: String(row.id),
    name: String(row.name),
    token_hash: String(row.token_hash),
    allowed_scenes: allowedScenes,
    permissions: String(row.permissions) as TokenPermission,
    expires_at: row.expires_at == null ? null : String(row.expires_at),
    revoked_at: row.revoked_at == null ? null : String(row.revoked_at),
    last_used_at: row.last_used_at == null ? null : String(row.last_used_at),
    created_at: String(row.created_at),
  };
}

export const RESTORE_SESSION_COLUMNS =
  "id, file_fingerprint, status, batch_size, max_batch_bytes, total_items, total_batches, next_batch_index, expected_active_count, expected_links_count, expected_manifest_hash, require_source_check, source_scope_scene, started_at, updated_at, finished_at";

export const ACTIVE_RESTORE_CHECK_SQL =
  "SELECT id FROM restore_sessions WHERE status = 'in_progress' LIMIT 1";

export const NO_ACTIVE_RESTORE_PREDICATE =
  "NOT EXISTS (SELECT 1 FROM restore_sessions WHERE status = 'in_progress')";

export const MEMORIES_VERSION_SELECT_SQL =
  "SELECT COALESCE((SELECT int_value FROM storage_meta WHERE key = 'memories_version'), 0) AS version";

export const MERGE_MATCH_SELECT_COLUMNS =
  "m.id, m.scene, m.scene_key, m.content_hash, m.superseded_by, t.scene_key AS target_scene_key, t.content_hash AS target_content_hash";

export function mapMergeDbMemoryMatchRow(row: SqlRow): MergeDbMemoryMatch {
  return {
    id: String(row.id),
    scene: String(row.scene),
    scene_key: String(row.scene_key),
    content_hash: String(row.content_hash),
    superseded_by: row.superseded_by == null ? null : String(row.superseded_by),
    target_scene_key:
      row.target_scene_key == null ? null : String(row.target_scene_key),
    target_content_hash:
      row.target_content_hash == null ? null : String(row.target_content_hash),
  };
}

export function mapRestoreSessionRow(row: SqlRow): RestoreSession {
  return {
    id: String(row.id),
    file_fingerprint: String(row.file_fingerprint),
    status: String(row.status) as RestoreSessionStatus,
    batch_size: Number(row.batch_size),
    max_batch_bytes: Number(row.max_batch_bytes),
    total_items: Number(row.total_items),
    total_batches: Number(row.total_batches),
    next_batch_index: Number(row.next_batch_index),
    expected_active_count: Number(row.expected_active_count),
    expected_links_count: Number(row.expected_links_count),
    expected_manifest_hash: String(row.expected_manifest_hash),
    require_source_check: Number(row.require_source_check) === 1,
    source_scope_scene:
      row.source_scope_scene == null ? null : String(row.source_scope_scene),
    started_at: String(row.started_at),
    updated_at: String(row.updated_at),
    finished_at: row.finished_at == null ? null : String(row.finished_at),
  };
}

/**
 * Resolves `superseded_target` Q3 references for every record in a Restore chunk using:
 * 1. Pre-assigned IDs of other records within the same chunk (e.g. A -> B -> C in 1 batch),
 * 2. Real DB IDs of targets committed in earlier chunks (e.g. A -> B -> C across 3 batches).
 * Rejects immediately with `RESTORE_DEPENDENCY_MISSING` if any target cannot be resolved.
 */
export function resolveChunkSupersededTargets(
  records: readonly RestoreChunkRecordInput[],
  priorDbTargets: readonly Memory[],
): CreateMemoryRecord[] {
  const inChunkIdByKey = new Map<string, string>();
  for (const record of records) {
    const key = `${canonicalizeScene(record.scene)}\u0000${record.content_hash}`;
    inChunkIdByKey.set(key, record.id);
  }

  const dbIdByKey = new Map<string, string>();
  for (const existing of priorDbTargets) {
    const key = `${canonicalizeScene(existing.scene)}\u0000${existing.content_hash}`;
    if (!dbIdByKey.has(key)) {
      dbIdByKey.set(key, existing.id);
    }
  }

  return records.map((record) => {
    let supersededBy: string | null = null;
    if (record.superseded_target !== null) {
      const targetKey = `${canonicalizeScene(record.superseded_target.scene)}\u0000${record.superseded_target.content_hash}`;
      const resolvedId =
        inChunkIdByKey.get(targetKey) ?? dbIdByKey.get(targetKey);
      if (!resolvedId) {
        throw new RestoreConflictError(
          "RESTORE_DEPENDENCY_MISSING",
          "Restore chunk references a superseded_by target that does not exist in this chunk or prior committed chunks",
        );
      }
      if (resolvedId === record.id) {
        throw new RestoreConflictError(
          "RESTORE_DEPENDENCY_MISSING",
          "Restore chunk record cannot supersede itself",
        );
      }
      supersededBy = resolvedId;
    }

    return {
      id: record.id,
      content: record.content,
      type: record.type,
      scene: record.scene,
      priority: record.priority,
      device: record.device,
      client: record.client,
      content_normalized: record.content_normalized,
      content_hash: record.content_hash,
      superseded_by: supersededBy,
      created_at: record.created_at,
      updated_at: record.updated_at,
    };
  });
}

export function mapWebSessionRow(row: SqlRow): WebSession {
  return {
    id: String(row.id),
    session_hash: String(row.session_hash),
    token_id: String(row.token_id),
    expires_at: String(row.expires_at),
    created_at: String(row.created_at),
  };
}

/**
 * Shared deterministic ranking across both `SQLiteAdapter` and `D1Adapter`:
 * 1. Distinct matched query token count descending (for multi-token queries)
 * 2. Scene tier ascending (`currentScene` -> `General` -> other)
 * 3. Combined BM25 + priority score descending
 * 4. `created_at` descending, then `id` ascending
 */
export function rankSearchRows(
  rows: readonly SqlRow[],
  queryTokens: readonly string[],
  limit: number,
): MemorySearchResult[] {
  const isMultiToken = queryTokens.length >= 2;
  const ranked = rows.map((row) => {
    const memory = mapMemoryRow(row);
    const matchedCount = isMultiToken
      ? countMatchedSearchTokens(memory.content_normalized, queryTokens)
      : 1;
    return {
      memory,
      score: Number(row.score),
      sceneTier: Number(row.scene_tier),
      matchedCount,
    };
  });

  ranked.sort((a, b) => {
    if (b.matchedCount !== a.matchedCount) {
      return b.matchedCount - a.matchedCount;
    }
    if (a.sceneTier !== b.sceneTier) {
      return a.sceneTier - b.sceneTier;
    }
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    if (b.memory.created_at !== a.memory.created_at) {
      return b.memory.created_at.localeCompare(a.memory.created_at);
    }
    return a.memory.id.localeCompare(b.memory.id);
  });

  return ranked.slice(0, limit).map(({ memory, score }) => ({
    memory,
    score,
  }));
}

/**
 * Atomically relinks surviving memories whose `superseded_by` points into a scene
 * being cleared (`scene_key = ?`) onto the first surviving replacement further down
 * the chain (or `NULL` if the chain terminates inside the cleared scene or would loop).
 * Requires binding `targetSceneKey` 5 times in order.
 */
export const RELINK_SUPERSEDED_BEFORE_SCENE_CLEAR_SQL = `
  WITH RECURSIVE resolved(start_id, target_id, visited) AS (
    SELECT
      m.id AS start_id,
      m.superseded_by AS target_id,
      ',' || m.id || ',' AS visited
    FROM memories m
    WHERE m.scene_key = ?
    UNION ALL
    SELECT
      r.start_id,
      next_m.superseded_by AS target_id,
      r.visited || next_m.id || ','
    FROM resolved r
    JOIN memories next_m ON next_m.id = r.target_id
    WHERE next_m.scene_key = ?
      AND INSTR(r.visited, ',' || next_m.id || ',') = 0
  ),
  final_target AS (
    SELECT
      r.start_id,
      CASE WHEN next_m.id IS NULL THEN NULL ELSE r.target_id END AS target_id
    FROM resolved r
    LEFT JOIN memories next_m ON next_m.id = r.target_id
    WHERE r.target_id IS NULL
       OR next_m.id IS NULL
       OR next_m.scene_key <> ?
  )
  UPDATE memories
  SET superseded_by = CASE
    WHEN (SELECT ft.target_id FROM final_target ft WHERE ft.start_id = memories.superseded_by) = memories.id THEN NULL
    ELSE (SELECT ft.target_id FROM final_target ft WHERE ft.start_id = memories.superseded_by)
  END
  WHERE scene_key <> ?
    AND superseded_by IN (SELECT id FROM memories WHERE scene_key = ?)
    AND NOT EXISTS (SELECT 1 FROM restore_sessions WHERE status = 'in_progress')
`;

export function isDuplicateMemoryConstraintError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const needle =
    "UNIQUE constraint failed: memories.scene, memories.content_hash";
  if (err.message.includes(needle)) {
    return true;
  }
  const cause = (err as { cause?: unknown }).cause;
  return cause instanceof Error && cause.message.includes(needle);
}
