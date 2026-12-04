import {
  canonicalizeScene,
  DEFAULT_SCENE,
  WILDCARD_SCENE,
  type DeviceToken,
  type Memory,
  type MemorySearchResult,
  type MemoryType,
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
