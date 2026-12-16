import type { z } from "zod";
import { assertSceneAccess, assertToolPermission } from "./auth.js";
import {
  computeContentHash,
  createMemoryId,
  type ToolExecutionContext,
} from "./memory-tools.js";
import { canonicalizeScene, normalizeForSearch } from "./normalize.js";
import { buildQ3Key } from "./restore.js";
import { importMemoryInputSchema } from "./schemas.js";
import { checkSecret } from "./secret-guard.js";
import type { CreateMemoryRecord, MergeDbMemoryMatch } from "./storage.js";
import {
  DEFAULT_SCENE,
  type ImportConflictGroup,
  type ImportConflictItem,
  type MemoryType,
  type MergeConflictReason,
} from "./types.js";

const MERGE_ID_RANDOM_BYTES = 12;

export interface MergeBlockedItem {
  index: number;
  reason: string;
}

export interface MergeImportResult {
  total: number;
  imported: number;
  skipped: number;
  conflicted: number;
  blocked: number;
  blocked_items: MergeBlockedItem[];
  conflict_groups: ImportConflictGroup[];
}

interface MergeOccurrence {
  sourceIndex: number;
  sourceId?: string;
  rawScene: string;
  sceneKey: string;
  content: string;
  type: MemoryType;
  priority: number;
  device: string | null;
  client: string | null;
  rawSupersededBy: string | null;
  createdAt: string;
  updatedAt: string;
  contentHash: string;
  q3Key: string;
}

type ResolvedImportTarget =
  | { kind: "none"; targetKey: null; externalId: null }
  | { kind: "in_file"; targetKey: string; externalId: null }
  | { kind: "external"; targetKey: string; externalId: string }
  | { kind: "ambiguous_id"; targetKeys: string[] }
  | {
      kind: "missing_target";
      missingTargetId: string;
      blockedBySecretGuard: boolean;
    };

function createMergeId(): string {
  const bytes = new Uint8Array(MERGE_ID_RANDOM_BYTES);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return `mrg_${hex}`;
}

function checkItemSecrets(item: {
  content: string;
  scene: string;
  device?: string | null;
  client?: string | null;
}): string | null {
  const fields = [item.content, item.scene, item.device, item.client];
  for (const value of fields) {
    if (value) {
      const verdict = checkSecret(value);
      if (!verdict.allowed) {
        return verdict.reason;
      }
    }
  }
  return null;
}

function computeDbTargetKey(match: MergeDbMemoryMatch): string | null {
  if (match.superseded_by === null) {
    return null;
  }
  if (match.target_scene_key !== null && match.target_content_hash !== null) {
    return `${match.target_scene_key}\u0000${match.target_content_hash}`;
  }
  return `id:${match.superseded_by}`;
}

/**
 * Iterative Disjoint-Set Union (Union-Find) with path halving & union by rank.
 * Strictly non-recursive so 20,000-node chains never overflow the call stack.
 */
class DisjointSet {
  private readonly parent = new Map<string, string>();
  private readonly rank = new Map<string, number>();

  add(x: string): void {
    if (!this.parent.has(x)) {
      this.parent.set(x, x);
      this.rank.set(x, 0);
    }
  }

  find(x: string): string {
    let cur = x;
    while (this.parent.get(cur) !== cur) {
      const p = this.parent.get(cur)!;
      const gp = this.parent.get(p)!;
      this.parent.set(cur, gp);
      cur = gp;
    }
    return cur;
  }

  union(a: string, b: string): void {
    this.add(a);
    this.add(b);
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) {
      return;
    }
    const rankA = this.rank.get(ra) ?? 0;
    const rankB = this.rank.get(rb) ?? 0;
    if (rankA < rankB) {
      this.parent.set(ra, rb);
    } else if (rankA > rankB) {
      this.parent.set(rb, ra);
    } else {
      this.parent.set(rb, ra);
      this.rank.set(ra, rankA + 1);
    }
  }
}

/**
 * Executes Basic Merge (Q10) with M1-a whole-group atomic publishing:
 * 1. Keeps ALL non-blocked source occurrences and edges BEFORE deduplication (order-independent).
 * 2. Reads target DB matches + `memories_version` atomically via `readMergeLookupSnapshot`.
 * 3. Builds undirected connected components over Q3 keys via iterative Union-Find.
 * 4. Skips any component containing `missing_superseded_target` (Q10.4), `in_file_conflicting_states`,
 *    or DB-vs-import conflicts (`target_active_import_superseded`, `target_superseded_import_active`,
 *    `different_replacement`), while still importing independent clean components.
 * 5. Publishes all clean new records atomically via `publishMergeRecordsAtomic` (1-statement
 *    guarded publish on D1; `BEGIN IMMEDIATE` on SQLite) so target mutations or incomplete
 *    staging never commit partial rows.
 */
