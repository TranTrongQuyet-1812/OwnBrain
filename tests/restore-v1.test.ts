import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { runCli } from "../src/cli/index.js";
import {
  abortRestoreTool,
  applyRestoreChunkTool,
  clearMemoryTool,
  completeRestoreTool,
  computeSnapshotFingerprint,
  createDeviceToken,
  exportMemoryTool,
  forgetMemoryTool,
  getPersonaTool,
  getRestoreStatusTool,
  importMemoryTool,
  listMemoriesTool,
  memoryStatusTool,
  prepareRestorePlan,
  recallTool,
  rememberTool,
  RestoreConflictError,
  RestoreFileInvalidError,
  RestoreInProgressError,
  RestoreTargetNotEmptyError,
  runRestoreFlow,
  snapshotFingerprintTool,
  startRestoreTool,
  updateMemoryTool,
  verifyRestoreTool,
  type AuthContext,
  type RestoreTargetTransport,
  type SourceFingerprintTransport,
} from "../src/core/index.js";
import { createHttpApp } from "../src/server/http-app.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "ownbrain-restore-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

const ADMIN_AUTH: AuthContext = {
  tokenId: "tok_admin_test",
  name: "admin-test",
  allowedScenes: ["*"],
  permissions: "admin",
  isLocalStdio: true,
};

const RW_AUTH: AuthContext = {
  tokenId: "tok_rw_test",
  name: "rw-test",
  allowedScenes: ["Work", "General"],
  permissions: "read_write",
  isLocalStdio: false,
};

const READ_AUTH: AuthContext = {
  tokenId: "tok_read_test",
  name: "read-test",
  allowedScenes: ["Work"],
  permissions: "read",
  isLocalStdio: false,
};

function createAdapterTransport(
  adapter: SQLiteAdapter,
  now = () => new Date("2026-12-14T10:00:00.000Z"),
): RestoreTargetTransport {
  const ctx = { adapter, auth: ADMIN_AUTH, now };
  return {
    getStatus: () => getRestoreStatusTool(ctx),
    startOrResume: (input) => startRestoreTool(ctx, input),
    applyChunk: (input) => applyRestoreChunkTool(ctx, input),
    verify: (sessionId) => verifyRestoreTool(ctx, { session_id: sessionId }),
    complete: (input) => completeRestoreTool(ctx, input),
    abort: (sessionId) => abortRestoreTool(ctx, { confirm: true, session_id: sessionId }),
  };
}

function createAdapterSourceTransport(
  adapter: SQLiteAdapter,
  now = () => new Date("2026-12-14T10:00:00.000Z"),
): SourceFingerprintTransport {
  const ctx = { adapter, auth: ADMIN_AUTH, now };
  return {
    getFingerprint: (scene) => snapshotFingerprintTool(ctx, scene ? { scene } : {}),
  };
}

function makeCliCapture() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (chunk: string) => {
        stdout += chunk;
      },
      stderr: (chunk: string) => {
        stderr += chunk;
      },
    },
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

function buildValidExport(memories: Array<Record<string, unknown>>) {
  return {
    version: 1,
    exported_at: "2026-12-14T08:00:00.000Z",
    memories,
  };
}

