import {
  assertSceneAccess,
  assertToolPermission,
  resolveAllowedScenes,
} from "./auth.js";
import {
  canonicalizeAccented,
  computeContentHash,
  createMemoryId,
  toMemoryView,
  type MemoryView,
  type ToolExecutionContext,
} from "./memory-tools.js";
import { canonicalizeScene, normalizeForSearch } from "./normalize.js";
import {
  clearMemoryInputSchema,
  exportMemoryInputSchema,
  getPersonaInputSchema,
  importMemoryInputSchema,
  memoryStatusInputSchema,
} from "./schemas.js";
import { assertNoSecret, checkSecret } from "./secret-guard.js";
import {
  ExportConflictError,
  RestoreInProgressError,
  type CreateMemoryRecord,
} from "./storage.js";
import {
  DEFAULT_SCENE,
  type ExportFormat,
  type Memory,
  type RestoreSession,
  type StorageDriver,
} from "./types.js";

export const EXPORT_FORMAT_VERSION = 1 as const;
const EXPORT_PAGE_SIZE = 1_000;
const MAX_CONSISTENT_EXPORT_ATTEMPTS = 4;

export interface GetPersonaResult {
  items: MemoryView[];
  total: number;
}

export interface MemoryStatusResult {
  healthy: boolean;
  driver: StorageDriver;
  total: number;
  by_scene: Record<string, number>;
  by_device: Record<string, number>;
  restore_in_progress?: boolean;
  restore_session?: RestoreSession;
}

export interface ExportMemoryResult {
  format: ExportFormat;
  count: number;
  content: string;
}

export interface ImportBlockedItem {
  index: number;
  reason: string;
}

export interface ImportMemoryResult {
  total: number;
  imported: number;
  skipped: number;
  blocked: number;
  blocked_items: ImportBlockedItem[];
}

export interface ClearMemoryResult {
  cleared: true;
  deleted: number;
}

async function collectAllScopedMemories(
  ctx: ToolExecutionContext,
  allowedScenes: readonly string[],
  filters: { scene?: string; type?: Memory["type"]; includeSuperseded?: boolean },
): Promise<Memory[]> {
  // Never stitch rows across separate timestamps: return ONLY when a single atomic
  // `listMemories(offset=0, limit=requestLimit)` call returns all `total` scoped rows
  // (SQLite executes COUNT + SELECT in one read transaction; D1 executes them in one
  // atomic db.batch()). Works for deletes, inserts, paired swaps, and content updates
  // without changing the StorageAdapter contract or DB schema.
  let requestLimit = EXPORT_PAGE_SIZE;

  for (let attempt = 0; attempt < MAX_CONSISTENT_EXPORT_ATTEMPTS; attempt++) {
    const page = await ctx.adapter.listMemories({
      allowedScenes,
      scene: filters.scene,
      type: filters.type,
      includeSuperseded: filters.includeSuperseded,
      limit: requestLimit,
      offset: 0,
    });

    if (page.total === 0 && page.items.length === 0) {
      return [];
    }

    if (page.items.length === page.total) {
      return page.items;
    }

    requestLimit = Math.max(page.total, requestLimit + 1);
  }

  throw new ExportConflictError();
}

function computeSafeBacktickFence(text: string): string {
  let maxRun = 0;
  let currentRun = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "`") {
      currentRun++;
      if (currentRun > maxRun) maxRun = currentRun;
    } else {
      currentRun = 0;
    }
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

