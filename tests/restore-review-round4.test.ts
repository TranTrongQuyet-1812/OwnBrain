import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { runCli } from "../src/cli/index.js";
import {
  abortRestoreTool,
  applyRestoreChunkTool,
  createDeviceToken,
  getRestoreStatusTool,
  listMemoriesTool,
  prepareRestorePlan,
  rememberTool,
  RestoreFileInvalidError,
  snapshotFingerprintTool,
  startRestoreTool,
  type AuthContext,
} from "../src/core/index.js";
import { createHttpApp } from "../src/server/http-app.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "ownbrain-r4-"): string {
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
  tokenId: "r4_admin",
  name: "r4-admin",
  allowedScenes: ["*"],
  permissions: "admin",
  isLocalStdio: true,
};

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

describe("P4-04 Review Round 4 — Restore v1 regression tests (5 blockers + byte cap)", () => {
  it("Blocker 1: refuses to overwrite source DB (including relative/env path) or any existing --out file, and preserves prior file on empty-scene export failure", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "source.db");
    const adapter = new SQLiteAdapter(dbPath);
    await adapter.init();
    try {
      await rememberTool(
        { adapter, auth: ADMIN_AUTH },
        { content: "Precious memory in DB", type: "fact", scene: "Demo", priority: 90 },
      );
    } finally {
      await adapter.close();
    }

    const originalDbBytes = readFileSync(dbPath);

    // 1a. Direct same path: --db and --out point to the exact same SQLite DB
    const cap1 = makeCliCapture();
    const code1 = await runCli(["export", "--db", dbPath, "--out", dbPath], {
      io: cap1.io,
    });
    expect(code1).toBe(1);
    expect(readFileSync(dbPath).equals(originalDbBytes)).toBe(true);

    // 1b. Via OWNBRAIN_DB_PATH env var + relative --out path pointing to the same DB
    const relDbPath = relative(process.cwd(), dbPath);
    const cap1b = makeCliCapture();
    const code1b = await runCli(["export", "--out", relDbPath], {
      io: cap1b.io,
      env: { ...process.env, OWNBRAIN_DB_PATH: dbPath },
    });
    expect(code1b).toBe(1);
    expect(readFileSync(dbPath).equals(originalDbBytes)).toBe(true);

    // Verify DB still intact with all records
    const checkDb = new SQLiteAdapter(dbPath);
    await checkDb.init();
    try {
      const list = await listMemoriesTool({ adapter: checkDb, auth: ADMIN_AUTH }, {});
      expect(list.total).toBe(1);
      expect(list.items[0]!.content).toBe("Precious memory in DB");
    } finally {
      await checkDb.close();
    }

    // 1c. Export cleanly to a brand-new JSON file, then refuse overwriting it with empty scene OR valid export
    const goodExportPath = join(dir, "good.json");
    expect(
      await runCli(["export", "--db", dbPath, "--out", goodExportPath], {
        io: makeCliCapture().io,
      }),
    ).toBe(0);
    const goodBytes = readFileSync(goodExportPath);

    // Attempt overwriting with empty --scene -> MUST fail and preserve good.json byte-for-byte
    const capEmpty = makeCliCapture();
    const codeEmpty = await runCli(
      ["export", "--db", dbPath, "--scene", "NoSuchScene", "--out", goodExportPath],
      { io: capEmpty.io },
    );
    expect(codeEmpty).toBe(1);
    expect(readFileSync(goodExportPath).equals(goodBytes)).toBe(true);

    // Attempt overwriting existing good.json even with valid export -> refused by default
    const capOverwrite = makeCliCapture();
    const codeOverwrite = await runCli(
      ["export", "--db", dbPath, "--out", goodExportPath],
      { io: capOverwrite.io },
    );
    expect(codeOverwrite).toBe(1);
    expect(readFileSync(goodExportPath).equals(goodBytes)).toBe(true);
  });

  it("Blocker 2: opens SQLite source strictly read-only in both export --db and restore --source-db (never mutating foreign or legacy DBs)", async () => {
    const dir = createTempDir();

    // 2a. Foreign SQLite DB containing ONLY `example` table
    const foreignDbPath = join(dir, "foreign.db");
    const foreignDb = new DatabaseSync(foreignDbPath);
    foreignDb.exec("CREATE TABLE example (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO example VALUES (1, 'hello');");
    foreignDb.close();

    // `ownbrain export --db foreign.db` fails and leaves foreign.db schema & rows untouched
    const expCap = makeCliCapture();
    const expCode = await runCli(
      ["export", "--db", foreignDbPath, "--out", join(dir, "foreign.json")],
      { io: expCap.io },
    );
    expect(expCode).toBe(1);

    // Prepare a valid export file + target DB to test `ownbrain restore --source-db foreign.db`
    const validExportPath = join(dir, "valid.json");
    writeFileSync(
      validExportPath,
      JSON.stringify({
        version: 1,
        exported_at: "2026-12-14T08:00:00.000Z",
        memories: [
          {
            id: "m1",
            content: "Valid memory",
            type: "fact",
            scene: "Demo",
            priority: 80,
            created_at: "2026-12-14T08:00:00.000Z",
            updated_at: "2026-12-14T08:00:00.000Z",
          },
        ],
      }),
      "utf8",
    );
    const targetDbPath = join(dir, "target.db");
    const resCode = await runCli(
      ["restore", validExportPath, "--db", targetDbPath, "--source-db", foreignDbPath],
      { io: makeCliCapture().io },
    );
    expect(resCode).toBe(2);

    // Inspect foreign.db strictly read-only: MUST still have ONLY `example` table (NO memories, NO restore_sessions)
    const verifyForeign = new DatabaseSync(foreignDbPath, { readOnly: true });
    try {
      const tables = (
        verifyForeign
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(tables).toEqual(["example"]);
      const row = verifyForeign.prepare("SELECT label FROM example WHERE id = 1").get() as {
        label: string;
      };
      expect(row.label).toBe("hello");
    } finally {
      verifyForeign.close();
    }

    // 2b. Legacy OwnBrain SQLite DB (missing `superseded_by` and `scene_key`) MUST NOT be auto-upgraded on export or source check
    const legacyDbPath = join(dir, "legacy.db");
    const legacyDb = new DatabaseSync(legacyDbPath);
    legacyDb.exec(`
      CREATE TABLE memories (
        row_id INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        content TEXT NOT NULL,
        type TEXT NOT NULL,
        scene TEXT NOT NULL,
        priority INTEGER NOT NULL,
        device TEXT,
        client TEXT,
        content_normalized TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(scene, content_hash)
      );
      INSERT INTO memories (id, content, type, scene, priority, content_normalized, content_hash, created_at, updated_at)
      VALUES ('leg_1', 'Legacy fact', 'fact', 'Demo', 80, 'legacy fact', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
    `);
    legacyDb.close();

    const legExpCap = makeCliCapture();
    const legExpCode = await runCli(
      ["export", "--db", legacyDbPath, "--out", join(dir, "legacy.json")],
      { io: legExpCap.io },
    );
    expect(legExpCode).toBe(1);

    const verifyLegacy = new DatabaseSync(legacyDbPath, { readOnly: true });
    try {
      const cols = (
        verifyLegacy.prepare("PRAGMA table_info(memories)").all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(cols).not.toContain("superseded_by");
      expect(cols).not.toContain("scene_key");
    } finally {
      verifyLegacy.close();
    }
  });

  it("Blocker 3: requires explicit session_id on abortRestoreTool and POST /api/restore/abort so replaying old abort never aborts session 2", async () => {
    const dir = createTempDir();
    const adapter = new SQLiteAdapter(join(dir, "abort-id.db"));
    await adapter.init();
    const now = () => new Date("2026-12-14T10:00:00.000Z");

    try {
      const adminTok = await createDeviceToken(
        adapter,
        { name: "admin", allowed_scenes: ["*"], permissions: "admin" },
        { now: now() },
      );
      const app = createHttpApp({ adapter, now });

      const plan = await prepareRestorePlan({
        version: 1,
        exported_at: "2026-12-14T08:00:00.000Z",
        memories: [
          {
            id: "a1",
            content: "Session protected memory",
            type: "fact",
            scene: "Work",
            priority: 80,
            created_at: "2026-12-14T08:00:00.000Z",
            updated_at: "2026-12-14T08:00:00.000Z",
          },
        ],
      });

      const ctx = { adapter, auth: ADMIN_AUTH, now };
      const s1 = await startRestoreTool(ctx, {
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

      // Abort session 1 properly with explicit session_id
      await abortRestoreTool(ctx, { confirm: true, session_id: s1.session.id });

      // Start session 2 and write 1 memory
      const s2 = await startRestoreTool(ctx, {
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
      await applyRestoreChunkTool(ctx, {
        session_id: s2.session.id,
        file_fingerprint: plan.fileFingerprint,
        batch_index: 0,
        records: plan.batches[0]!.records,
      });

      // Replay old abort WITHOUT session_id at Core -> MUST reject (Zod validation error)
      await expect(abortRestoreTool(ctx, { confirm: true })).rejects.toThrow();

      // Replay old abort WITHOUT session_id at REST -> MUST return 400 VALIDATION_ERROR
      const restNoId = await app.request("http://localhost/api/restore/abort", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ confirm: true }),
      });
      expect(restNoId.status).toBe(400);

      // Replay old abort WITH session 1's ID at REST -> MUST return 409 RESTORE_SESSION_NOT_ACTIVE
      const restOldId = await app.request("http://localhost/api/restore/abort", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ confirm: true, session_id: s1.session.id }),
      });
      expect(restOldId.status).toBe(409);

      // Session 2 MUST still be active, locked, and holding its 1 memory!
      const status = await getRestoreStatusTool(ctx);
      expect(status.active).toBe(true);
      expect(status.session?.id).toBe(s2.session.id);
      expect(status.current_memory_count).toBe(1);
    } finally {
      await adapter.close();
    }
  });

  it("Blocker 4: locks persisted source_scope_scene (including null=full store) so finalize --source-scene cannot narrow scope to bypass drift", async () => {
    const dir = createTempDir();
    const sourceDb = join(dir, "src-scope.db");
    const targetDb = join(dir, "dst-scope.db");
    const exportFile = join(dir, "full-export.json");

    const source = new SQLiteAdapter(sourceDb);
    await source.init();
    try {
      await rememberTool(
        { adapter: source, auth: ADMIN_AUTH },
        { content: "Original Demo fact", type: "fact", scene: "Demo", priority: 85 },
      );
      expect(
        await runCli(["export", "--db", sourceDb, "--out", exportFile], {
          io: makeCliCapture().io,
        }),
      ).toBe(0);

      // Mutate source A in a DIFFERENT scene ("Other") after full export
      await rememberTool(
        { adapter: source, auth: ADMIN_AUTH },
        { content: "New fact added to Other", type: "fact", scene: "Other", priority: 85 },
      );

      // Restore full-store with live source check -> returns 2 (locked, source_scope_scene = null)
      expect(
        await runCli(
          ["restore", exportFile, "--db", targetDb, "--source-db", sourceDb],
          { io: makeCliCapture().io },
        ),
      ).toBe(2);

      // Finalize full-store still returns 2 (source drifted)
      expect(
        await runCli(
          ["restore", "finalize", "--db", targetDb, "--source-db", sourceDb],
          { io: makeCliCapture().io },
        ),
      ).toBe(2);

      // Attempting to narrow scope via `--source-scene Demo` on finalize MUST FAIL and KEEP TARGET LOCKED!
      const narrowCap = makeCliCapture();
      const narrowCode = await runCli(
        [
          "restore",
          "finalize",
          "--db",
          targetDb,
          "--source-db",
          sourceDb,
          "--source-scene",
          "Demo",
        ],
        { io: narrowCap.io },
      );
      expect(narrowCode).not.toBe(0);

      // Attempting to narrow scope via `--source-scene Demo` on resume MUST ALSO FAIL and KEEP TARGET LOCKED!
      const resumeNarrowCode = await runCli(
        [
          "restore",
          exportFile,
          "--db",
          targetDb,
          "--source-db",
          sourceDb,
          "--source-scene",
          "Demo",
        ],
        { io: makeCliCapture().io },
      );
      expect(resumeNarrowCode).not.toBe(0);

      // Target MUST still be locked!
      const targetCheck = new SQLiteAdapter(targetDb);
      await targetCheck.init();
      try {
        const st = await getRestoreStatusTool({ adapter: targetCheck, auth: ADMIN_AUTH });
        expect(st.active).toBe(true);
        expect(st.session?.source_scope_scene).toBeNull();
      } finally {
        await targetCheck.close();
      }

      // Explicit `finalize --standalone` still works as designed
      expect(
        await runCli(["restore", "finalize", "--standalone", "--db", targetDb], {
          io: makeCliCapture().io,
        }),
      ).toBe(0);
    } finally {
      await source.close();
    }
  });

  it("Blocker 5: decouples file_fingerprint and resumed timestamps from wall-clock when exported_at/created_at/updated_at are omitted (both mid-batch and awaiting-source)", async () => {
    const dir = createTempDir();
    const noTsFile = join(dir, "no-timestamps.json");
    const rawNoTs = {
      version: 1,
      memories: [
        {
          id: "nt_1",
          content: "First item without timestamps",
          type: "fact",
          scene: "Work",
          priority: 80,
        },
        {
          id: "nt_2",
          content: "Second item without timestamps",
          type: "decision",
          scene: "Work",
          priority: 90,
          superseded_by: "nt_1",
        },
      ],
    };
    writeFileSync(noTsFile, JSON.stringify(rawNoTs), "utf8");

    // 5a. Same file prepared at two different wall-clock timestamps MUST produce the exact same fileFingerprint!
    const planT1 = await prepareRestorePlan(rawNoTs, {
      fallbackNowIso: "2026-12-14T10:00:00.000Z",
    });
    const planT2 = await prepareRestorePlan(rawNoTs, {
      fallbackNowIso: "2026-12-14T10:00:05.000Z",
    });
    expect(planT1.fileFingerprint).toBe(planT2.fileFingerprint);

    // 5b. Case A: All batches written at T0, source unreachable -> locked (exit 2); resume 5s later with --standalone -> succeeds (exit 0) with T0 timestamps!
    const targetA = join(dir, "nots-a.db");
    const missingSrc = join(dir, "gone.db");
    const t0 = new Date("2026-12-14T10:00:00.000Z");
    const t1 = new Date("2026-12-14T10:00:05.000Z");

    const codeFirst = await runCli(
      ["restore", noTsFile, "--db", targetA, "--source-db", missingSrc],
      { io: makeCliCapture().io, now: () => t0 },
    );
    expect(codeFirst).toBe(2);

    const capResumeA = makeCliCapture();
    const codeResumeA = await runCli(
      ["restore", noTsFile, "--db", targetA, "--standalone"],
      { io: capResumeA.io, now: () => t1 },
    );
    expect(codeResumeA).toBe(0);

    const checkA = new SQLiteAdapter(targetA);
    await checkA.init();
    try {
      const list = await listMemoriesTool(
        { adapter: checkA, auth: ADMIN_AUTH },
        { include_superseded: true },
      );
      expect(list.total).toBe(2);
      for (const item of list.items) {
        expect(item.created_at).toBe(t0.toISOString());
        expect(item.updated_at).toBe(t0.toISOString());
      }
      const fpA = await snapshotFingerprintTool({ adapter: checkA, auth: ADMIN_AUTH });
      expect(fpA.snapshot_hash).toBe(planT1.expectedManifestHash);
    } finally {
      await checkA.close();
    }

    // 5c. Case B: Partial write (only batch 0 of 2 written at T0), then resume 5s later at T1 -> succeeds and BOTH batches share T0 metadata & manifest hash!
    const targetB = join(dir, "nots-b.db");
    const adapterB = new SQLiteAdapter(targetB);
    await adapterB.init();
    try {
      const partialPlan = await prepareRestorePlan(rawNoTs, {
        batchSize: 1,
        fallbackNowIso: t0.toISOString(),
      });
      const ctxT0 = { adapter: adapterB, auth: ADMIN_AUTH, now: () => t0 };
      const started = await startRestoreTool(ctxT0, {
        file_fingerprint: partialPlan.fileFingerprint,
        batch_size: 1,
        max_batch_bytes: partialPlan.maxBatchBytes,
        total_items: 2,
        total_batches: 2,
        expected_active_count: partialPlan.expectedActiveCount,
        expected_links_count: partialPlan.expectedLinksCount,
        expected_manifest_hash: partialPlan.expectedManifestHash,
        require_source_check: false,
      });
      await applyRestoreChunkTool(ctxT0, {
        session_id: started.session.id,
        file_fingerprint: partialPlan.fileFingerprint,
        batch_index: 0,
        records: partialPlan.batches[0]!.records,
      });
    } finally {
      await adapterB.close();
    }

    // Resume via CLI 5 seconds later at T1
    const capResumeB = makeCliCapture();
    const codeResumeB = await runCli(["restore", noTsFile, "--db", targetB], {
      io: capResumeB.io,
      now: () => t1,
    });
    expect(codeResumeB).toBe(0);

    const checkB = new SQLiteAdapter(targetB);
    await checkB.init();
    try {
      const list = await listMemoriesTool(
        { adapter: checkB, auth: ADMIN_AUTH },
        { include_superseded: true },
      );
      expect(list.total).toBe(2);
      for (const item of list.items) {
        expect(item.created_at).toBe(t0.toISOString());
        expect(item.updated_at).toBe(t0.toISOString());
      }
      const fpB = await snapshotFingerprintTool({ adapter: checkB, auth: ADMIN_AUTH });
      expect(fpB.snapshot_hash).toBe(planT1.expectedManifestHash);
    } finally {
      await checkB.close();
    }
  });

  it("Should-Fix: rejects single record exceeding maxBatchBytes at pre-check (both ASCII and multi-byte Vietnamese) before locking target", async () => {
    // ASCII 5,500 chars with maxBatchBytes = 4096
    const asciiPayload = {
      version: 1,
      exported_at: "2026-12-14T08:00:00.000Z",
      memories: [
        {
          id: "big_ascii",
          content: "A".repeat(5_500),
          type: "fact",
          scene: "Work",
          priority: 80,
          created_at: "2026-12-14T08:00:00.000Z",
          updated_at: "2026-12-14T08:00:00.000Z",
        },
      ],
    };
    try {
      await prepareRestorePlan(asciiPayload, { maxBatchBytes: 4_096 });
      expect.unreachable("Expected RestoreFileInvalidError for oversized ASCII item");
    } catch (err) {
      expect(err).toBeInstanceOf(RestoreFileInvalidError);
      const msg = (err as RestoreFileInvalidError).details.join("\n");
      expect(msg).toContain("0");
      expect(msg).toContain("4096");
    }

    // Multi-byte Vietnamese: < 4096 UTF-16 chars (~3,230 chars) but > 4096 UTF-8 bytes (~4,560 bytes)!
    const vnText = "Đường chân trời tiếng Việt có dấu ".repeat(95);
    expect(vnText.length).toBeLessThan(4_096);
    expect(new TextEncoder().encode(vnText).byteLength).toBeGreaterThan(4_096);

    const vnPayload = {
      version: 1,
      exported_at: "2026-12-14T08:00:00.000Z",
      memories: [
        {
          id: "small_0",
          content: "Small item",
          type: "fact",
          scene: "Work",
          priority: 80,
          created_at: "2026-12-14T08:00:00.000Z",
          updated_at: "2026-12-14T08:00:00.000Z",
        },
        {
          id: "big_vn",
          content: vnText,
          type: "fact",
          scene: "Work",
          priority: 80,
          created_at: "2026-12-14T08:00:00.000Z",
          updated_at: "2026-12-14T08:00:00.000Z",
        },
      ],
    };
    try {
      await prepareRestorePlan(vnPayload, { maxBatchBytes: 4_096 });
      expect.unreachable("Expected RestoreFileInvalidError for oversized UTF-8 Vietnamese item");
    } catch (err) {
      expect(err).toBeInstanceOf(RestoreFileInvalidError);
      const msg = (err as RestoreFileInvalidError).details.join("\n");
      expect(msg).toContain("1");
      expect(msg).toContain("4096");
    }
  });
});
