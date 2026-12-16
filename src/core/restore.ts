import { z } from "zod";
import { assertToolPermission, resolveAllowedScenes } from "./auth.js";
import {
  computeContentHash,
  createMemoryId,
  type ToolExecutionContext,
} from "./memory-tools.js";
import { canonicalizeScene, normalizeForSearch } from "./normalize.js";
import {
  importMemoryItemSchema,
  isoDateTimeSchema,
  sceneSchema,
} from "./schemas.js";
import { assertNoSecret, checkSecret } from "./secret-guard.js";
import {
  ExportConflictError,
  RestoreConflictError,
  RestoreFileInvalidError,
  type ApplyRestoreChunkResult,
  type RestoreChunkRecordInput,
} from "./storage.js";
import {
  DEFAULT_SCENE,
  type Memory,
  type MemoryType,
  type RestoreSession,
  type RestoreTargetRef,
  type SnapshotFingerprint,
} from "./types.js";

export const DEFAULT_RESTORE_BATCH_SIZE = 1_000;
export const MAX_RESTORE_BATCH_SIZE = 2_000;
export const DEFAULT_RESTORE_MAX_BATCH_BYTES = 1_500_000; // 1.5 MiB UTF-8 JSON per chunk
export const MIN_RESTORE_MAX_BATCH_BYTES = 4_096;
export const MAX_RESTORE_MAX_BATCH_BYTES = 3_500_000;

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const RESTORE_ID_RANDOM_BYTES = 12;
const FINGERPRINT_READ_PAGE_SIZE = 1_000;
const MAX_SNAPSHOT_READ_ATTEMPTS = 4;

/**
 * Restore-file JSON v1 schema — intentionally has NO 20,000-item upper bound so large
 * exports (e.g. 20,001+ items) can be pre-checked and chunked for Restore v1 (Q11.2),
 * while keeping `importMemoryInputSchema` capped at 20,000 per single MCP / `/api/import` call.
 */
export const restoreFileSchema = z.strictObject({
  version: z.literal(1).optional(),
  exported_at: isoDateTimeSchema.optional(),
  memories: z.array(importMemoryItemSchema).min(1),
});

export const restoreTargetRefSchema = z.strictObject({
  scene: sceneSchema,
  content_hash: z.string().regex(SHA256_HEX_PATTERN),
});

export const restoreChunkItemSchema = z.strictObject({
  content: importMemoryItemSchema.shape.content,
  type: importMemoryItemSchema.shape.type,
  scene: importMemoryItemSchema.shape.scene,
  priority: importMemoryItemSchema.shape.priority,
  device: importMemoryItemSchema.shape.device,
  client: importMemoryItemSchema.shape.client,
  superseded_target: restoreTargetRefSchema.nullable(),
  created_at: isoDateTimeSchema,
  updated_at: isoDateTimeSchema,
});

export const restoreStartInputSchema = z.strictObject({
  file_fingerprint: z.string().regex(SHA256_HEX_PATTERN),
  batch_size: z.number().int().min(1).max(MAX_RESTORE_BATCH_SIZE),
  max_batch_bytes: z
    .number()
    .int()
    .min(MIN_RESTORE_MAX_BATCH_BYTES)
    .max(MAX_RESTORE_MAX_BATCH_BYTES),
  total_items: z.number().int().min(1),
  total_batches: z.number().int().min(1),
  expected_active_count: z.number().int().min(0),
  expected_links_count: z.number().int().min(0),
  expected_manifest_hash: z.string().regex(SHA256_HEX_PATTERN),
  require_source_check: z.boolean().default(false),
  source_scope_scene: sceneSchema.nullable().optional(),
  /** Stable default timestamp persisted as `started_at` on fresh session creation so files omitting timestamps resume deterministically. */
  fallback_timestamp: isoDateTimeSchema.optional(),
});

export const restoreChunkInputSchema = z.strictObject({
  session_id: z.string().min(1).max(128),
  file_fingerprint: z.string().regex(SHA256_HEX_PATTERN),
  batch_index: z.number().int().min(0),
  records: z.array(restoreChunkItemSchema).min(1).max(MAX_RESTORE_BATCH_SIZE),
});

export const restoreVerifyInputSchema = z.strictObject({
  session_id: z.string().min(1).max(128),
});

export const restoreCompleteInputSchema = z.strictObject({
  session_id: z.string().min(1).max(128),
  source_verified: z.boolean().optional(),
  standalone: z.boolean().optional(),
});

export const restoreAbortInputSchema = z.strictObject({
  session_id: z.string().min(1).max(128),
  confirm: z.literal(true),
});

export const snapshotFingerprintInputSchema = z.strictObject({
  scene: sceneSchema.optional(),
});

export type RestoreChunkPayloadItem = z.infer<typeof restoreChunkItemSchema>;

export interface RestorePreparedBatch {
  batchIndex: number;
  byteLength: number;
  records: RestoreChunkPayloadItem[];
}

export interface RestorePlan {
  fileFingerprint: string;
  expectedManifestHash: string;
  totalItems: number;
  expectedActiveCount: number;
  expectedLinksCount: number;
  batchSize: number;
  maxBatchBytes: number;
  orderedItems: RestoreChunkPayloadItem[];
  batches: RestorePreparedBatch[];
  byScene: Record<string, number>;
  /** True when at least one item in the raw file omitted `created_at` or `updated_at` and relied on `fallbackTimestamp`. */
  hasOmittedTimestamps: boolean;
  /** The ISO timestamp used for omitted `created_at`/`updated_at` fields when preparing this plan. */
  fallbackTimestamp: string;
  /** Original parsed JSON object retained so resume can re-materialize timestamps/batches from session state. */
  rawJson: unknown;
}

export interface RestoreVerificationResult {
  ok: boolean;
  errors: string[];
  actual: SnapshotFingerprint;
  orphanCount: number;
  cycleCount: number;
}

export interface RestoreStatusResult {
  active: boolean;
  session: RestoreSession | null;
  current_memory_count: number;
}

export interface RestoreStartResult {
  session: RestoreSession;
  resumed: boolean;
  current_memory_count: number;
}