describe("P4-04 Q11 Restore v1 — pre-check, lock, chains, resume, concurrency, source check & CLI", () => {
  it("rejects invalid JSON, secrets, duplicate source IDs, duplicate Q3 keys, missing supersede targets, and cycles BEFORE locking target B", async () => {
    const dir = createTempDir();
    const targetDb = join(dir, "target.db");
    const target = new SQLiteAdapter(targetDb);
    await target.init();
    try {
      // 1. Secret Guard hit (never echoes the secret)
      const fakeSecret = "sk-proj-TestRestoreSecret1234567890ABCDEF";
      const secretPayload = buildValidExport([
        {
          id: "m1",
          content: `Use key ${fakeSecret} here`,
          type: "fact",
          scene: "Work",
          priority: 80,
          created_at: "2026-12-14T01:00:00.000Z",
          updated_at: "2026-12-14T01:00:00.000Z",
        },
      ]);
      await expect(prepareRestorePlan(secretPayload)).rejects.toThrow(
        RestoreFileInvalidError,
      );
      try {
        await prepareRestorePlan(secretPayload);
      } catch (err) {
        expect(err).toBeInstanceOf(RestoreFileInvalidError);
        const joined = (err as RestoreFileInvalidError).details.join("\n");
        expect(joined).toContain("Secret Guard");
        expect(joined).not.toContain(fakeSecret);
      }

      // 2. Duplicate non-empty `id` reports BOTH indices (Codex condition #3)
      const dupIdPayload = buildValidExport([
        {
          id: "dup_id_1",
          content: "First distinct memory",
          type: "fact",
          scene: "Work",
          priority: 80,
          created_at: "2026-12-14T01:00:00.000Z",
          updated_at: "2026-12-14T01:00:00.000Z",
        },
        {
          id: "dup_id_1",
          content: "Second distinct memory",
          type: "fact",
          scene: "Work",
          priority: 80,
          created_at: "2026-12-14T02:00:00.000Z",
          updated_at: "2026-12-14T02:00:00.000Z",
        },
      ]);
      try {
        await prepareRestorePlan(dupIdPayload);
        expect.unreachable("Expected RestoreFileInvalidError for duplicate id");
      } catch (err) {
        expect(err).toBeInstanceOf(RestoreFileInvalidError);
        const joined = (err as RestoreFileInvalidError).details.join("\n");
        expect(joined).toContain("dup_id_1");
        expect(joined).toContain("0");
        expect(joined).toContain("1");
      }

      // 2b. Omitted `id` (`undefined`) is allowed for multiple distinct records
      const omittedIdPayload = buildValidExport([
        {
          content: "No ID entry alpha",
          type: "fact",
          scene: "Work",
          priority: 80,
          created_at: "2026-12-14T01:00:00.000Z",
          updated_at: "2026-12-14T01:00:00.000Z",
        },
        {
          content: "No ID entry beta",
          type: "fact",
          scene: "Work",
          priority: 80,
          created_at: "2026-12-14T02:00:00.000Z",
          updated_at: "2026-12-14T02:00:00.000Z",
        },
      ]);
      const omittedPlan = await prepareRestorePlan(omittedIdPayload);
      expect(omittedPlan.totalItems).toBe(2);

      // 3. Duplicate Q3 key (case/whitespace equivalent in same canonical scene)
      const dupQ3Payload = buildValidExport([
        {
          id: "q1",
          content: "Use PostgreSQL",
          type: "decision",
          scene: "Work",
          priority: 90,
          created_at: "2026-12-14T01:00:00.000Z",
          updated_at: "2026-12-14T01:00:00.000Z",
        },
        {
          id: "q2",
          content: "  use   postgresql ",
          type: "decision",
          scene: "work",
          priority: 90,
          created_at: "2026-12-14T02:00:00.000Z",
          updated_at: "2026-12-14T02:00:00.000Z",
        },
      ]);
      await expect(prepareRestorePlan(dupQ3Payload)).rejects.toThrow(
        RestoreFileInvalidError,
      );

      // 4. Missing superseded_by target ID
      const orphanPayload = buildValidExport([
        {
          id: "m_orphan",
          content: "Points to missing target",
          type: "decision",
          scene: "Work",
          priority: 80,
          superseded_by: "nonexistent_target_id",
          created_at: "2026-12-14T01:00:00.000Z",
          updated_at: "2026-12-14T01:00:00.000Z",
        },
      ]);
      await expect(prepareRestorePlan(orphanPayload)).rejects.toThrow(
        RestoreFileInvalidError,
      );

      // 5. Cycle A -> B -> C -> A
      const cyclePayload = buildValidExport([
        {
          id: "cA",
          content: "Node A in cycle",
          type: "decision",
          scene: "Work",
          priority: 80,
          superseded_by: "cB",
          created_at: "2026-12-14T01:00:00.000Z",
          updated_at: "2026-12-14T01:00:00.000Z",
        },
        {
          id: "cB",
          content: "Node B in cycle",
          type: "decision",
          scene: "Work",
          priority: 80,
          superseded_by: "cC",
          created_at: "2026-12-14T02:00:00.000Z",
          updated_at: "2026-12-14T02:00:00.000Z",
        },
        {
          id: "cC",
          content: "Node C in cycle",
          type: "decision",
          scene: "Work",
          priority: 80,
          superseded_by: "cA",
          created_at: "2026-12-14T03:00:00.000Z",
          updated_at: "2026-12-14T03:00:00.000Z",
        },
      ]);
      await expect(prepareRestorePlan(cyclePayload)).rejects.toThrow(
        RestoreFileInvalidError,
      );

      // Verify CLI pre-check failure leaves target B completely unlocked & empty
      const badFile = join(dir, "bad-cycle.json");
      writeFileSync(badFile, JSON.stringify(cyclePayload), "utf8");
      const cap = makeCliCapture();
      const exitCode = await runCli(["restore", badFile, "--db", targetDb], {
        io: cap.io,
      });
      expect(exitCode).toBe(1);
      expect(cap.stderr).toContain("pre-check");
      const status = await getRestoreStatusTool({
        adapter: target,
        auth: ADMIN_AUTH,
      });
      expect(status.active).toBe(false);
      expect(status.current_memory_count).toBe(0);
    } finally {
      await target.close();
    }
  });

  it("refuses Restore on non-empty target store without modifying existing data (Q11.7)", async () => {
    const dir = createTempDir();
    const targetDb = join(dir, "nonempty.db");
    const target = new SQLiteAdapter(targetDb);
    await target.init();
    try {
      const existing = await rememberTool(
        { adapter: target, auth: ADMIN_AUTH },
        {
          content: "Existing important memory in target B",
          type: "fact",
          scene: "Work",
          priority: 95,
        },
      );
      const plan = await prepareRestorePlan(
        buildValidExport([
          {
            id: "ext_1",
            content: "Incoming restore item",
            type: "fact",
            scene: "Work",
            priority: 80,
            created_at: "2026-12-14T01:00:00.000Z",
            updated_at: "2026-12-14T01:00:00.000Z",
          },
        ]),
      );

      await expect(
        runRestoreFlow({
          plan,
          target: createAdapterTransport(target),
        }),
      ).rejects.toThrow(RestoreTargetNotEmptyError);

      // Target stays unlocked and original memory untouched
      const status = await getRestoreStatusTool({ adapter: target, auth: ADMIN_AUTH });
      expect(status.active).toBe(false);
      const listed = await listMemoriesTool({ adapter: target, auth: ADMIN_AUTH }, {});
      expect(listed.total).toBe(1);
      expect(listed.items[0]!.id).toBe(existing.memory.id);
      expect(listed.items[0]!.content).toBe("Existing important memory in target B");
    } finally {
      await target.close();
    }
  });

  it("preserves A -> B -> C supersede chains in 1 batch, 3 batches (batchSize=1), and byte-capped cuts, with exact interrupt + resume parity", async () => {
    const dir = createTempDir();
    const sourceDb = join(dir, "source.db");
    const source = new SQLiteAdapter(sourceDb);
    await source.init();
    const t0 = new Date("2026-12-10T10:00:00.000Z");
    const t1 = new Date("2026-12-11T10:00:00.000Z");
    const t2 = new Date("2026-12-12T10:00:00.000Z");
    const t3 = new Date("2026-12-13T10:00:00.000Z");

    try {
      // Seed rich synthetic source data: A -> B -> C chain + persona + Vietnamese diacritics + metadata + tokens
      await createDeviceToken(
        source,
        { name: "source-only-token", allowed_scenes: ["*"], permissions: "admin" },
        { now: t0 },
      );
      const memA = await rememberTool(
        { adapter: source, auth: ADMIN_AUTH, now: () => t0 },
        {
          content: "Quyết định V1: dùng MySQL cho dự án Đường Chân Trời " + "x".repeat(1800),
          type: "decision",
          scene: "Dự Án",
          priority: 85,
          device: "macbook",
          client: "claude-code",
        },
      );
      const memB = await rememberTool(
        { adapter: source, auth: ADMIN_AUTH, now: () => t1 },
        {
          content: "Quyết định V2: chuyển sang PostgreSQL cho dự án Đường Chân Trời " + "y".repeat(1800),
          type: "decision",
          scene: "Dự Án",
          priority: 90,
          device: "linux-pc",
          client: "antigravity",
          supersedes: memA.memory.id,
        },
      );
      await rememberTool(
        { adapter: source, auth: ADMIN_AUTH, now: () => t2 },
        {
          content: "Quyết định V3: dùng SQLite FTS5 tích hợp cho dự án Đường Chân Trời " + "z".repeat(1800),
          type: "decision",
          scene: "Dự Án",
          priority: 95,
          device: "home-pc",
          client: "cursor",
          supersedes: memB.memory.id,
        },
      );
      await rememberTool(
        { adapter: source, auth: ADMIN_AUTH, now: () => t3 },
        {
          content: "Chủ dự án thích trả lời tiếng Việt ngắn gọn",
          type: "persona",
          scene: "General",
          priority: 92,
          device: "home-pc",
          client: "antigravity",
        },
      );

      const exported = await exportMemoryTool(
        { adapter: source, auth: ADMIN_AUTH, now: () => t3 },
        { format: "json" },
      );
      const exportedJson = JSON.parse(exported.content);
      const sourceFp = await snapshotFingerprintTool({
        adapter: source,
        auth: ADMIN_AUTH,
      });

      const verifyRestoredTarget = async (target: SQLiteAdapter) => {
        const fp = await snapshotFingerprintTool({
          adapter: target,
          auth: ADMIN_AUTH,
        });
        expect(fp.snapshot_hash).toBe(sourceFp.snapshot_hash);
        expect(fp.total).toBe(4);
        expect(fp.active).toBe(2);
        expect(fp.superseded).toBe(2);

        // Verify exact A -> B -> C link chain & FTS5 search works on Vietnamese diacritics
        const all = await listMemoriesTool(
          { adapter: target, auth: ADMIN_AUTH },
          { include_superseded: true, limit: 20 },
        );
        const byPrefix = new Map(
          all.items.map((m) => [m.content.slice(0, 14), m]),
        );
        const a = byPrefix.get("Quyết định V1:")!;
        const b = byPrefix.get("Quyết định V2:")!;
        const c = byPrefix.get("Quyết định V3:")!;
        expect(a.superseded_by).toBe(b.id);
        expect(b.superseded_by).toBe(c.id);
        expect(c.superseded_by).toBeNull();
        expect(a.device).toBe("macbook");
        expect(b.client).toBe("antigravity");
        expect(c.priority).toBe(95);

        const recalled = await recallTool(
          { adapter: target, auth: ADMIN_AUTH },
          { query: "Duong Chan Troi SQLite" },
        );
        expect(recalled.items.some((i) => i.id === c.id)).toBe(true);
        // Superseded items are NOT returned in active recall
        expect(recalled.items.some((i) => i.id === a.id)).toBe(false);

        const persona = await getPersonaTool({ adapter: target, auth: ADMIN_AUTH }, {});
        expect(persona.items.length).toBe(1);
        expect(persona.items[0]!.content).toContain("tiếng Việt ngắn gọn");

        // Source tokens were NEVER copied to target B!
        const targetTokens = await target.listTokens();
        expect(targetTokens.every((t) => t.name !== "source-only-token")).toBe(true);
      };

      // Case 1: Single batch (all 4 items including A -> B -> C inside 1 batch)
      const target1 = new SQLiteAdapter(join(dir, "t1.db"));
      await target1.init();
      try {
        await createDeviceToken(
          target1,
          { name: "target-own-token", allowed_scenes: ["*"], permissions: "admin" },
          { now: t3 },
        );
        const plan1 = await prepareRestorePlan(exportedJson, { batchSize: 100 });
        expect(plan1.batches.length).toBe(1);
        const res1 = await runRestoreFlow({
          plan: plan1,
          target: createAdapterTransport(target1),
          source: createAdapterSourceTransport(source),
        });
        expect(res1.status).toBe("completed_source_verified");
        await verifyRestoredTarget(target1);
        // Target's own token survived intact
        expect((await target1.listTokens()).some((t) => t.name === "target-own-token")).toBe(true);
      } finally {
        await target1.close();
      }

      // Case 2: 3+ separate batches (batchSize = 1) + mid-way interruption + resume with DIFFERENT CLI batchSize!
      const target2Path = join(dir, "t2.db");
      let target2 = new SQLiteAdapter(target2Path);
      await target2.init();
      try {
        const plan2 = await prepareRestorePlan(exportedJson, { batchSize: 1 });
        expect(plan2.batches.length).toBe(4);
        let appliedBeforeCrash = 0;
        await expect(
          runRestoreFlow({
            plan: plan2,
            target: createAdapterTransport(target2),
            source: createAdapterSourceTransport(source),
            onBatchApplied: (idx) => {
              appliedBeforeCrash++;
              if (idx === 1) {
                throw new Error("SIMULATED_NETWORK_DROP");
              }
            },
          }),
        ).rejects.toThrow("SIMULATED_NETWORK_DROP");
        expect(appliedBeforeCrash).toBe(2);
      } finally {
        await target2.close();
      }

      // Reopen target DB (simulates full process restart!) — B MUST STILL BE LOCKED!
      target2 = new SQLiteAdapter(target2Path);
      await target2.init();
      try {
        await expect(
          recallTool({ adapter: target2, auth: RW_AUTH }, { query: "SQLite" }),
        ).rejects.toThrow(RestoreInProgressError);
        await expect(
          rememberTool(
            { adapter: target2, auth: RW_AUTH },
            { content: "Should be blocked", type: "fact", scene: "Work", priority: 80 },
          ),
        ).rejects.toThrow(RestoreInProgressError);

        // Resuming with a DIFFERENT file MUST fail with RESTORE_IN_PROGRESS_DIFFERENT_FILE
        const otherPlan = await prepareRestorePlan(
          buildValidExport([
            {
              id: "other1",
              content: "Completely different export file",
              type: "fact",
              scene: "Work",
              priority: 70,
              created_at: "2026-12-14T00:00:00.000Z",
              updated_at: "2026-12-14T00:00:00.000Z",
            },
          ]),
        );
        try {
          await runRestoreFlow({
            plan: otherPlan,
            target: createAdapterTransport(target2),
          });
          expect.unreachable("Expected conflict on different file");
        } catch (err) {
          expect(err).toBeInstanceOf(RestoreConflictError);
          expect((err as RestoreConflictError).code).toBe(
            "RESTORE_IN_PROGRESS_DIFFERENT_FILE",
          );
        }

        // Resume with SAME file even though caller passes batchSize=50 -> adopts session's fixed batch_size=1!
        const resumePlan = await prepareRestorePlan(exportedJson, { batchSize: 50 });
        const res2 = await runRestoreFlow({
          plan: resumePlan,
          target: createAdapterTransport(target2),
          source: createAdapterSourceTransport(source),
        });
        expect(res2.status).toBe("completed_source_verified");
        expect(res2.resumed).toBe(true);
        expect(res2.skippedBatches).toBe(2);
        expect(res2.appliedBatches).toBe(2);
        await verifyRestoredTarget(target2);
      } finally {
        await target2.close();
      }

      // Case 3: Byte-capped batch cut (maxBatchBytes = 4096 cuts the ~1.9 KB records into multiple batches)
      const target3 = new SQLiteAdapter(join(dir, "t3.db"));
      await target3.init();
      try {
        const plan3 = await prepareRestorePlan(exportedJson, {
          batchSize: 100,
          maxBatchBytes: 4096,
        });
        expect(plan3.batches.length).toBeGreaterThanOrEqual(2);
        const res3 = await runRestoreFlow({
          plan: plan3,
          target: createAdapterTransport(target3),
          source: createAdapterSourceTransport(source),
        });
        expect(res3.status).toBe("completed_source_verified");
        await verifyRestoredTarget(target3);
      } finally {
        await target3.close();
      }
    } finally {
      await source.close();
    }
  });

  it("enforces batch bounds, idempotent retries, concurrent duplicate chunks, late chunks after abort/complete, stale abort, and storage-level lock across ALL AI operations", async () => {
    const dir = createTempDir();
    const target = new SQLiteAdapter(join(dir, "concurrency.db"));
    await target.init();
    try {
      const adminToken = await createDeviceToken(
        target,
        { name: "admin-keep", allowed_scenes: ["*"], permissions: "admin" },
        { now: new Date("2026-12-14T00:00:00.000Z") },
      );

      const exportPayload = buildValidExport([
        {
          id: "n1",
          content: "Batch item one",
          type: "fact",
          scene: "Work",
          priority: 80,
          created_at: "2026-12-14T01:00:00.000Z",
          updated_at: "2026-12-14T01:00:00.000Z",
        },
        {
          id: "n2",
          content: "Batch item two",
          type: "fact",
          scene: "Work",
          priority: 80,
          created_at: "2026-12-14T02:00:00.000Z",
          updated_at: "2026-12-14T02:00:00.000Z",
        },
      ]);
      const plan = await prepareRestorePlan(exportPayload, { batchSize: 1 });
      expect(plan.batches.length).toBe(2);

      const ctx = {
        adapter: target,
        auth: ADMIN_AUTH,
        now: () => new Date("2026-12-14T05:00:00.000Z"),
      };

      const started = await startRestoreTool(ctx, {
        file_fingerprint: plan.fileFingerprint,
        batch_size: plan.batchSize,
        max_batch_bytes: plan.maxBatchBytes,
        total_items: plan.totalItems,
        total_batches: plan.batches.length,
        expected_active_count: plan.expectedActiveCount,
        expected_links_count: plan.expectedLinksCount,
        expected_manifest_hash: plan.expectedManifestHash,
        require_source_check: false,
      });
      const sessionId = started.session.id;

      // ALL normal AI reads, writes, deletes MUST fail with RestoreInProgressError
      await expect(recallTool({ adapter: target, auth: READ_AUTH }, { query: "Batch" })).rejects.toThrow(RestoreInProgressError);
      await expect(listMemoriesTool({ adapter: target, auth: READ_AUTH }, {})).rejects.toThrow(RestoreInProgressError);
      await expect(getPersonaTool({ adapter: target, auth: READ_AUTH }, {})).rejects.toThrow(RestoreInProgressError);
      await expect(exportMemoryTool({ adapter: target, auth: READ_AUTH }, { format: "json" })).rejects.toThrow(RestoreInProgressError);
      await expect(memoryStatusTool({ adapter: target, auth: READ_AUTH }, {})).rejects.toThrow(RestoreInProgressError);
      await expect(
        rememberTool({ adapter: target, auth: RW_AUTH }, { content: "blocked", type: "fact", scene: "Work", priority: 80 }),
      ).rejects.toThrow(RestoreInProgressError);
      await expect(
        updateMemoryTool({ adapter: target, auth: RW_AUTH }, { id: "mem_1", content: "blocked" }),
      ).rejects.toThrow(RestoreInProgressError);
      await expect(
        forgetMemoryTool({ adapter: target, auth: RW_AUTH }, { keyword: "Batch" }),
      ).rejects.toThrow(RestoreInProgressError);
      await expect(
        importMemoryTool({ adapter: target, auth: ADMIN_AUTH }, { memories: [{ content: "blocked", type: "fact", scene: "Work", priority: 80 }] }),
      ).rejects.toThrow(RestoreInProgressError);
      await expect(
        clearMemoryTool({ adapter: target, auth: ADMIN_AUTH }, { confirm: true }),
      ).rejects.toThrow(RestoreInProgressError);

      // Admin memory_status still succeeds and reports restore_in_progress = true
      const adminStatus = await memoryStatusTool(ctx, {});
      expect(adminStatus.restore_in_progress).toBe(true);
      expect(adminStatus.restore_session?.id).toBe(sessionId);

      // Out-of-order batch 1 before batch 0 -> RESTORE_BATCH_OUT_OF_ORDER
      await expect(
        applyRestoreChunkTool(ctx, {
          session_id: sessionId,
          file_fingerprint: plan.fileFingerprint,
          batch_index: 1,
          records: plan.batches[1]!.records,
        }),
      ).rejects.toMatchObject({ code: "RESTORE_BATCH_OUT_OF_ORDER" });

      // Concurrent duplicate submission of batch 0 -> 1 applied, 1 already_applied
      const [c1, c2] = await Promise.all([
        applyRestoreChunkTool(ctx, {
          session_id: sessionId,
          file_fingerprint: plan.fileFingerprint,
          batch_index: 0,
          records: plan.batches[0]!.records,
        }),
        applyRestoreChunkTool(ctx, {
          session_id: sessionId,
          file_fingerprint: plan.fileFingerprint,
          batch_index: 0,
          records: plan.batches[0]!.records,
        }),
      ]);
      expect([c1.status, c2.status].sort()).toEqual(["already_applied", "applied"]);

      // Apply batch 1 -> reaches next_batch_index = 2 = total_batches
      const b1 = await applyRestoreChunkTool(ctx, {
        session_id: sessionId,
        file_fingerprint: plan.fileFingerprint,
        batch_index: 1,
        records: plan.batches[1]!.records,
      });
      expect(b1.status).toBe("applied");
      expect(b1.next_batch_index).toBe(2);

      // Codex condition #1: batch_index = total_batches (2) MUST BE REJECTED!
      await expect(
        applyRestoreChunkTool(ctx, {
          session_id: sessionId,
          file_fingerprint: plan.fileFingerprint,
          batch_index: 2,
          records: plan.batches[1]!.records,
        }),
      ).rejects.toMatchObject({ code: "RESTORE_BATCH_OUT_OF_ORDER" });

      // Retrying already-applied batch 1 even after all batches applied -> idempotent already_applied
      const retryB1 = await applyRestoreChunkTool(ctx, {
        session_id: sessionId,
        file_fingerprint: plan.fileFingerprint,
        batch_index: 1,
        records: plan.batches[1]!.records,
      });
      expect(retryB1.status).toBe("already_applied");
      expect(retryB1.next_batch_index).toBe(2);

      // Abort session 1 -> clears partial memories, preserves device_tokens, unlocks target
      await abortRestoreTool(ctx, { confirm: true, session_id: sessionId });
      expect((await target.listTokens()).some((t) => t.id === adminToken.record.id)).toBe(true);
      expect((await listMemoriesTool(ctx, {})).total).toBe(0);

      // Late chunk for aborted session 1 -> RESTORE_SESSION_NOT_ACTIVE, 0 rows inserted!
      await expect(
        applyRestoreChunkTool(ctx, {
          session_id: sessionId,
          file_fingerprint: plan.fileFingerprint,
          batch_index: 0,
          records: plan.batches[0]!.records,
        }),
      ).rejects.toMatchObject({ code: "RESTORE_SESSION_NOT_ACTIVE" });
      expect((await listMemoriesTool(ctx, {})).total).toBe(0);

      // Start session 2, apply batch 0, then fire STALE abort(session1) -> MUST NOT touch session 2!
      const started2 = await startRestoreTool(ctx, {
        file_fingerprint: plan.fileFingerprint,
        batch_size: plan.batchSize,
        max_batch_bytes: plan.maxBatchBytes,
        total_items: plan.totalItems,
        total_batches: plan.batches.length,
        expected_active_count: plan.expectedActiveCount,
        expected_links_count: plan.expectedLinksCount,
        expected_manifest_hash: plan.expectedManifestHash,
        require_source_check: false,
      });
      expect(started2.session.id).not.toBe(sessionId);
      await applyRestoreChunkTool(ctx, {
        session_id: started2.session.id,
        file_fingerprint: plan.fileFingerprint,
        batch_index: 0,
        records: plan.batches[0]!.records,
      });

      await expect(
        abortRestoreTool(ctx, { confirm: true, session_id: sessionId }),
      ).rejects.toMatchObject({ code: "RESTORE_SESSION_NOT_ACTIVE" });
      const status2 = await getRestoreStatusTool(ctx);
      expect(status2.active).toBe(true);
      expect(status2.session?.id).toBe(started2.session.id);
      expect(status2.current_memory_count).toBe(1);

      // Finish session 2 and verify late chunk after complete fails with 0 extra rows
      await applyRestoreChunkTool(ctx, {
        session_id: started2.session.id,
        file_fingerprint: plan.fileFingerprint,
        batch_index: 1,
        records: plan.batches[1]!.records,
      });
      const verified = await verifyRestoreTool(ctx, { session_id: started2.session.id });
      expect(verified.ok).toBe(true);
      await completeRestoreTool(ctx, { session_id: started2.session.id, standalone: true });

      await expect(
        applyRestoreChunkTool(ctx, {
          session_id: started2.session.id,
          file_fingerprint: plan.fileFingerprint,
          batch_index: 0,
          records: plan.batches[0]!.records,
        }),
      ).rejects.toMatchObject({ code: "RESTORE_SESSION_NOT_ACTIVE" });
      expect((await listMemoriesTool(ctx, {})).total).toBe(2);
    } finally {
      await target.close();
    }
  });

  it("detects content-only source drift after export, persists require_source_check across restarts without storing source secrets, and supports finalize --standalone or abort --confirm", async () => {
    const dir = createTempDir();
    const sourceDb = join(dir, "source.db");
    const targetDb = join(dir, "target.db");
    const exportFile = join(dir, "export.json");

    const source = new SQLiteAdapter(sourceDb);
    await source.init();
    try {
      const m1 = await rememberTool(
        { adapter: source, auth: ADMIN_AUTH },
        {
          content: "Primary DB is PostgreSQL",
          type: "decision",
          scene: "OwnBrain",
          priority: 95,
        },
      );

      // Step 1: Export from source A via CLI `ownbrain export`
      const expCap = makeCliCapture();
      const expCode = await runCli(
        ["export", "--db", sourceDb, "--out", exportFile],
        { io: expCap.io },
      );
      expect(expCode).toBe(0);
      expect(expCap.stdout).toContain("Export complete");
      expect(expCap.stdout).toContain("snapshot_hash:");
      if (process.platform !== "win32") {
        expect(statSync(exportFile).mode & 0o777).toBe(0o600);
      }

      // Step 2: Content-only edit on source A keeping total count (1), ID, AND even Q3 normalized hash unchanged!
      await updateMemoryTool(
        { adapter: source, auth: ADMIN_AUTH },
        { id: m1.memory.id, content: "Primary DB is  POSTGRESQL" },
      );

      // Step 3: Run `ownbrain restore <file> --db target --source-db source` -> MUST KEEP TARGET LOCKED (exit 2)!
      const resCap = makeCliCapture();
      const resCode = await runCli(
        ["restore", exportFile, "--db", targetDb, "--source-db", sourceDb],
        { io: resCap.io },
      );
      expect(resCode).toBe(2);
      expect(resCap.stderr).toContain("LOCKED");
      expect(resCap.stderr).toContain("source A changed");

      // Step 4: Status shows active locked session with require_source_check: yes (and zero secret leakage)
      const stCap = makeCliCapture();
      const stCode = await runCli(["restore", "status", "--db", targetDb], {
        io: stCap.io,
      });
      expect(stCode).toBe(0);
      expect(stCap.stdout).toContain("require_source_check: yes");
      expect(stCap.stdout).toContain("LOCKED");

      // Step 5: Re-running `restore` or `finalize` WITHOUT `--source-*` or `--standalone` STILL keeps target LOCKED (Codex condition #4)!
      const resumeNoSrcCap = makeCliCapture();
      const resumeNoSrcCode = await runCli(
        ["restore", exportFile, "--db", targetDb],
        { io: resumeNoSrcCap.io },
      );
      expect(resumeNoSrcCode).toBe(2);
      expect(resumeNoSrcCap.stderr).toContain("LOCKED");

      const finNoSrcCap = makeCliCapture();
      const finNoSrcCode = await runCli(
        ["restore", "finalize", "--db", targetDb],
        { io: finNoSrcCap.io },
      );
      expect(finNoSrcCode).toBe(2);
      expect(finNoSrcCap.stderr).toContain("LOCKED");

      // Step 6: Unreachable source also keeps target LOCKED (exit 2)
      const finUnreachCap = makeCliCapture();
      const finUnreachCode = await runCli(
        [
          "restore",
          "finalize",
          "--db",
          targetDb,
          "--source-db",
          join(dir, "missing-source.db"),
        ],
        { io: finUnreachCap.io },
      );
      expect(finUnreachCode).toBe(2);
      expect(finUnreachCap.stderr).toContain("could not be reached");

      // Step 7: Explicit `ownbrain restore finalize --standalone` unlocks B cleanly!
      const finStandCap = makeCliCapture();
      const finStandCode = await runCli(
        ["restore", "finalize", "--standalone", "--db", targetDb],
        { io: finStandCap.io },
      );
      expect(finStandCode).toBe(0);
      expect(finStandCap.stdout).toContain("standalone");

      // Verify target B is now unlocked and contains the snapshot from the file, while source A still has its edited value untouched!
      const targetCheck = new SQLiteAdapter(targetDb);
      await targetCheck.init();
      try {
        const bList = await listMemoriesTool({ adapter: targetCheck, auth: ADMIN_AUTH }, {});
        expect(bList.total).toBe(1);
        expect(bList.items[0]!.content).toBe("Primary DB is PostgreSQL");
      } finally {
        await targetCheck.close();
      }
      const aList = await listMemoriesTool({ adapter: source, auth: ADMIN_AUTH }, {});
      expect(aList.items[0]!.content).toBe("Primary DB is  POSTGRESQL");

      // Also verify CLI `ownbrain restore abort --confirm` clears partial rows while preserving target tokens
      const abortTargetDb = join(dir, "abort-target.db");
      const abortTarget = new SQLiteAdapter(abortTargetDb);
      await abortTarget.init();
      try {
        await createDeviceToken(
          abortTarget,
          { name: "keep-after-abort", allowed_scenes: ["*"], permissions: "admin" },
          { now: new Date("2026-12-14T00:00:00.000Z") },
        );
      } finally {
        await abortTarget.close();
      }
      // Lock abortTarget via drifted source check
      expect(
        await runCli(
          ["restore", exportFile, "--db", abortTargetDb, "--source-db", sourceDb],
          { io: makeCliCapture().io },
        ),
      ).toBe(2);
      // Without --confirm -> refused (exit 1)
      expect(
        await runCli(["restore", "abort", "--db", abortTargetDb], {
          io: makeCliCapture().io,
        }),
      ).toBe(1);
      // With --confirm -> aborted (exit 0), 0 memories, token preserved, unlocked
      const abortCap = makeCliCapture();
      expect(
        await runCli(["restore", "abort", "--confirm", "--db", abortTargetDb], {
          io: abortCap.io,
        }),
      ).toBe(0);
      expect(abortCap.stdout).toContain("Aborted restore session");
      const afterAbort = new SQLiteAdapter(abortTargetDb);
      await afterAbort.init();
      try {
        expect((await listMemoriesTool({ adapter: afterAbort, auth: ADMIN_AUTH }, {})).total).toBe(0);
        expect((await afterAbort.listTokens()).some((t) => t.name === "keep-after-abort")).toBe(true);
      } finally {
        await afterAbort.close();
      }
    } finally {
      await source.close();
    }
  });

  it("enforces HTTP 503 RESTORE_IN_PROGRESS, admin auth, CSRF on REST restore routes, and Web UI restore-in-progress notice", async () => {
    const dir = createTempDir();
    const adapter = new SQLiteAdapter(join(dir, "http-restore.db"));
    await adapter.init();
    const fixedNow = () => new Date("2026-12-14T12:00:00.000Z");

    try {
      const adminTok = await createDeviceToken(
        adapter,
        { name: "admin", allowed_scenes: ["*"], permissions: "admin" },
        { now: fixedNow() },
      );
      const rwTok = await createDeviceToken(
        adapter,
        {
          name: "rw",
          allowed_scenes: ["Work"],
          permissions: "read_write",
          expires_at: "2026-12-15T12:00:00.000Z",
        },
        { now: fixedNow() },
      );

      const app = createHttpApp({ adapter, now: fixedNow });

      // Non-admin cannot access restore endpoints or snapshot-fingerprint
      const nonAdminStart = await app.request("http://localhost/api/restore/status", {
        headers: { Authorization: `Bearer ${rwTok.token}` },
      });
      expect(nonAdminStart.status).toBe(403);

      const nonAdminFp = await app.request("http://localhost/api/snapshot-fingerprint", {
        headers: { Authorization: `Bearer ${rwTok.token}` },
      });
      expect(nonAdminFp.status).toBe(403);

      // Login via cookie session and verify CSRF is enforced on POST /api/restore/start
      const loginRes = await app.request("http://localhost/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: adminTok.token }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
      const csrfFail = await app.request("http://localhost/api/restore/start", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(csrfFail.status).toBe(403);

      // Start restore via REST using Bearer admin token
      const plan = await prepareRestorePlan(
        buildValidExport([
          {
            id: "r1",
            content: "HTTP restore item",
            type: "fact",
            scene: "Work",
            priority: 80,
            created_at: "2026-12-14T01:00:00.000Z",
            updated_at: "2026-12-14T01:00:00.000Z",
          },
        ]),
      );
      const startRes = await app.request("http://localhost/api/restore/start", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          file_fingerprint: plan.fileFingerprint,
          batch_size: plan.batchSize,
          max_batch_bytes: plan.maxBatchBytes,
          total_items: plan.totalItems,
          total_batches: plan.batches.length,
          expected_active_count: plan.expectedActiveCount,
          expected_links_count: plan.expectedLinksCount,
          expected_manifest_hash: plan.expectedManifestHash,
          require_source_check: false,
        }),
      });
      expect(startRes.status).toBe(200);

      // Normal REST and MCP requests now return 503 RESTORE_IN_PROGRESS / tool error
      const blockedList = await app.request("http://localhost/api/memories", {
        headers: { Authorization: `Bearer ${rwTok.token}` },
      });
      expect(blockedList.status).toBe(503);
      expect(((await blockedList.json()) as { code: string }).code).toBe(
        "RESTORE_IN_PROGRESS",
      );

      // Admin /api/status returns restore_in_progress: true for Web UI notice
      const adminStatusRes = await app.request("http://localhost/api/status", {
        headers: { Authorization: `Bearer ${adminTok.token}` },
      });
      expect(adminStatusRes.status).toBe(200);
      const adminStatusBody = (await adminStatusRes.json()) as {
        restore_in_progress?: boolean;
      };
      expect(adminStatusBody.restore_in_progress).toBe(true);

      // MCP recall returns safe RESTORE_IN_PROGRESS error (not INTERNAL_ERROR)
      const mcpRes = await app.request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rwTok.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "recall", arguments: { query: "HTTP" } },
        }),
      });
      expect(mcpRes.status).toBe(200);
      const mcpJson = (await mcpRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(mcpJson.result.isError).toBe(true);
      expect(mcpJson.result.content[0]!.text).toContain("RESTORE_IN_PROGRESS");

      // Dashboard HTML ships the restore banner placeholder (no innerHTML)
      const htmlRes = await app.request("http://localhost/");
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain('id="restore-banner"');
    } finally {
      await adapter.close();
    }
  });

  it("warns on --scene export containing cross-scene superseded_by links and supports 20,001-item SQLite -> SQLite restore via CLI", async () => {
    const dir = createTempDir();
    const sceneSrcDb = join(dir, "scene-src.db");
    const sceneSrc = new SQLiteAdapter(sceneSrcDb);
    await sceneSrc.init();
    try {
      const oldMem = await rememberTool(
        { adapter: sceneSrc, auth: ADMIN_AUTH },
        { content: "Old fact in SceneA", type: "fact", scene: "SceneA", priority: 80 },
      );
      const newMem = await rememberTool(
        { adapter: sceneSrc, auth: ADMIN_AUTH },
        { content: "New fact in SceneB", type: "fact", scene: "SceneB", priority: 85 },
      );
      await updateMemoryTool(
        { adapter: sceneSrc, auth: ADMIN_AUTH },
        { id: oldMem.memory.id, superseded_by: newMem.memory.id },
      );

      const sceneExportFile = join(dir, "scene-a.json");
      const cap = makeCliCapture();
      const code = await runCli(
        ["export", "--db", sceneSrcDb, "--scene", "SceneA", "--out", sceneExportFile],
        { io: cap.io },
      );
      expect(code).toBe(0);
      expect(cap.stderr).toContain("superseded_by");
      const parsed = JSON.parse(readFileSync(sceneExportFile, "utf8"));
      expect(parsed.memories.length).toBe(1);
    } finally {
      await sceneSrc.close();
    }

    // 20,001-item SQLite -> SQLite restore (Q11.2 / OB-08)
    const TOTAL = 20_001;
    const bulkFile = join(dir, "bulk-20001.json");
    const items = [];
    for (let i = 0; i < TOTAL; i++) {
      items.push({
        id: `m_${i}`,
        content: `Synthetic memory record #${i} for OwnBrain 20001 restore check`,
        type: i % 4 === 0 ? "decision" : i % 4 === 1 ? "project" : i % 4 === 2 ? "persona" : "fact",
        scene: i % 3 === 0 ? "OwnBrain" : i % 3 === 1 ? "General" : "Work",
        priority: 80,
        device: "bench-pc",
        client: "cli",
        // Add cross-batch superseded_by chain links every 1000 items (crossing batch boundaries!)
        superseded_by: i > 0 && i % 1000 === 0 ? `m_${i - 1}` : null,
        created_at: "2026-12-14T00:00:00.000Z",
        updated_at: "2026-12-14T00:00:00.000Z",
      });
    }
    writeFileSync(bulkFile, JSON.stringify(buildValidExport(items)), "utf8");

    const bulkTargetDb = join(dir, "bulk-target.db");
    const cap = makeCliCapture();
    const startMs = Date.now();
    const code = await runCli(
      ["restore", bulkFile, "--db", bulkTargetDb],
      { io: cap.io },
    );
    const elapsedMs = Date.now() - startMs;
    expect(code).toBe(0);
    expect(cap.stdout).toContain("20001");

    const checkAdapter = new SQLiteAdapter(bulkTargetDb);
    await checkAdapter.init();
    try {
      const fp = await snapshotFingerprintTool({ adapter: checkAdapter, auth: ADMIN_AUTH });
      expect(fp.total).toBe(TOTAL);
      expect(fp.superseded).toBe(20);
      expect(fp.active).toBe(TOTAL - 20);
    } finally {
      await checkAdapter.close();
    }
    expect(elapsedMs).toBeGreaterThanOrEqual(0);
  }, 180_000);
});