function formatMemoriesAsMarkdown(
  memories: readonly MemoryView[],
  exportedAt: string,
): string {
  const lines: string[] = [
    "# OwnBrain Memory Export",
    "",
    `- Exported at: ${exportedAt}`,
    `- Total memories: ${memories.length}`,
    "",
  ];

  const grouped = new Map<string, MemoryView[]>();
  for (const memory of memories) {
    const list = grouped.get(memory.scene);
    if (list) {
      list.push(memory);
    } else {
      grouped.set(memory.scene, [memory]);
    }
  }

  const sortedScenes = Array.from(grouped.keys()).sort((a, b) =>
    a.localeCompare(b),
  );
  for (const scene of sortedScenes) {
    lines.push(`## ${scene}`, "");
    const items = grouped.get(scene) ?? [];
    for (const item of items) {
      const meta = [
        item.type,
        `priority ${item.priority}`,
        item.created_at,
        item.device ? `device: ${item.device}` : null,
        item.superseded_by ? `superseded_by: ${item.superseded_by}` : null,
      ]
        .filter((part): part is string => part !== null)
        .join(", ");
      if (/[\r\n]/.test(item.content)) {
        // Wrap multi-line memories in a 4-space-indented fenced block so embedded
        // headings (e.g. `## Private`) or list markers cannot spoof export structure.
        const fence = computeSafeBacktickFence(item.content);
        const contentLines = item.content.split(/\r\n|\r|\n/);
        lines.push(`- [${meta}]`);
        lines.push(`    ${fence}text`);
        for (const contentLine of contentLines) {
          lines.push(`    ${contentLine}`);
        }
        lines.push(`    ${fence}`);
      } else {
        lines.push(`- [${meta}] ${item.content}`);
      }
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

function checkItemSecrets(item: {
  content: string;
  scene: string;
  device?: string | null;
  client?: string | null;
}): string | null {
  const candidates = [item.content, item.scene, item.device, item.client];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length > 0) {
      const verdict = checkSecret(candidate);
      if (!verdict.allowed) {
        return verdict.reason;
      }
    }
  }
  return null;
}

export async function getPersonaTool(
  ctx: ToolExecutionContext,
  rawInput: unknown = {},
): Promise<GetPersonaResult> {
  assertToolPermission(ctx.auth, "get_persona");
  const input = getPersonaInputSchema.parse(rawInput);

  // Run Secret Guard before scene scope check so secrets in `scene` are never echoed.
  if (input.scene !== undefined) {
    assertNoSecret(input.scene);
  }
  const allowedScenes = resolveAllowedScenes(ctx.auth, input.scene);

  const rawRecords = await collectAllScopedMemories(ctx, allowedScenes, {
    scene: input.scene,
    type: "persona",
    includeSuperseded: input.include_superseded,
  });

  // Sort by priority DESC, created_at DESC, id ASC so deduplication across
  // multiple allowed scenes keeps the highest-priority, newest persona record.
  rawRecords.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    if (b.created_at !== a.created_at) {
      return b.created_at.localeCompare(a.created_at);
    }
    return a.id.localeCompare(b.id);
  });

  const seen = new Set<string>();
  const items: MemoryView[] = [];
  for (const record of rawRecords) {
    const key = canonicalizeAccented(record.content);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    items.push(toMemoryView(record));
  }

  return { items, total: items.length };
}

export async function memoryStatusTool(
  ctx: ToolExecutionContext,
  rawInput: unknown = {},
): Promise<MemoryStatusResult> {
  assertToolPermission(ctx.auth, "memory_status");
  memoryStatusInputSchema.parse(rawInput);
  const allowedScenes = resolveAllowedScenes(ctx.auth);

  try {
    const stats = await ctx.adapter.getMemoryStats(allowedScenes);
    return {
      healthy: true,
      driver: ctx.adapter.driver,
      total: stats.total,
      by_scene: stats.byScene,
      by_device: stats.byDevice,
    };
  } catch (err) {
    if (err instanceof RestoreInProgressError && ctx.auth.permissions === "admin") {
      const active = await ctx.adapter.getActiveRestoreSession();
      return {
        healthy: true,
        driver: ctx.adapter.driver,
        total: active?.currentMemoryCount ?? 0,
        by_scene: {},
        by_device: {},
        restore_in_progress: true,
        restore_session: active?.session,
      };
    }
    throw err;
  }
}

export async function exportMemoryTool(
  ctx: ToolExecutionContext,
  rawInput: unknown = {},
): Promise<ExportMemoryResult> {
  assertToolPermission(ctx.auth, "export_memory");
  const input = exportMemoryInputSchema.parse(rawInput);

  if (input.scene !== undefined) {
    assertNoSecret(input.scene);
  }
  const allowedScenes = resolveAllowedScenes(ctx.auth, input.scene);

  const rawRecords = await collectAllScopedMemories(ctx, allowedScenes, {
    scene: input.scene,
    includeSuperseded: true,
  });
  const memories = rawRecords.map(toMemoryView);
  const exportedAt = (ctx.now ?? (() => new Date()))().toISOString();

  if (input.format === "markdown") {
    return {
      format: "markdown",
      count: memories.length,
      content: formatMemoriesAsMarkdown(memories, exportedAt),
    };
  }

  const payload = {
    version: EXPORT_FORMAT_VERSION,
    exported_at: exportedAt,
    memories,
  };
  return {
    format: "json",
    count: memories.length,
    content: JSON.stringify(payload, null, 2),
  };
}