export interface RestoreCompleteResult {
  completed: true;
  session_id: string;
  total_items: number;
  snapshot_hash: string;
  mode: "source_verified" | "standalone";
}

export interface RestoreAbortResult {
  aborted: true;
  session_id: string;
}

export interface SnapshotFingerprintRecordInput {
  id?: string;
  content: string;
  type: MemoryType;
  scene: string;
  priority: number;
  device: string | null;
  client: string | null;
  superseded_by: string | null;
  created_at: string;
  updated_at: string;
  content_hash?: string;
  /** Optional pre-resolved Q3 key for target when id is absent. */
  superseded_target_q3_key?: string | null;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * Pure Web Crypto SHA-256 hex digest (works identically on Node and Cloudflare Workers).
 * Used for raw content verification (`raw_content_hash`), `file_fingerprint`, and `snapshot_hash`
 * — never substituted for Q3 `computeContentHash`.
 */
export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(digest));
}

export function createRestoreSessionId(): string {
  const random = new Uint8Array(RESTORE_ID_RANDOM_BYTES);
  crypto.getRandomValues(random);
  return `rst_${bytesToHex(random)}`;
}

export function buildQ3Key(scene: string, contentHash: string): string {
  return `${canonicalizeScene(scene)}\u0000${contentHash}`;
}

/**
 * Canonical display spelling for Restore & Snapshot fingerprinting:
 * maps any legacy case variant of the default scene (e.g. lowercase `general`) to
 * `General` while preserving exact casing of all other scenes.
 */
export function normalizeRestoreScene(scene: string): string {
  return canonicalizeScene(scene) === canonicalizeScene(DEFAULT_SCENE)
    ? DEFAULT_SCENE
    : scene;
}

/**
 * Computes an ID-independent cryptographic fingerprint of a consistent memory snapshot.
 * - Uses Q3 `(canonicalizeScene(scene), computeContentHash(content))` to identify memories and
 *   superseded_by targets across different stores (where internal IDs change).
 * - Also includes `raw_content_hash = sha256Hex(content)` and exact `scene`, metadata, and
 *   timestamps so in-place edits (including case/whitespace-only edits keeping total count
 *   unchanged) always produce a different `snapshot_hash`.
 */
