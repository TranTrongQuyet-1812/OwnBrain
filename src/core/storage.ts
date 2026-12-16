import type {
  DeviceToken,
  Memory,
  MemoryType,
  RestoreSession,
  RestoreTargetRef,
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

/**
 * Thrown when scoped export detects concurrent mutations and cannot obtain a
 * consistent single-snapshot read after bounded retries.
 */
export class ExportConflictError extends Error {
  readonly code = "EXPORT_CONFLICT";

  constructor(
    message = "Memories changed during export; please retry to obtain a consistent snapshot",
  ) {
    super(message);
    this.name = "ExportConflictError";
  }
}

/**
 * Thrown by storage adapters and core tools whenever a restore session is active
 * (`status = 'in_progress'`), blocking all normal AI memory reads, writes, and deletes
 * until an admin completes integrity verification or aborts the session (Q11.10).
 */
export class RestoreInProgressError extends Error {
  readonly code = "RESTORE_IN_PROGRESS";
  readonly sessionId?: string;

  constructor(
    message = "Store is locked while a restore session is in progress; contact an admin to resume or abort",
    sessionId?: string,
  ) {
    super(message);
    this.name = "RestoreInProgressError";
    this.sessionId = sessionId;
  }
}

/**
 * Thrown when attempting to start a new Restore on a target store that already
 * contains memories (Q11.7 — Restore never deletes or overwrites existing target data).
 */
export class RestoreTargetNotEmptyError extends Error {
  readonly code = "RESTORE_TARGET_NOT_EMPTY";

  constructor(
    message = "Restore requires an empty memory store (or resuming an in-progress restore for the same file)",
  ) {
    super(message);
    this.name = "RestoreTargetNotEmptyError";
  }
}

export type RestoreConflictCode =
  | "RESTORE_IN_PROGRESS_DIFFERENT_FILE"
  | "RESTORE_BATCH_OUT_OF_ORDER"
  | "RESTORE_SESSION_NOT_ACTIVE"
  | "RESTORE_DEPENDENCY_MISSING"
  | "RESTORE_VERIFICATION_FAILED"
  | "RESTORE_SOURCE_CHECK_REQUIRED"
  | "RESTORE_SOURCE_SCOPE_MISMATCH";

export class RestoreConflictError extends Error {
  readonly code: RestoreConflictCode;

  constructor(code: RestoreConflictCode, message: string) {
    super(message);
    this.name = "RestoreConflictError";
    this.code = code;
  }
}

export class RestoreFileInvalidError extends Error {
  readonly code = "RESTORE_FILE_INVALID";
  readonly details: readonly string[];

  constructor(message: string, details: readonly string[] = []) {
    super(message);
    this.name = "RestoreFileInvalidError";
    this.details = details;
  }
}

/**
 * Thrown when the target store's `memories_version` changed between the Q10 Merge
 * conflict-lookup snapshot and the atomic publish transaction (HTTP 409).
 */
export class MergeConflictRetryError extends Error {
  readonly code = "MERGE_CONFLICT_RETRY";

  constructor(
    message = "Target memories changed concurrently during merge; zero records were committed — please retry",
  ) {
    super(message);
    this.name = "MergeConflictRetryError";
  }
}

/**
 * Thrown when `merge_staging` is incomplete or inconsistent at the moment of atomic
 * Q10 Merge publish on D1 (zero records committed to `memories`, HTTP 409).
 */
export class MergeStagingIncompleteError extends Error {
  readonly code = "MERGE_STAGING_INCOMPLETE";

  constructor(
    message = "Staged merge rows were incomplete at publish time; zero records were committed — please retry",
  ) {
    super(message);
    this.name = "MergeStagingIncompleteError";
  }
}

export type CreateMemoryRecord = Omit<Memory, "superseded_by"> & {
  superseded_by?: string | null;
};

export interface RememberMemoryAtomicInput {
  /** Candidate record to insert if no Q3 `(scene_key, content_hash)` match exists. */
  record: CreateMemoryRecord;
  /** Canonical lowercase NFC scene key (`canonicalizeScene(record.scene)`). */
  sceneKey: string;
  /** Optional existing memory ID to mark as superseded by the winning active record. */
  supersedesId?: string;
  /** Expected `scene_key` of `supersedesId` verified by Core authorization before write. */
  expectedSupersedesSceneKey?: string;
}

export type RememberMemoryAtomicResult =
  | {
      status: "created" | "reactivated" | "duplicate";
      memory: Memory;
      supersededUpdated: boolean;
    }
  | {
      status: "supersedes_not_found";
    };

export interface UpdateMemoryMetadata {
  type?: MemoryType;
  scene?: string;
  priority?: number;
  superseded_by?: string | null;
  /** Canonical ISO-8601 UTC timestamp (`toISOString()`). */
  updated_at: string;
  /** Expected `scene_key` of the target row verified inside the write transaction against TOCTOU scene moves. */
  expected_scene_key?: string;
  /** Expected `scene_key` of `superseded_by` replacement verified atomically at write time. */
  expected_superseded_by_scene_key?: string;
}

export interface DeleteMemoryOptions {
  /** Expected `scene_key` verified atomically inside the delete+relink transaction. */
  expectedSceneKey?: string;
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

export interface ActiveRestoreSessionInfo {
  session: RestoreSession;
  currentMemoryCount: number;
}

export interface StartOrResumeRestoreInput {
  id: string;
  file_fingerprint: string;
  batch_size: number;
  max_batch_bytes: number;
  total_items: number;
  total_batches: number;
  expected_active_count: number;
  expected_links_count: number;
  expected_manifest_hash: string;
  require_source_check: boolean;
  source_scope_scene: string | null;
  /** True when the caller explicitly requested a verification scope (`null` = full store, or scene name). */
  source_scope_scene_specified?: boolean;
  now_iso: string;
}

export interface StartOrResumeRestoreResult {
  session: RestoreSession;
  resumed: boolean;
  currentMemoryCount: number;
}

export interface RestoreChunkRecordInput {
  id: string;
  content: string;
  type: MemoryType;
  scene: string;
  priority: number;
  device: string | null;
  client: string | null;
  content_normalized: string;
  content_hash: string;
  /** Q3 target reference for cross-batch or in-batch superseded_by resolution (null if active). */
  superseded_target: RestoreTargetRef | null;
  created_at: string;
  updated_at: string;
}

export interface ApplyRestoreChunkInput {
  session_id: string;
  file_fingerprint: string;
  batch_index: number;
  records: readonly RestoreChunkRecordInput[];
  now_iso: string;
}

export interface ApplyRestoreChunkResult {
  status: "applied" | "already_applied";
  imported: number;
  skipped: number;
  next_batch_index: number;
  total_batches: number;
}

export interface RestoreSnapshotResult {
  session: RestoreSession;
  memories: Memory[];
}

export interface MergeLookupInput {
  contentHashes: readonly string[];
  externalIds: readonly string[];
}

export interface MergeDbMemoryMatch {
  id: string;
  scene: string;
  scene_key: string;
  content_hash: string;
  superseded_by: string | null;
  target_scene_key: string | null;
  target_content_hash: string | null;
}

export interface MergeLookupSnapshot {
  memoriesVersion: number;
  distinctScenes: string[];
  matchedByHash: MergeDbMemoryMatch[];
  externalById: MergeDbMemoryMatch[];
}

export interface PublishMergeRecordsInput {
  mergeId: string;
  expectedVersion: number;
  records: readonly CreateMemoryRecord[];
  nowEpochSeconds: number;
}

export interface PublishMergeRecordsResult {
  imported: number;
  versionAfter: number;
}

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
   * Atomically creates, reactivates, or reuses the Q3 `(scene_key, content_hash)` winner
   * and links an optional `supersedesId -> winner.id` inside a single storage transaction
   * (`BEGIN IMMEDIATE` on SQLite, single `db.batch()` on Cloudflare D1).
   * Skips no-op `supersedes` updates when the target already points to the winning record.
   */
  rememberMemoryAtomic(
    input: RememberMemoryAtomicInput,
  ): Promise<RememberMemoryAtomicResult>;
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
  deleteMemory(id: string, options?: DeleteMemoryOptions): Promise<boolean>;
  /** Deletes all memories (or only those matching `scene` case-insensitively) without modifying `device_tokens`. */
  clearMemories(scene?: string): Promise<number>;
  /** Returns counts scoped to `allowedScenes` (`"*"` = all, `[]` = all zeroes). */
  getMemoryStats(allowedScenes: readonly string[]): Promise<MemoryStats>;

  createToken(record: CreateDeviceTokenRecord): Promise<DeviceToken>;
  getTokenById(id: string): Promise<DeviceToken | null>;
  getTokenByHash(tokenHash: string): Promise<DeviceToken | null>;
  listTokens(): Promise<DeviceToken[]>;
  revokeToken(id: string, revokedAt: string): Promise<boolean>;
  touchTokenLastUsed(id: string, usedAt: string): Promise<void>;

  createWebSession(record: CreateWebSessionRecord): Promise<WebSession>;
  getWebSessionByHash(sessionHash: string): Promise<WebSession | null>;
  deleteWebSessionByHash(sessionHash: string): Promise<boolean>;
  deleteWebSessionsByTokenId(tokenId: string): Promise<number>;
  deleteExpiredWebSessions(nowIso: string): Promise<number>;

  /** Returns the active `in_progress` restore session and actual memory row count, or `null`. */
  getActiveRestoreSession(): Promise<ActiveRestoreSessionInfo | null>;
  /**
   * Atomically starts a new restore session on an empty memory store, or resumes an existing
   * `in_progress` session with the exact same `file_fingerprint`.
   */
  startOrResumeRestoreSession(
    input: StartOrResumeRestoreInput,
  ): Promise<StartOrResumeRestoreResult>;
  /**
   * Atomically validates session state + batch order (`0 <= batch_index < total_batches`),
   * resolves in-chunk and prior-chunk `superseded_target` IDs, inserts chunk rows, and
   * advances `next_batch_index` inside a single storage transaction / D1 batch.
   */
  applyRestoreChunk(
    input: ApplyRestoreChunkInput,
  ): Promise<ApplyRestoreChunkResult>;
  /** Reads the active restore session and all memories in one atomic snapshot while still locked. */
  readRestoreSnapshot(sessionId: string): Promise<RestoreSnapshotResult | null>;
  /**
   * Atomically completes and unlocks an active restore session ONLY when
   * `next_batch_index = total_batches`, `COUNT(*) FROM memories = total_items`, AND
   * either `require_source_check = 0` or `options.allowWhenSourceCheckRequired === true`.
   */
  completeRestoreSession(
    sessionId: string,
    finishedAt: string,
    options?: { allowWhenSourceCheckRequired?: boolean },
  ): Promise<boolean>;
  /**
   * Atomically deletes partial memories belonging to `sessionId` and marks `sessionId`
   * as `aborted` ONLY when `sessionId` is still `in_progress`. Never touches tokens/sessions.
   */
  abortRestoreSession(sessionId: string, finishedAt: string): Promise<boolean>;

  /**
   * Reads `memories_version`, existing scene spellings, hash matches (with `LEFT JOIN` to
   * their `superseded_by` target's Q3 key), and external IDs in ONE atomic snapshot (guarded
   * against active restore sessions).
   */
  readMergeLookupSnapshot(input: MergeLookupInput): Promise<MergeLookupSnapshot>;

  /**
   * Atomically publishes clean Q10 Merge records ONLY when no restore is active AND
   * `memories_version === expectedVersion` (plus full contiguous `merge_staging` completeness
   * on D1). Uses plain `INSERT` (never `OR IGNORE`) so any unexpected anomaly aborts the
   * entire transaction with zero partial rows committed.
   */
  publishMergeRecordsAtomic(
    input: PublishMergeRecordsInput,
  ): Promise<PublishMergeRecordsResult>;
}
