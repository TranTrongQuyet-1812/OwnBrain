import type {
  DeviceToken,
  Memory,
  MemoryType,
  StorageDriver,
  WebSession,
} from "./types.js";

/**
 * Thrown by storage adapters when creating or updating a memory violates
 * the database-level `UNIQUE(scene, content_hash)` constraint.
 */
export class DuplicateMemoryError extends Error {
  readonly code = "DUPLICATE_MEMORY";
  readonly scene: string;
  readonly contentHash: string;

  constructor(scene: string, contentHash: string) {
    super(`Duplicate memory in scene "${scene}"`);
    this.name = "DuplicateMemoryError";
    this.scene = scene;
    this.contentHash = contentHash;
  }
}

export type CreateMemoryRecord = Omit<Memory, "superseded_by"> & {
  superseded_by?: string | null;
};

export interface UpdateMemoryMetadata {
  type?: MemoryType;
  scene?: string;
  priority?: number;
  superseded_by?: string | null;
  /** Canonical ISO-8601 UTC timestamp (`toISOString()`). */
  updated_at: string;
}

/**
 * Updating `content` requires recomputing and providing `content_normalized`
 * and `content_hash` together so stored derived columns never drift.
 */
export type UpdateMemoryRecord =
  | (UpdateMemoryMetadata & {
      content: string;
      content_normalized: string;
      content_hash: string;
    })
  | (UpdateMemoryMetadata & {
      content?: undefined;
      content_normalized?: undefined;
      content_hash?: undefined;
    });

/**
 * Full-text search query contract:
 * - `allowedScenes` semantics (enforced in SQL before `LIMIT`):
 *   - contains `"*"` (`WILDCARD_SCENE`): all scenes are accessible;
 *   - empty array `[]`: fail-closed, must return zero rows;
 *   - otherwise: only rows whose `scene` is in `allowedScenes`.
 * - Ranking order (enforced across both SQLite and D1 adapters):
 *   1. Matched distinct query token count descending for multi-token queries (`>= 2` query tokens):
 *      records matching more query tokens outrank partial matches even if a partial match is in `currentScene`.
 *      Candidate retrieval MUST consider both scene-prioritized rows and globally
 *      top-BM25 rows so high-cardinality matches in other scenes never drop a
 *      strong match in `currentScene` or `"General"`.
 *   2. Within the same matched token count, rank by 3-tier scene order:
 *      - `currentScene` (when provided)
 *      - `"General"` (`DEFAULT_SCENE`), if permitted by `allowedScenes` and `scene`
 *      - All other matching scenes
 *   3. Within each tier, order by combined BM25 relevance + `priority` weight descending,
 *      then `created_at` descending, then `id` ascending.
 */
export interface SearchMemoriesQuery {
  /** Normalized search query produced by the Vietnamese normalizer. */
  query: string;
  /** Mandatory scene scope: `"*"` = all scenes, `[]` = no access (0 rows). */
  allowedScenes: readonly string[];
  /** Strict scene filter when requested by the caller. */
  scene?: string;
  /** Preferred scene ranked ahead of General and other scenes. */
  currentScene?: string;
  type?: MemoryType;
  device?: string;
  /** When false/omitted, memories with `superseded_by IS NOT NULL` are hidden before LIMIT. */
  includeSuperseded?: boolean;
  limit: number;
}

export interface MemorySearchResult {
  memory: Memory;
  /** Higher score means a better match (adapters must invert negative SQLite BM25). */
  score: number;
}

/**
 * Paginated listing query contract:
 * - `allowedScenes` semantics (enforced in SQL before `LIMIT`/`OFFSET`):
 *   - contains `"*"` (`WILDCARD_SCENE`): all scenes are accessible;
 *   - empty array `[]`: fail-closed, must return `{ items: [], total: 0 }`;
 *   - otherwise: only rows whose `scene` is in `allowedScenes`.
 */