export async function computeSnapshotFingerprint(
  memories: readonly SnapshotFingerprintRecordInput[],
  scopeScene: string | null = null,
): Promise<SnapshotFingerprint> {
  const q3Keys: string[] = [];
  const rawHashes: string[] = [];
  const idToQ3Key = new Map<string, string>();
  const byScene = new Map<string, number>();
  let active = 0;
  let superseded = 0;

  for (let i = 0; i < memories.length; i++) {
    const m = memories[i]!;
    const normScene = normalizeRestoreScene(m.scene);
    const contentHash = m.content_hash ?? (await computeContentHash(m.content));
    const q3Key = buildQ3Key(normScene, contentHash);
    q3Keys.push(q3Key);
    rawHashes.push(await sha256Hex(m.content));
    if (m.id) {
      idToQ3Key.set(m.id, q3Key);
    }
    byScene.set(normScene, (byScene.get(normScene) ?? 0) + 1);
    if (m.superseded_by === null && (m.superseded_target_q3_key ?? null) === null) {
      active++;
    } else {
      superseded++;
    }
  }

  const canonicalEntries: string[] = [];
  for (let i = 0; i < memories.length; i++) {
    const m = memories[i]!;
    const normScene = normalizeRestoreScene(m.scene);
    let targetKey: string | null = m.superseded_target_q3_key ?? null;
    if (targetKey === null && m.superseded_by !== null) {
      targetKey = idToQ3Key.get(m.superseded_by) ?? `missing:${m.superseded_by}`;
    }
    canonicalEntries.push(
      JSON.stringify([
        canonicalizeScene(normScene),
        normScene,
        q3Keys[i]!,
        rawHashes[i]!,
        m.type,
        m.priority,
        m.device ?? null,
        m.client ?? null,
        m.created_at,
        m.updated_at,
        targetKey,
      ]),
    );
  }

  canonicalEntries.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const snapshotHash = await sha256Hex(canonicalEntries.join("\n"));

  // Null-prototype map ensures scene names like "__proto__" or "constructor" become own enumerable data properties.
  const sortedByScene = Object.create(null) as Record<string, number>;
  for (const key of Array.from(byScene.keys()).sort()) {
    Object.defineProperty(sortedByScene, key, {
      value: byScene.get(key)!,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  return {
    snapshot_hash: snapshotHash,
    total: memories.length,
    active,
    superseded,
    scope_scene: scopeScene,
    by_scene: sortedByScene,
  };
}

/**
 * Slices topologically ordered Restore items into chunks respecting BOTH item-count cap
 * (`batchSize`) and UTF-8 JSON byte cap (`maxBatchBytes`) independently.
 */
export function sliceRestoreBatches(
  orderedItems: readonly RestoreChunkPayloadItem[],
  batchSize: number,
  maxBatchBytes: number,
  sourceIndices?: readonly number[],
): RestorePreparedBatch[] {
  const encoder = new TextEncoder();
  const oversizedErrors: string[] = [];
  const itemByteSizes: number[] = [];

  for (let i = 0; i < orderedItems.length; i++) {
    const item = orderedItems[i]!;
    const itemBytes = encoder.encode(JSON.stringify(item)).byteLength;
    itemByteSizes.push(itemBytes);
    const minSingleBatchBytes = 2 + itemBytes; // "[<item>]"
    if (minSingleBatchBytes > maxBatchBytes) {
      const idxLabel = sourceIndices ? sourceIndices[i]! : i;
      oversizedErrors.push(
        `Index ${idxLabel}: serialized record size (${minSingleBatchBytes} bytes) exceeds maxBatchBytes (${maxBatchBytes} bytes); increase --max-batch-bytes to at least ${minSingleBatchBytes}`,
      );
    }
  }

  if (oversizedErrors.length > 0) {
    throw new RestoreFileInvalidError(
      `Restore file contains ${oversizedErrors.length} record(s) exceeding maxBatchBytes (${maxBatchBytes} bytes)`,
      oversizedErrors.slice(0, 20),
    );
  }

  const batches: RestorePreparedBatch[] = [];
  let current: RestoreChunkPayloadItem[] = [];
  let currentBytes = 2; // "[]"

  for (let i = 0; i < orderedItems.length; i++) {
    const item = orderedItems[i]!;
    const itemBytes = itemByteSizes[i]!;
    const addedBytes = current.length === 0 ? itemBytes : itemBytes + 1; // comma
    if (
      current.length > 0 &&
      (current.length >= batchSize || currentBytes + addedBytes > maxBatchBytes)
    ) {
      batches.push({
        batchIndex: batches.length,
        byteLength: currentBytes,
        records: current,
      });
      current = [item];
      currentBytes = 2 + itemBytes;
    } else {
      current.push(item);
      currentBytes += addedBytes;
    }
  }

  if (current.length > 0) {
    batches.push({
      batchIndex: batches.length,
      byteLength: currentBytes,
      records: current,
    });
  }

  return batches;
}

/**
 * Validates an entire JSON v1 Restore file BEFORE locking the target store, refusing
 * immediately if faithful 100% restoration is impossible (schema error, secret, duplicate
 * source ID, duplicate Q3 key, missing superseded_by target, or cycle).
 *
 * Returns a deterministic, topologically ordered, dual-capped RestorePlan.
 */
export async function prepareRestorePlan(
  rawJson: unknown,
  options?: {
    batchSize?: number;
    maxBatchBytes?: number;
    fallbackNowIso?: string;
  },
): Promise<RestorePlan> {
  const batchSize = options?.batchSize ?? DEFAULT_RESTORE_BATCH_SIZE;
  const maxBatchBytes = options?.maxBatchBytes ?? DEFAULT_RESTORE_MAX_BATCH_BYTES;

  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > MAX_RESTORE_BATCH_SIZE) {
    throw new RestoreFileInvalidError(
      `Invalid restore batchSize: must be between 1 and ${MAX_RESTORE_BATCH_SIZE}`,
    );
  }
  if (
    !Number.isSafeInteger(maxBatchBytes) ||
    maxBatchBytes < MIN_RESTORE_MAX_BATCH_BYTES ||
    maxBatchBytes > MAX_RESTORE_MAX_BATCH_BYTES
  ) {
    throw new RestoreFileInvalidError(
      `Invalid restore maxBatchBytes: must be between ${MIN_RESTORE_MAX_BATCH_BYTES} and ${MAX_RESTORE_MAX_BATCH_BYTES}`,
    );
  }

  const parsedResult = restoreFileSchema.safeParse(rawJson);
  if (!parsedResult.success) {
    const issues = parsedResult.error.issues.slice(0, 10).map((issue) =>
      issue.path.length > 0
        ? `${issue.path.join(".")}: ${issue.message}`
        : issue.message,
    );
    throw new RestoreFileInvalidError(
      "Restore file is not a valid OwnBrain JSON v1 export",
      issues,
    );
  }

  const parsed = parsedResult.data;
  const fallbackIso =
    parsed.exported_at ?? options?.fallbackNowIso ?? new Date().toISOString();

  const errors: string[] = [];
  const sourceIdToIndex = new Map<string, number>();
  const q3KeyToIndex = new Map<string, number>();
  const contentHashes: string[] = [];
  const normalizedScenes: string[] = [];

  // Pass 1: Secret Guard, duplicate source IDs, duplicate Q3 keys
  for (let i = 0; i < parsed.memories.length; i++) {
    const item = parsed.memories[i]!;

    // Secret Guard across all user fields (never echo secret values)
    const fieldsToCheck: Array<[string, string | null | undefined]> = [
      ["content", item.content],
      ["scene", item.scene],
      ["device", item.device],
      ["client", item.client],
    ];
    for (const [fieldName, val] of fieldsToCheck) {
      if (val) {
        const verdict = checkSecret(val);
        if (!verdict.allowed) {
          errors.push(
            `Index ${i}: field "${fieldName}" blocked by Secret Guard (${verdict.rule})`,
          );
        }
      }
    }

    // Preserve scene spelling (mapping lowercase `general` -> `General` per Q11/P4-03 rule)
    const scene = normalizeRestoreScene(item.scene);
    normalizedScenes.push(scene);

    const contentHash = await computeContentHash(item.content);
    contentHashes.push(contentHash);

    if (item.id !== undefined) {
      const prevIdx = sourceIdToIndex.get(item.id);
      if (prevIdx !== undefined) {
        errors.push(
          `Duplicate source ID "${item.id}" at indices ${prevIdx} and ${i}`,
        );
      } else {
        sourceIdToIndex.set(item.id, i);
      }
    }

    const q3Key = buildQ3Key(scene, contentHash);
    const prevQ3Idx = q3KeyToIndex.get(q3Key);
    if (prevQ3Idx !== undefined) {
      errors.push(
        `Duplicate Q3 memory key (scene + normalized content) at indices ${prevQ3Idx} and ${i}`,
      );
    } else {
      q3KeyToIndex.set(q3Key, i);
    }
  }

  // Pass 2: Verify every non-null superseded_by references an existing item in the file
  const targetIndexOf: Array<number | null> = new Array(parsed.memories.length).fill(null);
  for (let i = 0; i < parsed.memories.length; i++) {
    const item = parsed.memories[i]!;
    const rawTarget = item.superseded_by ?? null;
    if (rawTarget === null) {
      continue;
    }
    const targetIdx = sourceIdToIndex.get(rawTarget);
    if (targetIdx === undefined) {
      errors.push(
        `Index ${i}: superseded_by target "${rawTarget}" is missing from the restore file (partial or scene-filtered exports cannot be restored without their target)`,
      );
      continue;
    }
    if (targetIdx === i) {
      errors.push(`Index ${i}: memory cannot supersede itself`);
      continue;
    }
    targetIndexOf[i] = targetIdx;
  }

  // Pass 3: Iterative O(N) cycle detection & topological depth calculation (zero recursion)
  const visitState = new Uint8Array(parsed.memories.length); // 0=unvisited, 1=visiting, 2=done
  const depthOf = new Int32Array(parsed.memories.length);
  for (let i = 0; i < parsed.memories.length; i++) {
    if (visitState[i] === 2) {
      continue;
    }
    const path: number[] = [];
    let cursor: number | null = i;
    let cycleFound = false;
    while (cursor !== null) {
      const st = visitState[cursor]!;
      if (st === 2) {
        break;
      }
      if (st === 1) {
        errors.push(
          `Superseded_by cycle detected involving index ${cursor}`,
        );
        cycleFound = true;
        break;
      }
      visitState[cursor] = 1;
      path.push(cursor);
      cursor = targetIndexOf[cursor]!;
    }
    for (let k = path.length - 1; k >= 0; k--) {
      const idx = path[k]!;
      const nextIdx = targetIndexOf[idx]!;
      depthOf[idx] =
        !cycleFound && nextIdx !== null ? depthOf[nextIdx]! + 1 : 0;
      visitState[idx] = 2;
    }
  }

  if (errors.length > 0) {
    throw new RestoreFileInvalidError(
      `Restore file failed integrity pre-check (${errors.length} issue(s))`,
      errors.slice(0, 20),
    );
  }

  // Build normalized items & compute clock-independent file_fingerprint + expected_manifest_hash
  const fileCanonicalLines: string[] = [];
  const preparedItems: RestoreChunkPayloadItem[] = [];
  const fingerprintInputs: SnapshotFingerprintRecordInput[] = [];
  const effectiveDefaultTimestamp = parsed.exported_at ?? fallbackIso;
  let hasOmittedTimestamps = false;

  for (let i = 0; i < parsed.memories.length; i++) {
    const item = parsed.memories[i]!;
    const scene = normalizedScenes[i]!;
    const contentHash = contentHashes[i]!;
    if (!item.created_at && !parsed.exported_at) {
      hasOmittedTimestamps = true;
    }
    const createdAt = item.created_at ?? effectiveDefaultTimestamp;
    const updatedAt = item.updated_at ?? createdAt;
    const targetIdx = targetIndexOf[i]!;

    const supersededTarget: RestoreTargetRef | null =
      targetIdx !== null
        ? {
            scene: normalizedScenes[targetIdx]!,
            content_hash: contentHashes[targetIdx]!,
          }
        : null;

    const prepared: RestoreChunkPayloadItem = {
      content: item.content,
      type: item.type,
      scene,
      priority: item.priority,
      device: item.device ?? null,
      client: item.client ?? null,
      superseded_target: supersededTarget,
      created_at: createdAt,
      updated_at: updatedAt,
    };
    preparedItems.push(prepared);

    fingerprintInputs.push({
      id: item.id,
      content: item.content,
      type: item.type,
      scene,
      priority: item.priority,
      device: item.device ?? null,
      client: item.client ?? null,
      superseded_by: item.superseded_by ?? null,
      created_at: createdAt,
      updated_at: updatedAt,
      content_hash: contentHash,
      superseded_target_q3_key:
        supersededTarget !== null
          ? buildQ3Key(supersededTarget.scene, supersededTarget.content_hash)
          : null,
    });

    // Strictly clock-independent: hashes raw file fields (null when timestamps omitted)
    // so resuming the same file later always matches the active session's file_fingerprint.
    fileCanonicalLines.push(
      JSON.stringify([
        i,
        item.id ?? null,
        scene,
        item.content,
        item.type,
        item.priority,
        item.device ?? null,
        item.client ?? null,
        item.superseded_by ?? null,
        item.created_at ?? null,
        item.updated_at ?? null,
        parsed.exported_at ?? null,
      ]),
    );
  }

  const fileFingerprint = await sha256Hex(fileCanonicalLines.join("\n"));
  const manifest = await computeSnapshotFingerprint(fingerprintInputs, null);

  // Order items topologically: depth 0 (active heads) first -> depth 1 -> ... -> depth K
  const orderedIndices = Array.from({ length: preparedItems.length }, (_, i) => i).sort(
    (a, b) => {
      const da = depthOf[a]!;
      const db = depthOf[b]!;
      if (da !== db) {
        return da - db;
      }
      return a - b;
    },
  );
  const orderedItems = orderedIndices.map((idx) => preparedItems[idx]!);
  const batches = sliceRestoreBatches(
    orderedItems,
    batchSize,
    maxBatchBytes,
    orderedIndices,
  );

  return {
    fileFingerprint,
    expectedManifestHash: manifest.snapshot_hash,
    totalItems: manifest.total,
    expectedActiveCount: manifest.active,
    expectedLinksCount: manifest.superseded,
    batchSize,
    maxBatchBytes,
    orderedItems,
    batches,
    byScene: manifest.by_scene,
    hasOmittedTimestamps,
    fallbackTimestamp: effectiveDefaultTimestamp,
    rawJson,
  };
}

/**
 * Verifies all 5 Q11 integrity conditions on a locked target store snapshot:
 * 1. total items match
 * 2. active count matches
 * 3. superseded links count matches
 * 4. zero orphan pointers and zero cycles (iterative O(N))
 * 5. ID-independent manifest hash matches expected_manifest_hash
 */
export async function verifyRestoreSnapshot(
  session: RestoreSession,
  memories: readonly Memory[],
): Promise<RestoreVerificationResult> {
  const errors: string[] = [];
  const actual = await computeSnapshotFingerprint(
    memories,
    session.source_scope_scene,
  );

  if (memories.length !== session.total_items) {
    errors.push(
      `Total count mismatch: expected ${session.total_items}, actual ${memories.length}`,
    );
  }
  if (actual.active !== session.expected_active_count) {
    errors.push(
      `Active count mismatch: expected ${session.expected_active_count}, actual ${actual.active}`,
    );
  }
  if (actual.superseded !== session.expected_links_count) {
    errors.push(
      `Superseded link count mismatch: expected ${session.expected_links_count}, actual ${actual.superseded}`,
    );
  }

  // Check orphans and cycles iteratively (O(N), zero recursion)
  const byId = new Map<string, Memory>();
  for (const m of memories) {
    byId.set(m.id, m);
  }

  let orphanCount = 0;
  for (const m of memories) {
    if (m.superseded_by !== null && !byId.has(m.superseded_by)) {
      orphanCount++;
    }
  }
  if (orphanCount > 0) {
    errors.push(`Found ${orphanCount} orphaned superseded_by link(s)`);
  }

  let cycleCount = 0;
  const visitState = new Map<string, 1 | 2>();
  for (const m of memories) {
    if (visitState.get(m.id) === 2) {
      continue;
    }
    const path: string[] = [];
    let cursor: string | null = m.id;
    while (cursor !== null && byId.has(cursor)) {
      const st = visitState.get(cursor);
      if (st === 2) {
        break;
      }
      if (st === 1) {
        cycleCount++;
        break;
      }
      visitState.set(cursor, 1);
      path.push(cursor);
      cursor = byId.get(cursor)!.superseded_by;
    }
    for (const nodeId of path) {
      visitState.set(nodeId, 2);
    }
  }
  if (cycleCount > 0) {
    errors.push(`Found ${cycleCount} superseded_by cycle(s)`);
  }

  if (actual.snapshot_hash !== session.expected_manifest_hash) {
    errors.push(
      `Manifest hash mismatch: expected ${session.expected_manifest_hash}, actual ${actual.snapshot_hash}`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    actual,
    orphanCount,
    cycleCount,
  };
}

export async function getRestoreStatusTool(
  ctx: ToolExecutionContext,
): Promise<RestoreStatusResult> {
  assertToolPermission(ctx.auth, "import_memory");
  const active = await ctx.adapter.getActiveRestoreSession();
  if (!active) {
    return { active: false, session: null, current_memory_count: 0 };
  }
  return {
    active: true,
    session: active.session,
    current_memory_count: active.currentMemoryCount,
  };
}

function scopesMatch(
  stored: string | null,
  requested: string | null,
): boolean {
  if (stored === null && requested === null) {
    return true;
  }
  if (stored === null || requested === null) {
    return false;
  }
  return canonicalizeScene(stored) === canonicalizeScene(requested);
}

export function assertRestoreScopeMatches(
  storedScope: string | null,
  requestedScope: string | null,
): void {
  if (!scopesMatch(storedScope, requestedScope)) {
    const storedLabel = storedScope === null ? "full store" : `scene "${storedScope}"`;
    const requestedLabel =
      requestedScope === null ? "full store" : `scene "${requestedScope}"`;
    throw new RestoreConflictError(
      "RESTORE_SOURCE_SCOPE_MISMATCH",
      `Active restore session is locked to source verification scope ${storedLabel} and cannot be changed to ${requestedLabel}. Keep the original scope, or explicitly run finalize --standalone / abort --confirm.`,
    );
  }
}

export async function startRestoreTool(
  ctx: ToolExecutionContext,
  rawInput: unknown,
): Promise<RestoreStartResult> {
  assertToolPermission(ctx.auth, "import_memory");
  const input = restoreStartInputSchema.parse(rawInput);
  if (input.source_scope_scene) {
    assertNoSecret(input.source_scope_scene);
  }

  const nowIso = input.fallback_timestamp ?? (ctx.now ?? (() => new Date()))().toISOString();
  const res = await ctx.adapter.startOrResumeRestoreSession({
    id: createRestoreSessionId(),
    file_fingerprint: input.file_fingerprint,
    batch_size: input.batch_size,
    max_batch_bytes: input.max_batch_bytes,
    total_items: input.total_items,
    total_batches: input.total_batches,
    expected_active_count: input.expected_active_count,
    expected_links_count: input.expected_links_count,
    expected_manifest_hash: input.expected_manifest_hash,
    require_source_check: input.require_source_check,
    source_scope_scene: input.source_scope_scene ?? null,
    source_scope_scene_specified: input.source_scope_scene !== undefined,
    now_iso: nowIso,
  });

  // Never allow a resumed session to silently narrow or widen its persisted source verification scope.
  if (res.resumed && input.source_scope_scene !== undefined) {
    assertRestoreScopeMatches(
      res.session.source_scope_scene,
      input.source_scope_scene,
    );
  }

  return {
    session: res.session,
    resumed: res.resumed,
    current_memory_count: res.currentMemoryCount,
  };
}

export async function applyRestoreChunkTool(
  ctx: ToolExecutionContext,
  rawInput: unknown,
): Promise<ApplyRestoreChunkResult> {
  assertToolPermission(ctx.auth, "import_memory");
  const input = restoreChunkInputSchema.parse(rawInput);

  // Defense-in-depth Secret Guard on every record entering the server.
  const preparedRecords: RestoreChunkRecordInput[] = [];
  for (const item of input.records) {
    assertNoSecret(item.content);
    assertNoSecret(item.scene);
    if (item.device) assertNoSecret(item.device);
    if (item.client) assertNoSecret(item.client);
    if (item.superseded_target) {
      assertNoSecret(item.superseded_target.scene);
    }

    const scene = normalizeRestoreScene(item.scene);
    const contentHash = await computeContentHash(item.content);

    preparedRecords.push({
      id: createMemoryId(),
      content: item.content,
      type: item.type,
      scene,
      priority: item.priority,
      device: item.device ?? null,
      client: item.client ?? null,
      content_normalized: normalizeForSearch(item.content),
      content_hash: contentHash,
      superseded_target: item.superseded_target,
      created_at: item.created_at,
      updated_at: item.updated_at,
    });
  }

  const nowIso = (ctx.now ?? (() => new Date()))().toISOString();
  return ctx.adapter.applyRestoreChunk({
    session_id: input.session_id,
    file_fingerprint: input.file_fingerprint,
    batch_index: input.batch_index,
    records: preparedRecords,
    now_iso: nowIso,
  });
}

export async function verifyRestoreTool(
  ctx: ToolExecutionContext,
  rawInput: unknown,
): Promise<RestoreVerificationResult> {
  assertToolPermission(ctx.auth, "import_memory");
  const input = restoreVerifyInputSchema.parse(rawInput);

  const snap = await ctx.adapter.readRestoreSnapshot(input.session_id);
  if (!snap) {
    throw new RestoreConflictError(
      "RESTORE_SESSION_NOT_ACTIVE",
      "No active restore session matches the provided session_id",
    );
  }
  return verifyRestoreSnapshot(snap.session, snap.memories);
}

export async function completeRestoreTool(
  ctx: ToolExecutionContext,
  rawInput: unknown,
): Promise<RestoreCompleteResult> {
  assertToolPermission(ctx.auth, "import_memory");
  const input = restoreCompleteInputSchema.parse(rawInput);

  const snap = await ctx.adapter.readRestoreSnapshot(input.session_id);
  if (!snap) {
    throw new RestoreConflictError(
      "RESTORE_SESSION_NOT_ACTIVE",
      "No active restore session matches the provided session_id",
    );
  }

  if (snap.session.next_batch_index !== snap.session.total_batches) {
    throw new RestoreConflictError(
      "RESTORE_VERIFICATION_FAILED",
      `Restore is incomplete: ${snap.session.next_batch_index}/${snap.session.total_batches} batch(es) applied`,
    );
  }

  // Enforce source check intent persisted on the session across restarts (Q11.8).
  if (
    snap.session.require_source_check &&
    !input.source_verified &&
    !input.standalone
  ) {
    throw new RestoreConflictError(
      "RESTORE_SOURCE_CHECK_REQUIRED",
      "This restore session requires verifying the source store before unlocking. Re-run with source verification, explicitly pass standalone confirmation, or abort the session.",
    );
  }

  const verification = await verifyRestoreSnapshot(snap.session, snap.memories);
  if (!verification.ok) {
    throw new RestoreConflictError(
      "RESTORE_VERIFICATION_FAILED",
      `Restore integrity verification failed: ${verification.errors.join("; ")}`,
    );
  }

  const nowIso = (ctx.now ?? (() => new Date()))().toISOString();
  const allowWhenSourceCheckRequired = Boolean(
    input.source_verified || input.standalone,
  );
  const completed = await ctx.adapter.completeRestoreSession(
    snap.session.id,
    nowIso,
    { allowWhenSourceCheckRequired },
  );
  if (!completed) {
    // Distinguish concurrent upgrade to `require_source_check = true` between
    // `readRestoreSnapshot` and `completeRestoreSession` so callers receive the exact
    // locked-source-required status instead of a generic conflict.
    if (!allowWhenSourceCheckRequired) {
      const active = await ctx.adapter.getActiveRestoreSession();
      if (
        active &&
        active.session.id === snap.session.id &&
        active.session.require_source_check
      ) {
        throw new RestoreConflictError(
          "RESTORE_SOURCE_CHECK_REQUIRED",
          "This restore session requires verifying the source store before unlocking. Re-run with source verification, explicitly pass standalone confirmation, or abort the session.",
        );
      }
    }
    throw new RestoreConflictError(
      "RESTORE_SESSION_NOT_ACTIVE",
      "Restore session could not be finalized because its state changed concurrently",
    );
  }

  return {
    completed: true,
    session_id: snap.session.id,
    total_items: snap.session.total_items,
    snapshot_hash: verification.actual.snapshot_hash,
    mode:
      input.source_verified && !input.standalone
        ? "source_verified"
        : "standalone",
  };
}

export async function abortRestoreTool(
  ctx: ToolExecutionContext,
  rawInput: unknown,
): Promise<RestoreAbortResult> {
  assertToolPermission(ctx.auth, "import_memory");
  const input = restoreAbortInputSchema.parse(rawInput);

  const nowIso = (ctx.now ?? (() => new Date()))().toISOString();
  const aborted = await ctx.adapter.abortRestoreSession(input.session_id, nowIso);
  if (!aborted) {
    throw new RestoreConflictError(
      "RESTORE_SESSION_NOT_ACTIVE",
      "Restore session is no longer active and was not modified",
    );
  }

  return { aborted: true, session_id: input.session_id };
}

/**
 * Computes an atomic snapshot fingerprint of a store (or single scene) for admin
 * source-change detection under Q11.8. Never exposes memory contents.
 */
export async function snapshotFingerprintTool(
  ctx: ToolExecutionContext,
  rawInput: unknown = {},
): Promise<SnapshotFingerprint> {
  assertToolPermission(ctx.auth, "import_memory");
  const input = snapshotFingerprintInputSchema.parse(rawInput);
  if (input.scene !== undefined) {
    assertNoSecret(input.scene);
  }

  const allowedScenes = resolveAllowedScenes(ctx.auth, input.scene);

  // Atomic single-snapshot read (reuses OB-07 guarantee so fingerprint never mixes timestamps).
  let requestLimit = FINGERPRINT_READ_PAGE_SIZE;
  for (let attempt = 0; attempt < MAX_SNAPSHOT_READ_ATTEMPTS; attempt++) {
    const page = await ctx.adapter.listMemories({
      allowedScenes,
      scene: input.scene,
      includeSuperseded: true,
      limit: requestLimit,
      offset: 0,
    });
    if (page.total === 0 && page.items.length === 0) {
      return computeSnapshotFingerprint([], input.scene ?? null);
    }
    if (page.items.length === page.total) {
      return computeSnapshotFingerprint(page.items, input.scene ?? null);
    }
    requestLimit = Math.max(page.total, requestLimit + 1);
  }

  throw new ExportConflictError();
}

/**
 * Abstract admin transport for driving the 6-step Restore v1 workflow across either
 * a local `StorageAdapter` (SQLite) or a remote OwnBrain HTTP/Workers server (D1/SQLite).
 */
export interface RestoreTargetTransport {
  startOrResume(input: z.infer<typeof restoreStartInputSchema>): Promise<RestoreStartResult>;
  applyChunk(input: z.infer<typeof restoreChunkInputSchema>): Promise<ApplyRestoreChunkResult>;
  verify(sessionId: string): Promise<RestoreVerificationResult>;
  complete(input: z.infer<typeof restoreCompleteInputSchema>): Promise<RestoreCompleteResult>;
  abort(sessionId: string): Promise<RestoreAbortResult>;
  getStatus(): Promise<RestoreStatusResult>;
}

export interface SourceFingerprintTransport {
  getFingerprint(scene?: string): Promise<SnapshotFingerprint>;
}

export interface RunRestoreFlowOptions {
  plan: RestorePlan;
  target: RestoreTargetTransport;
  source?: SourceFingerprintTransport;
  /** Explicit standalone confirmation when unlocking a session that originally required source check. */
  allowStandaloneUnlock?: boolean;
  /** Optional scene scope when verifying a scene-filtered export against a live source store. */
  sourceScopeScene?: string | null;
  /** Optional hook called right after each batch index is applied (useful for tests/progress). */
  onBatchApplied?: (batchIndex: number, totalBatches: number) => void | Promise<void>;
}

export interface RunRestoreFlowResult {
  status:
    | "completed_standalone"
    | "completed_source_verified"
    | "locked_source_changed"
    | "locked_source_unreachable"
    | "locked_source_required";
  sessionId: string;
  resumed: boolean;
  totalItems: number;
  totalBatches: number;
  appliedBatches: number;
  skippedBatches: number;
  targetMatchesFile: boolean;
  sourceMatchesFile: boolean | null;
  /** Authoritative expected manifest hash persisted on the active restore session. */
  expectedManifestHash: string;
  targetSnapshotHash: string;
  sourceSnapshot?: SnapshotFingerprint;
  sourceError?: string;
}

/**
 * Verifies that a `complete` response from a local or remote target genuinely confirms
 * finalization of the exact expected session, item count, snapshot hash, and mode.
 * Prevents HTTP 200 proxy/HTML pages, empty bodies, or mismatched payloads from being
 * mistaken for a successful unlock while the target store remains locked.
 */
export function assertValidRestoreCompleteResult(
  result: unknown,
  expected: {
    sessionId: string;
    totalItems: number;
    snapshotHash: string;
    mode: "standalone" | "source_verified";
  },
): RestoreCompleteResult {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new RestoreConflictError(
      "RESTORE_VERIFICATION_FAILED",
      "Restore completion could not be confirmed: target returned an empty or malformed response. Check `ownbrain restore status` before switching writers.",
    );
  }
  const r = result as Partial<RestoreCompleteResult>;
  if (r.completed !== true) {
    throw new RestoreConflictError(
      "RESTORE_VERIFICATION_FAILED",
      "Restore completion could not be confirmed: target did not report `completed: true`. Check `ownbrain restore status` before switching writers.",
    );
  }
  if (r.session_id !== expected.sessionId) {
    throw new RestoreConflictError(
      "RESTORE_VERIFICATION_FAILED",
      `Restore completion mismatch: expected session_id ${expected.sessionId}, got ${String(r.session_id)}. Check \`ownbrain restore status\` before switching writers.`,
    );
  }
  if (r.total_items !== expected.totalItems) {
    throw new RestoreConflictError(
      "RESTORE_VERIFICATION_FAILED",
      `Restore completion mismatch: expected total_items ${expected.totalItems}, got ${String(r.total_items)}. Check \`ownbrain restore status\` before switching writers.`,
    );
  }
  if (r.snapshot_hash !== expected.snapshotHash) {
    throw new RestoreConflictError(
      "RESTORE_VERIFICATION_FAILED",
      `Restore completion mismatch: expected snapshot_hash ${expected.snapshotHash}, got ${String(r.snapshot_hash)}. Check \`ownbrain restore status\` before switching writers.`,
    );
  }
  if (r.mode !== expected.mode) {
    throw new RestoreConflictError(
      "RESTORE_VERIFICATION_FAILED",
      `Restore completion mismatch: expected mode "${expected.mode}", got "${String(r.mode)}". Check \`ownbrain restore status\` before switching writers.`,
    );
  }
  return r as RestoreCompleteResult;
}

/**
 * Executes the full 6-step Q11 Restore v1 protocol:
 * 1. Plan already pre-checked before locking target B.
 * 2. Start or resume locked session on B (adopting session's fixed batch parameters on resume).
 * 3. Upload remaining batches sequentially (idempotent retry on lost response).
 * 4. Verify target B integrity while B is STILL locked.
 * 5. If source check is required, verify source A while B is STILL locked.
 *    If A drifted, is unreachable, or source info is missing -> KEEP B LOCKED.
 * 6. Complete & unlock B atomically.
 */
export async function runRestoreFlow(
  options: RunRestoreFlowOptions,
): Promise<RunRestoreFlowResult> {
  const { plan, target, source, allowStandaloneUnlock = false } = options;

  const startRes = await target.startOrResume({
    file_fingerprint: plan.fileFingerprint,
    batch_size: plan.batchSize,
    max_batch_bytes: plan.maxBatchBytes,
    total_items: plan.totalItems,
    total_batches: plan.batches.length,
    expected_active_count: plan.expectedActiveCount,
    expected_links_count: plan.expectedLinksCount,
    expected_manifest_hash: plan.expectedManifestHash,
    require_source_check: Boolean(source),
    ...(options.sourceScopeScene !== undefined
      ? { source_scope_scene: options.sourceScopeScene }
      : {}),
    fallback_timestamp: plan.fallbackTimestamp,
  });

  const session = startRes.session;
  if (startRes.resumed && options.sourceScopeScene !== undefined) {
    assertRestoreScopeMatches(session.source_scope_scene, options.sourceScopeScene);
  }

  // On resume, adopt the session's persisted (batch_size, max_batch_bytes, started_at) so
  // changing CLI flags or wall-clock time for omitted timestamps never shifts batch boundaries or hashes.
  const effectivePlan =
    startRes.resumed &&
    (session.batch_size !== plan.batchSize ||
      session.max_batch_bytes !== plan.maxBatchBytes ||
      (plan.hasOmittedTimestamps && session.started_at !== plan.fallbackTimestamp))
      ? await prepareRestorePlan(plan.rawJson, {
          batchSize: session.batch_size,
          maxBatchBytes: session.max_batch_bytes,
          fallbackNowIso: session.started_at,
        })
      : plan;

  const batches = effectivePlan.batches;

  if (batches.length !== session.total_batches) {
    throw new RestoreConflictError(
      "RESTORE_VERIFICATION_FAILED",
      `Resumed batch count mismatch: session expects ${session.total_batches}, file produced ${batches.length}`,
    );
  }

  let appliedBatches = 0;
  let skippedBatches = session.next_batch_index;

  for (let idx = session.next_batch_index; idx < batches.length; idx++) {
    const batch = batches[idx]!;
    const chunkRes = await target.applyChunk({
      session_id: session.id,
      file_fingerprint: effectivePlan.fileFingerprint,
      batch_index: idx,
      records: batch.records,
    });
    if (chunkRes.status === "applied") {
      appliedBatches++;
    } else {
      skippedBatches++;
    }
    if (options.onBatchApplied) {
      await options.onBatchApplied(idx, batches.length);
    }
  }

  // Step 4: Verify target B integrity while B is STILL locked.
  const verification = await target.verify(session.id);
  if (!verification.ok) {
    throw new RestoreConflictError(
      "RESTORE_VERIFICATION_FAILED",
      `Target store verification failed while locked: ${verification.errors.join("; ")}`,
    );
  }

  // Step 5: Check source A while B is STILL locked (using strictly the session's persisted scope).
  const needsSourceCheck = session.require_source_check || Boolean(source);
  if (needsSourceCheck) {
    if (!source) {
      if (!allowStandaloneUnlock) {
        return {
          status: "locked_source_required",
          sessionId: session.id,
          resumed: startRes.resumed,
          totalItems: session.total_items,
          totalBatches: session.total_batches,
          appliedBatches,
          skippedBatches,
          targetMatchesFile: true,
          sourceMatchesFile: null,
          expectedManifestHash: session.expected_manifest_hash,
          targetSnapshotHash: verification.actual.snapshot_hash,
        };
      }
      // Explicit standalone override requested by admin
      const completeRes = await target.complete({
        session_id: session.id,
        standalone: true,
      });
      assertValidRestoreCompleteResult(completeRes, {
        sessionId: session.id,
        totalItems: session.total_items,
        snapshotHash: verification.actual.snapshot_hash,
        mode: "standalone",
      });
      return {
        status: "completed_standalone",
        sessionId: session.id,
        resumed: startRes.resumed,
        totalItems: session.total_items,
        totalBatches: session.total_batches,
        appliedBatches,
        skippedBatches,
        targetMatchesFile: true,
        sourceMatchesFile: null,
        expectedManifestHash: session.expected_manifest_hash,
        targetSnapshotHash: verification.actual.snapshot_hash,
      };
    }

    let sourceSnap: SnapshotFingerprint;
    try {
      sourceSnap = await source.getFingerprint(session.source_scope_scene ?? undefined);
    } catch (err) {
      return {
        status: "locked_source_unreachable",
        sessionId: session.id,
        resumed: startRes.resumed,
        totalItems: session.total_items,
        totalBatches: session.total_batches,
        appliedBatches,
        skippedBatches,
        targetMatchesFile: true,
        sourceMatchesFile: null,
        expectedManifestHash: session.expected_manifest_hash,
        targetSnapshotHash: verification.actual.snapshot_hash,
        sourceError: err instanceof Error ? err.message : "Source store unreachable",
      };
    }

    if (sourceSnap.snapshot_hash !== session.expected_manifest_hash) {
      return {
        status: "locked_source_changed",
        sessionId: session.id,
        resumed: startRes.resumed,
        totalItems: session.total_items,
        totalBatches: session.total_batches,
        appliedBatches,
        skippedBatches,
        targetMatchesFile: true,
        sourceMatchesFile: false,
        expectedManifestHash: session.expected_manifest_hash,
        targetSnapshotHash: verification.actual.snapshot_hash,
        sourceSnapshot: sourceSnap,
      };
    }

    // Step 6: Source matches file -> unlock B and verify target's completion confirmation!
    const completeRes = await target.complete({
      session_id: session.id,
      source_verified: true,
    });
    assertValidRestoreCompleteResult(completeRes, {
      sessionId: session.id,
      totalItems: session.total_items,
      snapshotHash: verification.actual.snapshot_hash,
      mode: "source_verified",
    });
    return {
      status: "completed_source_verified",
      sessionId: session.id,
      resumed: startRes.resumed,
      totalItems: session.total_items,
      totalBatches: session.total_batches,
      appliedBatches,
      skippedBatches,
      targetMatchesFile: true,
      sourceMatchesFile: true,
      expectedManifestHash: session.expected_manifest_hash,
      targetSnapshotHash: verification.actual.snapshot_hash,
      sourceSnapshot: sourceSnap,
    };
  }

  // Step 6 (standalone restore): only send `standalone: true` when explicitly requested
  // (`allowStandaloneUnlock`); if another command upgraded `require_source_check = true`
  // concurrently, the target keeps the store locked and returns RESTORE_SOURCE_CHECK_REQUIRED.
  let completeRes: RestoreCompleteResult;
  try {
    completeRes = await target.complete({
      session_id: session.id,
      ...(allowStandaloneUnlock ? { standalone: true } : {}),
    });
  } catch (err) {
    if (
      !allowStandaloneUnlock &&
      err instanceof RestoreConflictError &&
      err.code === "RESTORE_SOURCE_CHECK_REQUIRED"
    ) {
      return {
        status: "locked_source_required",
        sessionId: session.id,
        resumed: startRes.resumed,
        totalItems: session.total_items,
        totalBatches: session.total_batches,
        appliedBatches,
        skippedBatches,
        targetMatchesFile: true,
        sourceMatchesFile: null,
        expectedManifestHash: session.expected_manifest_hash,
        targetSnapshotHash: verification.actual.snapshot_hash,
      };
    }
    throw err;
  }
  assertValidRestoreCompleteResult(completeRes, {
    sessionId: session.id,
    totalItems: session.total_items,
    snapshotHash: verification.actual.snapshot_hash,
    mode: "standalone",
  });
  return {
    status: "completed_standalone",
    sessionId: session.id,
    resumed: startRes.resumed,
    totalItems: session.total_items,
    totalBatches: session.total_batches,
    appliedBatches,
    skippedBatches,
    targetMatchesFile: true,
    sourceMatchesFile: null,
    expectedManifestHash: session.expected_manifest_hash,
    targetSnapshotHash: verification.actual.snapshot_hash,
  };
}