export async function executeBasicMerge(
  ctx: ToolExecutionContext,
  rawInput: unknown,
): Promise<MergeImportResult> {
  assertToolPermission(ctx.auth, "import_memory");
  const input: z.infer<typeof importMemoryInputSchema> =
    importMemoryInputSchema.parse(rawInput);

  const nowDate = (ctx.now ?? (() => new Date()))();
  const nowIso = nowDate.toISOString();

  // Pass 1: Secret Guard, scene access, Q3 keys — preserve EVERY non-blocked occurrence & edge.
  let blocked = 0;
  const blockedItems: MergeBlockedItem[] = [];
  const blockedSourceIds = new Set<string>();
  const occurrences: MergeOccurrence[] = [];
  const occurrencesByKey = new Map<string, MergeOccurrence[]>();
  const sourceIdToKeys = new Map<string, Set<string>>();
  const contentHashSet = new Set<string>();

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
    const contentHash = await computeContentHash(item.content);
    const q3Key = buildQ3Key(sceneKey, contentHash);
    const createdAt = item.created_at ?? nowIso;
    const updatedAt = item.updated_at ?? createdAt;

    const occ: MergeOccurrence = {
      sourceIndex: index,
      sourceId: item.id,
      rawScene: item.scene,
      sceneKey,
      content: item.content,
      type: item.type,
      priority: item.priority,
      device: item.device ?? null,
      client: item.client ?? null,
      rawSupersededBy: item.superseded_by ?? null,
      createdAt,
      updatedAt,
      contentHash,
      q3Key,
    };

    occurrences.push(occ);
    contentHashSet.add(contentHash);

    const keyList = occurrencesByKey.get(q3Key);
    if (keyList) {
      keyList.push(occ);
    } else {
      occurrencesByKey.set(q3Key, [occ]);
    }

    if (item.id) {
      let idKeys = sourceIdToKeys.get(item.id);
      if (!idKeys) {
        idKeys = new Set<string>();
        sourceIdToKeys.set(item.id, idKeys);
      }
      idKeys.add(q3Key);
    }
  }

  // Collect external superseded_by IDs (present neither in this file nor blocked by Secret Guard)
  const externalIdSet = new Set<string>();
  for (const occ of occurrences) {
    if (
      occ.rawSupersededBy !== null &&
      !sourceIdToKeys.has(occ.rawSupersededBy) &&
      !blockedSourceIds.has(occ.rawSupersededBy)
    ) {
      externalIdSet.add(occ.rawSupersededBy);
    }
  }

  // Pass 2: Atomic snapshot lookup (memories_version + scenes + hash matches w/ target Q3 + external IDs)
  const snapshot = await ctx.adapter.readMergeLookupSnapshot({
    contentHashes: Array.from(contentHashSet),
    externalIds: Array.from(externalIdSet),
  });

  // Canonicalize scene casing reusing existing DB spellings and mapping `general` -> `General`
  const canonicalSceneByKey = new Map<string, string>([
    [canonicalizeScene(DEFAULT_SCENE), DEFAULT_SCENE],
  ]);
  for (const existingScene of snapshot.distinctScenes) {
    const key = canonicalizeScene(existingScene);
    if (!canonicalSceneByKey.has(key)) {
      canonicalSceneByKey.set(key, existingScene);
    }
  }
  for (const occ of occurrences) {
    if (!canonicalSceneByKey.has(occ.sceneKey)) {
      canonicalSceneByKey.set(occ.sceneKey, occ.rawScene);
    }
  }

  const dbByKey = new Map<string, MergeDbMemoryMatch>();
  for (const m of snapshot.matchedByHash) {
    const k = `${m.scene_key}\u0000${m.content_hash}`;
    const prev = dbByKey.get(k);
    // If legacy DB has >=2 spellings for the same Q3 key, prefer active row deterministically.
    if (!prev || (prev.superseded_by !== null && m.superseded_by === null)) {
      dbByKey.set(k, m);
    }
  }

  const externalByIdMap = new Map<string, MergeDbMemoryMatch>();
  for (const ext of snapshot.externalById) {
    externalByIdMap.set(ext.id, ext);
  }

  // Pass 3: Resolve EVERY occurrence's target & build undirected connected components (order-independent)
  const resolvedByOccIndex = new Map<number, ResolvedImportTarget>();
  const dsu = new DisjointSet();

  for (const q3Key of occurrencesByKey.keys()) {
    dsu.add(q3Key);
  }

  // Union any distinct Q3 keys that share the same non-empty sourceId (ambiguous source ID).
  const ambiguousSourceIds = new Set<string>();
  for (const [srcId, keys] of sourceIdToKeys.entries()) {
    if (keys.size > 1) {
      ambiguousSourceIds.add(srcId);
      const arr = Array.from(keys);
      for (let i = 1; i < arr.length; i++) {
        dsu.union(arr[0]!, arr[i]!);
      }
    }
  }

  for (const occ of occurrences) {
    let resolved: ResolvedImportTarget;
    if (occ.rawSupersededBy === null) {
      resolved = { kind: "none", targetKey: null, externalId: null };
    } else if (blockedSourceIds.has(occ.rawSupersededBy)) {
      resolved = {
        kind: "missing_target",
        missingTargetId: occ.rawSupersededBy,
        blockedBySecretGuard: true,
      };
    } else if (sourceIdToKeys.has(occ.rawSupersededBy)) {
      const targetKeys = sourceIdToKeys.get(occ.rawSupersededBy)!;
      if (targetKeys.size > 1) {
        const arr = Array.from(targetKeys);
        resolved = { kind: "ambiguous_id", targetKeys: arr };
        for (const tk of arr) {
          dsu.union(occ.q3Key, tk);
        }
      } else {
        const targetKey = targetKeys.values().next().value!;
        if (targetKey === occ.q3Key) {
          resolved = { kind: "none", targetKey: null, externalId: null };
        } else {
          resolved = { kind: "in_file", targetKey, externalId: null };
          dsu.union(occ.q3Key, targetKey);
        }
      }
    } else if (externalByIdMap.has(occ.rawSupersededBy)) {
      const ext = externalByIdMap.get(occ.rawSupersededBy)!;
      const extQ3Key = `${ext.scene_key}\u0000${ext.content_hash}`;
      if (extQ3Key === occ.q3Key) {
        resolved = { kind: "none", targetKey: null, externalId: null };
      } else {
        // Distinguish an existing DB record (active OR superseded in history) from a missing ID:
        // preserve the direct link (`ext.id`), AND union into the file's connected component
        // whenever that Q3 key also appears in the import file so conflict groups stay unified.
        resolved = {
          kind: "external",
          targetKey: extQ3Key,
          externalId: ext.id,
        };
        if (occurrencesByKey.has(extQ3Key)) {
          dsu.union(occ.q3Key, extQ3Key);
        }
      }
    } else {
      // Q10.4: Replacement ID exists in neither the import file nor the target DB.
      // Never downgrade to active (`superseded_by: null`); record as missing target so
      // the entire connected component is safely flagged and skipped.
      resolved = {
        kind: "missing_target",
        missingTargetId: occ.rawSupersededBy,
        blockedBySecretGuard: false,
      };
    }
    resolvedByOccIndex.set(occ.sourceIndex, resolved);
  }

  // Group Q3 keys by connected component root
  const componentKeysMap = new Map<string, string[]>();
  for (const q3Key of occurrencesByKey.keys()) {
    const root = dsu.find(q3Key);
    const list = componentKeysMap.get(root);
    if (list) {
      list.push(q3Key);
    } else {
      componentKeysMap.set(root, [q3Key]);
    }
  }

  // Sort components deterministically by lowest sourceIndex
  const components = Array.from(componentKeysMap.values())
    .map((keys) => {
      let minIdx = Number.MAX_SAFE_INTEGER;
      for (const k of keys) {
        for (const occ of occurrencesByKey.get(k)!) {
          if (occ.sourceIndex < minIdx) {
            minIdx = occ.sourceIndex;
          }
        }
      }
      return { keys, minIdx };
    })
    .sort((a, b) => a.minIdx - b.minIdx);

  // Pass 4: Detect conflicts per component; cleanly separate conflicted vs clean components
  let skipped = 0;
  let conflicted = 0;
  const conflictGroups: ImportConflictGroup[] = [];
  const finalIdByKey = new Map<string, string>();
  const cleanNewEntries: Array<{
    q3Key: string;
    record: CreateMemoryRecord;
    resolvedTarget: ResolvedImportTarget;
    originalIndex: number;
  }> = [];

  for (const comp of components) {
    const conflictingItems: ImportConflictItem[] = [];
    const compOccurrences: MergeOccurrence[] = [];

    for (const q3Key of comp.keys) {
      const keyOccs = occurrencesByKey.get(q3Key)!;
      compOccurrences.push(...keyOccs);

      // 4a. Check missing replacement targets (Q10.4) & in-file conflicting states (order-independent)
      const distinctStates = new Set<string>();
      let hasAmbiguous = false;
      const missingTargetOccs: Array<{
        occ: MergeOccurrence;
        missingTargetId: string;
      }> = [];
      for (const occ of keyOccs) {
        if (occ.sourceId && ambiguousSourceIds.has(occ.sourceId)) {
          hasAmbiguous = true;
        }
        const res = resolvedByOccIndex.get(occ.sourceIndex)!;
        if (res.kind === "ambiguous_id") {
          hasAmbiguous = true;
        } else if (res.kind === "missing_target") {
          missingTargetOccs.push({ occ, missingTargetId: res.missingTargetId });
          distinctStates.add(`__MISSING__:${res.missingTargetId}`);
        } else {
          distinctStates.add(res.targetKey ?? "__ACTIVE__");
        }
      }

      if (missingTargetOccs.length > 0) {
        const dbMatch = dbByKey.get(q3Key);
        const reportedIndices = new Set<number>();
        for (const { occ, missingTargetId } of missingTargetOccs) {
          reportedIndices.add(occ.sourceIndex);
          conflictingItems.push({
            source_index: occ.sourceIndex,
            ...(occ.sourceId ? { source_id: occ.sourceId } : {}),
            ...(dbMatch ? { target_id: dbMatch.id } : {}),
            scene: canonicalSceneByKey.get(occ.sceneKey) ?? occ.rawScene,
            reason: "missing_superseded_target",
            target_superseded_by: dbMatch?.superseded_by ?? null,
            import_superseded_by: occ.rawSupersededBy,
            missing_target_id: missingTargetId,
          });
        }
        if (hasAmbiguous || distinctStates.size > 1) {
          for (const occ of keyOccs) {
            if (reportedIndices.has(occ.sourceIndex)) {
              continue;
            }
            conflictingItems.push({
              source_index: occ.sourceIndex,
              ...(occ.sourceId ? { source_id: occ.sourceId } : {}),
              ...(dbMatch ? { target_id: dbMatch.id } : {}),
              scene: canonicalSceneByKey.get(occ.sceneKey) ?? occ.rawScene,
              reason: "in_file_conflicting_states",
              target_superseded_by: dbMatch?.superseded_by ?? null,
              import_superseded_by: occ.rawSupersededBy,
            });
          }
        }
        continue;
      }

      if (hasAmbiguous || distinctStates.size > 1) {
        const dbMatch = dbByKey.get(q3Key);
        for (const occ of keyOccs) {
          conflictingItems.push({
            source_index: occ.sourceIndex,
            ...(occ.sourceId ? { source_id: occ.sourceId } : {}),
            ...(dbMatch ? { target_id: dbMatch.id } : {}),
            scene: canonicalSceneByKey.get(occ.sceneKey) ?? occ.rawScene,
            reason: "in_file_conflicting_states",
            target_superseded_by: dbMatch?.superseded_by ?? null,
            import_superseded_by: occ.rawSupersededBy,
          });
        }
        continue;
      }

      // 4b. Check DB-vs-import conflict for keys already present in target DB
      const dbMatch = dbByKey.get(q3Key);
      if (dbMatch) {
        const repOcc = keyOccs[0]!;
        const res = resolvedByOccIndex.get(repOcc.sourceIndex)!;
        const impTargetKey =
          res.kind === "in_file" || res.kind === "external"
            ? res.targetKey
            : null;
        const dbTargetKey = computeDbTargetKey(dbMatch);

        if (dbTargetKey !== impTargetKey) {
          let reason: MergeConflictReason;
          if (dbTargetKey === null && impTargetKey !== null) {
            reason = "target_active_import_superseded";
          } else if (dbTargetKey !== null && impTargetKey === null) {
            reason = "target_superseded_import_active";
          } else {
            reason = "different_replacement";
          }
          conflictingItems.push({
            source_index: repOcc.sourceIndex,
            ...(repOcc.sourceId ? { source_id: repOcc.sourceId } : {}),
            target_id: dbMatch.id,
            scene: dbMatch.scene,
            reason,
            target_superseded_by: dbMatch.superseded_by,
            import_superseded_by: repOcc.rawSupersededBy,
          });
        }
      }
    }

    if (conflictingItems.length > 0) {
      // Skip ENTIRE connected component; count every source row in this component ONCE in `conflicted`.
      conflicted += compOccurrences.length;
      const skippedIndices = compOccurrences
        .map((o) => o.sourceIndex)
        .sort((a, b) => a - b);
      const skippedSourceIds: string[] = [];
      const seenSrcIds = new Set<string>();
      for (const o of compOccurrences) {
        if (o.sourceId && !seenSrcIds.has(o.sourceId)) {
          seenSrcIds.add(o.sourceId);
          skippedSourceIds.push(o.sourceId);
        }
      }
      conflictingItems.sort((a, b) => a.source_index - b.source_index);
      conflictGroups.push({
        group_id: `grp_${conflictGroups.length + 1}`,
        group_size: compOccurrences.length,
        skipped_source_indices: skippedIndices,
        skipped_source_ids: skippedSourceIds,
        conflicting_items: conflictingItems,
      });
      continue;
    }

    // Component is CLEAN: classify each Q3 key as skipped (already in DB) or new (to insert).
    for (const q3Key of comp.keys) {
      const keyOccs = occurrencesByKey.get(q3Key)!;
      const rep = keyOccs[0]!;
      // Identical in-file duplicates beyond the first occurrence are counted once in `skipped`.
      skipped += keyOccs.length - 1;

      const dbMatch = dbByKey.get(q3Key);
      if (dbMatch) {
        skipped += 1;
        finalIdByKey.set(q3Key, dbMatch.id);
      } else {
        const newId = createMemoryId();
        finalIdByKey.set(q3Key, newId);
        const resolvedScene =
          canonicalSceneByKey.get(rep.sceneKey) ?? rep.rawScene;
        cleanNewEntries.push({
          q3Key,
          originalIndex: rep.sourceIndex,
          resolvedTarget: resolvedByOccIndex.get(rep.sourceIndex)!,
          record: {
            id: newId,
            content: rep.content,
            type: rep.type,
            scene: resolvedScene,
            priority: rep.priority,
            device: rep.device,
            client: rep.client,
            content_normalized: normalizeForSearch(rep.content),
            content_hash: rep.contentHash,
            superseded_by: null,
            created_at: rep.createdAt,
            updated_at: rep.updatedAt,
          },
        });
      }
    }
  }

  // Pass 5: Resolve final `superseded_by` IDs, iteratively break cycles (preserving OB-03),
  // and topologically order targets before dependents (depth 0 -> depth K).
  const batchIds = new Set(cleanNewEntries.map((e) => e.record.id));
  const mappedNext = new Map<string, string | null>();
  for (const entry of cleanNewEntries) {
    let targetId: string | null = null;
    if (entry.resolvedTarget.kind === "in_file") {
      targetId = finalIdByKey.get(entry.resolvedTarget.targetKey) ?? null;
    } else if (entry.resolvedTarget.kind === "external") {
      targetId = entry.resolvedTarget.externalId;
    }
    if (targetId === entry.record.id) {
      targetId = null;
    }
    mappedNext.set(entry.record.id, targetId);
  }

  const visitState = new Map<string, 1 | 2>();
  const depthMemo = new Map<string, number>();

  for (const entry of cleanNewEntries) {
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

  const referencedByBatch = new Set<string>();
  for (const targetId of mappedNext.values()) {
    if (targetId !== null && batchIds.has(targetId)) {
      referencedByBatch.add(targetId);
    }
  }

  const orderedNewRecords: CreateMemoryRecord[] = cleanNewEntries
    .map((entry) => ({
      entry,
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
      return a.entry.originalIndex - b.entry.originalIndex;
    })
    .map(({ entry }) => ({
      ...entry.record,
      superseded_by: mappedNext.get(entry.record.id) ?? null,
    }));

  // Pass 6: Atomic whole-set publish (0 rows committed if target version drifted or staging incomplete)
  const publishResult = await ctx.adapter.publishMergeRecordsAtomic({
    mergeId: createMergeId(),
    expectedVersion: snapshot.memoriesVersion,
    records: orderedNewRecords,
    nowEpochSeconds: Math.floor(nowDate.getTime() / 1000),
  });

  return {
    total: input.memories.length,
    imported: publishResult.imported,
    skipped,
    conflicted,
    blocked,
    blocked_items: blockedItems,
    conflict_groups: conflictGroups,
  };
}