export async function importMemoryTool(
  ctx: ToolExecutionContext,
  rawInput: unknown,
): Promise<ImportMemoryResult> {
  assertToolPermission(ctx.auth, "import_memory");
  const input = importMemoryInputSchema.parse(rawInput);

  const nowIso = (ctx.now ?? (() => new Date()))().toISOString();

  // Fetch existing scene spellings ONCE (1 single query total, zero per-item queries on D1)
  // so imported items reuse existing scene casing and map `general` -> `General`.
  const existingScenes = await ctx.adapter.listDistinctScenes();
  const canonicalSceneByKey = new Map<string, string>([
    [canonicalizeScene(DEFAULT_SCENE), DEFAULT_SCENE],
  ]);
  const legacyVariantSceneKeys = new Set<string>();
  for (const existingScene of existingScenes) {
    const key = canonicalizeScene(existingScene);
    const canonical = canonicalSceneByKey.get(key);
    if (canonical === undefined) {
      canonicalSceneByKey.set(key, existingScene);
    } else if (existingScene !== canonical) {
      // Legacy DB contains >= 2 spellings for this scene_key or lowercase `general`
      // alongside canonical `General`.
      legacyVariantSceneKeys.add(key);
    }
  }

  let inBatchSkipped = 0;
  let blocked = 0;
  const blockedItems: ImportBlockedItem[] = [];
  const seenKeys = new Map<string, string>();
  const sourceIdMap = new Map<string, string>();
  const blockedSourceIds = new Set<string>();
  const pendingCandidates: Array<{
    sourceId?: string;
    record: CreateMemoryRecord;
    rawSupersededBy: string | null;
  }> = [];

  for (let index = 0; index < input.memories.length; index++) {
    const item = input.memories[index]!;

    const secretReason = checkItemSecrets(item);
    if (secretReason !== null) {
      blocked++;
      blockedItems.push({ index, reason: secretReason });
      if (item.id) {
        blockedSourceIds.add(item.id);
      }
      continue;
    }

    assertSceneAccess(ctx.auth, item.scene);

    const sceneKey = canonicalizeScene(item.scene);
    let resolvedScene = canonicalSceneByKey.get(sceneKey);
    if (resolvedScene === undefined) {
      resolvedScene = item.scene;
      canonicalSceneByKey.set(sceneKey, resolvedScene);
    }

    const contentHash = await computeContentHash(item.content);
    const dedupKey = `${sceneKey}\u0000${contentHash}`;
    const existingWinnerId = seenKeys.get(dedupKey);
    if (existingWinnerId !== undefined) {
      inBatchSkipped++;
      if (item.id) {
        sourceIdMap.set(item.id, existingWinnerId);
      }
      continue;
    }

    const newId = createMemoryId();
    seenKeys.set(dedupKey, newId);
    if (item.id) {
      sourceIdMap.set(item.id, newId);
    }

    const createdAt = item.created_at ?? nowIso;
    const updatedAt = item.updated_at ?? createdAt;
    pendingCandidates.push({
      sourceId: item.id,
      record: {
        id: newId,
        content: item.content,
        type: item.type,
        scene: resolvedScene,
        priority: item.priority,
        device: item.device ?? null,
        client: item.client ?? null,
        content_normalized: normalizeForSearch(item.content),
        content_hash: contentHash,
        superseded_by: null,
        created_at: createdAt,
        updated_at: updatedAt,
      },
      rawSupersededBy: item.superseded_by ?? null,
    });
  }

  // For legacy DBs that hold another spelling for a scene_key (e.g. >= 2 spellings or
  // lowercase `general`), DB-level UNIQUE(scene, content_hash) cannot catch cross-spelling
  // duplicates on INSERT OR IGNORE. Pre-check only candidates in those legacy scene keys in
  // one findMemoriesByHashes() call (0 extra queries on clean DBs).
  if (legacyVariantSceneKeys.size > 0 && pendingCandidates.length > 0) {
    const variantPairs: Array<{ scene: string; contentHash: string }> = [];
    for (const entry of pendingCandidates) {
      if (legacyVariantSceneKeys.has(canonicalizeScene(entry.record.scene))) {
        variantPairs.push({
          scene: entry.record.scene,
          contentHash: entry.record.content_hash,
        });
      }
    }

    if (variantPairs.length > 0) {
      const existingMatches = await ctx.adapter.findMemoriesByHashes(variantPairs);
      if (existingMatches.length > 0) {
        const existingMatchByKey = new Map<string, Memory>();
        for (const match of existingMatches) {
          const dedupKey = `${canonicalizeScene(match.scene)}\u0000${match.content_hash}`;
          const prev = existingMatchByKey.get(dedupKey);
          if (!prev || (prev.superseded_by !== null && match.superseded_by === null)) {
            existingMatchByKey.set(dedupKey, match);
          }
        }

        const remappedNewIds = new Map<string, string>();
        const filteredCandidates: typeof pendingCandidates = [];
        for (const entry of pendingCandidates) {
          const dedupKey = `${canonicalizeScene(entry.record.scene)}\u0000${entry.record.content_hash}`;
          const existingMatch = existingMatchByKey.get(dedupKey);
          if (existingMatch !== undefined) {
            inBatchSkipped++;
            remappedNewIds.set(entry.record.id, existingMatch.id);
            if (entry.sourceId) {
              sourceIdMap.set(entry.sourceId, existingMatch.id);
            }
          } else {
            filteredCandidates.push(entry);
          }
        }

        if (remappedNewIds.size > 0) {
          for (const [srcId, mappedId] of sourceIdMap.entries()) {
            const existingDbId = remappedNewIds.get(mappedId);
            if (existingDbId !== undefined) {
              sourceIdMap.set(srcId, existingDbId);
            }
          }
          pendingCandidates.length = 0;
          pendingCandidates.push(...filteredCandidates);
        }
      }
    }
  }

  // Resolve superseded_by targets safely (zero extra queries when no superseded_by links exist):
  // 1. If a referenced replacement in the batch already exists in DB (will be skipped as duplicate),
  //    remap superseded_by to the existing DB record's real ID instead of an uninserted new ID.
  // 2. If a referenced replacement is missing from both batch and DB (e.g. filtered by scene or
  //    blocked by Secret Guard), import the item as active (`superseded_by: null`) rather than hidden.
  const referencedSourceIds = new Set<string>();
  for (const entry of pendingCandidates) {
    if (entry.rawSupersededBy !== null) {
      referencedSourceIds.add(entry.rawSupersededBy);
    }
  }

  if (referencedSourceIds.size > 0) {
    // Batch-lookup all referenced in-batch items in a single json_each(?) query
    // so imports with 80+ superseded pairs stay well under D1's 50-query free-tier limit.
    const referencedRecordIds = new Set<string>();
    for (const refId of referencedSourceIds) {
      const mapped = sourceIdMap.get(refId);
      if (mapped !== undefined) {
        referencedRecordIds.add(mapped);
      }
    }

    const referencedPairs: Array<{ scene: string; contentHash: string }> = [];
    const pairKeyToRecordIds = new Map<string, string[]>();
    for (const entry of pendingCandidates) {
      if (referencedRecordIds.has(entry.record.id)) {
        const pairKey = `${canonicalizeScene(entry.record.scene)}\u0000${entry.record.content_hash}`;
        const list = pairKeyToRecordIds.get(pairKey);
        if (list) {
          list.push(entry.record.id);
        } else {
          pairKeyToRecordIds.set(pairKey, [entry.record.id]);
          referencedPairs.push({
            scene: entry.record.scene,
            contentHash: entry.record.content_hash,
          });
        }
      }
    }

    if (referencedPairs.length > 0) {
      const existingMatches =
        await ctx.adapter.findMemoriesByHashes(referencedPairs);
      const remappedRecordIds = new Map<string, string>();
      for (const existingInDb of existingMatches) {
        const pairKey = `${canonicalizeScene(existingInDb.scene)}\u0000${existingInDb.content_hash}`;
        const recordIds = pairKeyToRecordIds.get(pairKey);
        if (recordIds) {
          for (const recId of recordIds) {
            if (!remappedRecordIds.has(recId) || existingInDb.superseded_by === null) {
              remappedRecordIds.set(recId, existingInDb.id);
            }
          }
        }
      }
      if (remappedRecordIds.size > 0) {
        for (const [sourceId, mappedId] of sourceIdMap.entries()) {
          const existingDbId = remappedRecordIds.get(mappedId);
          if (existingDbId !== undefined) {
            sourceIdMap.set(sourceId, existingDbId);
          }
        }
      }
    }
  }

  // Batch-lookup external references not present in the batch in a single json_each(?) query.
  const externalRefIdsToCheck: string[] = [];
  for (const refId of referencedSourceIds) {
    if (!sourceIdMap.has(refId) && !blockedSourceIds.has(refId)) {
      externalRefIdsToCheck.push(refId);
    }
  }
  const validExternalTargets = new Map<string, string>();
  if (externalRefIdsToCheck.length > 0) {
    const existingExternalRows = await ctx.adapter.getMemoriesByIds(
      externalRefIdsToCheck,
    );
    for (const existingRef of existingExternalRows) {
      if (existingRef.superseded_by === null) {
        validExternalTargets.set(existingRef.id, existingRef.id);
      }
    }
  }

  // First pass: map every candidate's superseded_by to a verified target ID (or null).
  const mappedNext = new Map<string, string | null>();
  const batchIds = new Set(pendingCandidates.map((e) => e.record.id));
  for (const entry of pendingCandidates) {
    let targetId: string | null = null;
    if (entry.rawSupersededBy !== null && !blockedSourceIds.has(entry.rawSupersededBy)) {
      if (sourceIdMap.has(entry.rawSupersededBy)) {
        targetId = sourceIdMap.get(entry.rawSupersededBy)!;
      } else if (validExternalTargets.has(entry.rawSupersededBy)) {
        targetId = validExternalTargets.get(entry.rawSupersededBy)!;
      }
    }
    if (targetId === entry.record.id) {
      targetId = null;
    }
    mappedNext.set(entry.record.id, targetId);
  }

  // Second pass (iterative O(N), zero recursion): break any cycles in the in-batch
  // supersede graph AND compute topological depth (0 = head / external target, 1 = points
  // to depth 0, ...) so even a 20,000-node linear chain never overflows the call stack
  // or degenerates to O(N^2).
  // Node states: undefined = unvisited, 1 = on current path, 2 = finalized.
  const visitState = new Map<string, 1 | 2>();
  const depthMemo = new Map<string, number>();

  for (const entry of pendingCandidates) {
    const startId = entry.record.id;
    if (visitState.get(startId) === 2) {
      continue;
    }

    const path: string[] = [];
    let cursor: string | null = startId;
    while (cursor !== null && batchIds.has(cursor)) {
      const st = visitState.get(cursor);
      if (st === 2) {
        break;
      }
      if (st === 1) {
        // Back-edge detected: break the cycle on the last node in `path` so the cycle
        // becomes a finite chain ending at an active head with zero vanished records.
        const cycleTail = path[path.length - 1]!;
        mappedNext.set(cycleTail, null);
        break;
      }
      visitState.set(cursor, 1);
      path.push(cursor);
      cursor = mappedNext.get(cursor) ?? null;
    }

    for (let i = path.length - 1; i >= 0; i--) {
      const nodeId = path[i]!;
      const nextId = mappedNext.get(nodeId) ?? null;
      const depth =
        nextId !== null && batchIds.has(nextId)
          ? (depthMemo.get(nextId) ?? 0) + 1
          : 0;
      depthMemo.set(nodeId, depth);
      visitState.set(nodeId, 2);
    }
  }

  // Order candidates topologically (targets BEFORE dependents: depth 0 -> depth 1 -> ...)
  // so chunked D1 imports never commit a superseded item before its replacement target exists.
  const referencedByBatch = new Set<string>();
  for (const targetId of mappedNext.values()) {
    if (targetId !== null && batchIds.has(targetId)) {
      referencedByBatch.add(targetId);
    }
  }

  const orderedEntries = pendingCandidates
    .map((entry, originalIndex) => ({
      entry,
      originalIndex,
      depth: depthMemo.get(entry.record.id) ?? 0,
      isReferenced: referencedByBatch.has(entry.record.id) ? 0 : 1,
    }))
    .sort((a, b) => {
      if (a.depth !== b.depth) {
        return a.depth - b.depth;
      }
      if (a.isReferenced !== b.isReferenced) {
        return a.isReferenced - b.isReferenced;
      }
      return a.originalIndex - b.originalIndex;
    });

  const candidates: CreateMemoryRecord[] = orderedEntries.map(({ entry }) => ({
    ...entry.record,
    superseded_by: mappedNext.get(entry.record.id) ?? null,
  }));

  const batchResult = await ctx.adapter.createMemoriesBatch(candidates);

  return {
    total: input.memories.length,
    imported: batchResult.imported,
    skipped: inBatchSkipped + batchResult.skipped,
    blocked,
    blocked_items: blockedItems,
  };
}

export async function clearMemoryTool(
  ctx: ToolExecutionContext,
  rawInput: unknown,
): Promise<ClearMemoryResult> {
  assertToolPermission(ctx.auth, "clear_memory");
  const input = clearMemoryInputSchema.parse(rawInput);
  if (input.scene !== undefined) {
    assertNoSecret(input.scene);
  }

  const deleted = await ctx.adapter.clearMemories(input.scene);
  return { cleared: true, deleted };
}
