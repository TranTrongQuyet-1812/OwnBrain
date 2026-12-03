import {
  DEFAULT_SCENE,
  WILDCARD_SCENE,
  type DeviceToken,
  type Memory,
  type MemoryType,
  type TokenPermission,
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
}

const FTS_TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;

// Conservative function words (normalized unaccented Vietnamese + English) stripped
// from multi-token FTS5 OR queries so filler words cannot flood results or let weak
// current_scene matches outrank strong content matches in other scenes.
const SEARCH_STOPWORDS = new Set([
  // English function words
  "a",
  "an",
  "the",
  "and",
  "or",
  "of",
  "to",
  "in",
  "on",
  "at",
  "for",
  "with",
  "by",
  "from",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "it",
  "this",
  "that",
  "these",
  "those",
  "as",
  "what",
  "how",
  "when",
  "where",
  "which",
  "who",
  "why",
  "do",
  "does",
  "did",
  "can",
  "could",
  "should",
  "would",
  "my",
  "our",
  "your",
  "about",
  "into",
  // Vietnamese normalized function words
  "cua",
  "va",
  "la",
  "cho",
  "voi",
  "trong",
  "ve",
  "o",
  "vao",
  "cac",
  "nhung",
  "nay",
  "gi",
  "nao",
  "de",
  "thi",
  "toi",
  "minh",
  "tren",
  "tu",
  "den",
  "cach",
  "viec",
  "bao",
  "nhieu",
  "nhu",
  "tai",
  "sao",
  "xem",
]);

/**
 * Escapes `\`, `%`, and `_` for parameterized `LIKE ? ESCAPE '\'` queries so
 * wildcards in user input are matched literally.
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

/**
 * Extracts unique meaningful normalized tokens (filtering conservative Vietnamese
 * and English stopwords unless all tokens are stopwords).
 */
export function extractSearchTokens(normalizedQuery: string): string[] {
  const rawTokens = normalizedQuery.match(FTS_TOKEN_PATTERN);
  if (!rawTokens || rawTokens.length === 0) {
    return [];
  }

  const uniqueTokens = Array.from(new Set(rawTokens));
  const meaningful = uniqueTokens.filter(
    (token) => !SEARCH_STOPWORDS.has(token),
  );
  return meaningful.length > 0 ? meaningful : uniqueTokens;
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
  const { allowedScenes, scene, type, device, normalizedContains } = options;

  // Fail closed on empty scene scope.
  if (allowedScenes.length === 0) {
    return { impossible: true, sql: "", params: [] };
  }

  const hasWildcard = allowedScenes.includes(WILDCARD_SCENE);
  if (scene !== undefined && !hasWildcard && !allowedScenes.includes(scene)) {
    return { impossible: true, sql: "", params: [] };
  }

  const conditions: string[] = [];
  const params: SqlParam[] = [];

  if (scene !== undefined) {
    conditions.push(`${tableAlias}.scene = ?`);
    params.push(scene);
  } else if (!hasWildcard) {
    const placeholders = allowedScenes.map(() => "?").join(", ");
    conditions.push(`${tableAlias}.scene IN (${placeholders})`);
    params.push(...allowedScenes);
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
    conditions.push(`${tableAlias}.content_normalized LIKE ? ESCAPE '\\'`);
    params.push(`%${escapeLikePattern(normalizedContains)}%`);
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
  if (currentScene !== undefined) {
    return {
      sql: `CASE WHEN ${tableAlias}.scene = ? THEN 0 WHEN ${tableAlias}.scene = ? THEN 1 ELSE 2 END`,
      params: [currentScene, DEFAULT_SCENE],
    };
  }
  return {
    sql: `CASE WHEN ${tableAlias}.scene = ? THEN 1 ELSE 2 END`,
    params: [DEFAULT_SCENE],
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

export function isDuplicateMemoryConstraintError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  return err.message.includes(
    "UNIQUE constraint failed: memories.scene, memories.content_hash",
  );
}