export interface ListMemoriesQuery {
  /** Mandatory scene scope: `"*"` = all scenes, `[]` = no access (0 rows). */
  allowedScenes: readonly string[];
  scene?: string;
  type?: MemoryType;
  device?: string;
  /**
   * Optional normalized substring filter on `content_normalized` applied in SQL
   * before `LIMIT`/`OFFSET` (used to pre-filter candidates for accented keyword
   * preview in `forget_memory`).
   */
  normalizedContains?: string;
  /** When false/omitted, memories with `superseded_by IS NOT NULL` are hidden before LIMIT/OFFSET and total count. */
  includeSuperseded?: boolean;
  limit: number;
  offset: number;
}

export interface ListMemoriesResult {
  items: Memory[];
  total: number;
}

export interface MemoryStats {
  total: number;
  byScene: Record<string, number>;
  byDevice: Record<string, number>;
}

export interface BatchCreateMemoriesResult {
  imported: number;
  skipped: number;
}

export type CreateDeviceTokenRecord = DeviceToken;
export type CreateWebSessionRecord = WebSession;

/**
 * Runtime-agnostic async storage contract shared by SQLite and Cloudflare D1.
 * - Every operation must execute without interactive transactions (D1 has none).
 * - All persisted timestamps must be canonical ISO-8601 UTC strings (`toISOString()`).
 * - Adapters must enforce `UNIQUE(scene, content_hash)` on `memories` and throw
 *   `DuplicateMemoryError` on constraint violations in both `createMemory` and
 *   `updateMemory`.
 * - Every `allowedScenes` parameter treats `"*"` as all scenes and `[]` as zero access.
 */
export interface StorageAdapter {
  readonly driver: StorageDriver;

  init(): Promise<void>;
  close(): Promise<void>;

  /** Inserts a memory; throws `DuplicateMemoryError` on `UNIQUE(scene, content_hash)` violation. */
  createMemory(record: CreateMemoryRecord): Promise<Memory>;
  /**
   * Bulk-inserts memories while skipping `UNIQUE(scene, content_hash)` duplicates.
   * Uses `D1.batch()` on Cloudflare D1 so large imports stay well below the 50-query free-tier limit.
   */
  createMemoriesBatch(
    records: readonly CreateMemoryRecord[],
  ): Promise<BatchCreateMemoriesResult>;
  getMemoryById(id: string): Promise<Memory | null>;
  getMemoriesByIds(ids: readonly string[]): Promise<Memory[]>;
  findMemoryByHash(scene: string, contentHash: string): Promise<Memory | null>;
  findMemoriesByHashes(
    pairs: readonly { scene: string; contentHash: string }[],
  ): Promise<Memory[]>;
  /** Lists distinct stored scene spellings ordered by earliest occurrence. */
  listDistinctScenes(): Promise<string[]>;
  /** Returns the existing stored spelling matching `scene` case-insensitively, or `null`. */
  resolveCanonicalScene(scene: string): Promise<string | null>;
  searchMemories(query: SearchMemoriesQuery): Promise<MemorySearchResult[]>;
  listMemories(query: ListMemoriesQuery): Promise<ListMemoriesResult>;
  /** Updates a memory; throws `DuplicateMemoryError` on `UNIQUE(scene, content_hash)` violation. */
  updateMemory(id: string, patch: UpdateMemoryRecord): Promise<Memory | null>;
  deleteMemory(id: string): Promise<boolean>;
  /** Deletes all memories (or only those matching `scene` case-insensitively) without modifying `device_tokens`. */
  clearMemories(scene?: string): Promise<number>;
  /** Returns counts scoped to `allowedScenes` (`"*"` = all, `[]` = all zeroes). */
  getMemoryStats(allowedScenes: readonly string[]): Promise<MemoryStats>;

  createToken(record: CreateDeviceTokenRecord): Promise<DeviceToken>;
  getTokenByHash(tokenHash: string): Promise<DeviceToken | null>;
  listTokens(): Promise<DeviceToken[]>;
  revokeToken(id: string, revokedAt: string): Promise<boolean>;
  touchTokenLastUsed(id: string, usedAt: string): Promise<void>;

  createWebSession(record: CreateWebSessionRecord): Promise<WebSession>;
  getWebSessionByHash(sessionHash: string): Promise<WebSession | null>;
  deleteWebSessionByHash(sessionHash: string): Promise<boolean>;
  deleteWebSessionsByTokenId(tokenId: string): Promise<number>;
  deleteExpiredWebSessions(nowIso: string): Promise<number>;
}
