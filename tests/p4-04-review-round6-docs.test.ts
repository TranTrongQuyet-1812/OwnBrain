import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { runCli } from "../src/cli/index.js";
import {
  applyRestoreChunkTool,
  createLocalStdioAuthContext,
  DEFAULT_RESTORE_BATCH_SIZE,
  DEFAULT_RESTORE_MAX_BATCH_BYTES,
  listMemoriesTool,
  MAX_RESTORE_BATCH_SIZE,
  MAX_RESTORE_MAX_BATCH_BYTES,
  MIN_RESTORE_MAX_BATCH_BYTES,
  prepareRestorePlan,
  rememberTool,
  snapshotFingerprintTool,
  startRestoreTool,
  updateMemoryTool,
} from "../src/core/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "ownbrain-r6-docs-"): string {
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

describe("P4-04 Review Round 6 — Q11.2 / Q11.8 / Q11.11 bilingual CLI guidance & BACKUP_AND_RESTORE runbook", () => {
  it("prints exact Restore batch/byte bounds, Restore-vs-Merge distinction, and standalone semantics in both EN and VI --help", async () => {
    // Sanity check constants match documented figures
    expect(DEFAULT_RESTORE_BATCH_SIZE).toBe(1_000);
    expect(MAX_RESTORE_BATCH_SIZE).toBe(2_000);
    expect(DEFAULT_RESTORE_MAX_BATCH_BYTES).toBe(1_500_000);
    expect(MIN_RESTORE_MAX_BATCH_BYTES).toBe(4_096);
    expect(MAX_RESTORE_MAX_BATCH_BYTES).toBe(3_500_000);

    const enCap = makeCliCapture();
    expect(await runCli(["restore", "--help", "--lang", "en"], { io: enCap.io })).toBe(0);
    expect(enCap.stdout).toContain("1,000");
    expect(enCap.stdout).toContain("1-2,000");
    expect(enCap.stdout).toContain("1,500,000");
    expect(enCap.stdout).toContain("4,096-3,500,000");
    expect(enCap.stdout).toContain("20,001");
    expect(enCap.stdout).toContain("20,000");
    expect(enCap.stdout).toContain("2 MiB");
    expect(enCap.stdout).toContain("4 MiB");
    expect(enCap.stdout).toMatch(/--standalone.*only confirms/i);
    expect(enCap.stdout).toMatch(/Merge/i);

    const viCap = makeCliCapture();
    expect(await runCli(["restore", "--help", "--lang", "vi"], { io: viCap.io })).toBe(0);
    expect(viCap.stdout).toContain("1.000");
    expect(viCap.stdout).toContain("1–2.000");
    expect(viCap.stdout).toContain("1.500.000");
    expect(viCap.stdout).toContain("4.096–3.500.000");
    expect(viCap.stdout).toContain("20.001");
    expect(viCap.stdout).toContain("20.000");
    expect(viCap.stdout).toContain("2 MiB");
    expect(viCap.stdout).toContain("4 MiB");
    expect(viCap.stdout).toContain("--standalone");
    expect(viCap.stdout).toContain("Merge");
  });

  it("verifies documented runbook commands end-to-end on synthetic SQLite DBs (export + backup copy, resume, source-drift pause-abort-reexport cutover, EN & VI warnings)", async () => {
    const dir = createTempDir();
    const sourceDb = join(dir, "source-a.db");
    const targetDb = join(dir, "target-b.db");
    const export1 = join(dir, "ownbrain-export-1.json");
    const export1Backup = join(dir, "ownbrain-export-1.backup.json");
    const exportFinal = join(dir, "ownbrain-export-final.json");
    const auth = createLocalStdioAuthContext();

    // Seed synthetic source A with a supersede chain
    const src = new SQLiteAdapter(sourceDb);
    await src.init();
    let m1Id: string;
    try {
      const m1 = await rememberTool(
        { adapter: src, auth },
        { content: "Initial storage plan", type: "decision", scene: "OwnBrain", priority: 80 },
      );
      m1Id = m1.memory.id;
      await rememberTool(
        { adapter: src, auth },
        {
          content: "Final storage plan with WAL",
          type: "decision",
          scene: "OwnBrain",
          priority: 95,
          supersedes: m1Id,
        },
      );
    } finally {
      await src.close();
    }

    // 1. Export to new file & keep backup copy
    expect(
      await runCli(["export", "--db", sourceDb, "--out", export1], {
        io: makeCliCapture().io,
      }),
    ).toBe(0);
    copyFileSync(export1, export1Backup);

    // 2. Simulate interrupted restore (batch 0 of 2 applied) -> `restore status` -> resume with same file -> exit 0
    const resumeTargetDb = join(dir, "target-resume.db");
    const rawExport1 = JSON.parse(readFileSync(export1, "utf8"));
    const plan = await prepareRestorePlan(rawExport1, { batchSize: 1 });
    const partialTarget = new SQLiteAdapter(resumeTargetDb);
    await partialTarget.init();
    try {
      const ctx = { adapter: partialTarget, auth };
      const started = await startRestoreTool(ctx, {
        file_fingerprint: plan.fileFingerprint,
        batch_size: 1,
        max_batch_bytes: plan.maxBatchBytes,
        total_items: plan.totalItems,
        total_batches: plan.batches.length,
        expected_active_count: plan.expectedActiveCount,
        expected_links_count: plan.expectedLinksCount,
        expected_manifest_hash: plan.expectedManifestHash,
        require_source_check: true,
        source_scope_scene: null,
        fallback_timestamp: plan.fallbackTimestamp,
      });
      await applyRestoreChunkTool(ctx, {
        session_id: started.session.id,
        file_fingerprint: plan.fileFingerprint,
        batch_index: 0,
        records: plan.batches[0]!.records,
      });
    } finally {
      await partialTarget.close();
    }

    const statusCap = makeCliCapture();
    expect(
      await runCli(["restore", "status", "--db", resumeTargetDb], { io: statusCap.io }),
    ).toBe(0);
    expect(statusCap.stdout).toContain("batch 1/2");

    const resumeCap = makeCliCapture();
    expect(
      await runCli(
        ["restore", export1, "--db", resumeTargetDb, "--source-db", sourceDb],
        { io: resumeCap.io },
      ),
    ).toBe(0);
    expect(resumeCap.stdout).toContain("verified unchanged");

    // 3. Mutate source A after export -> check BOTH EN and VI locked warnings include pause-writes-at-A + abort + new filename + standalone semantics
    const srcEdit = new SQLiteAdapter(sourceDb);
    await srcEdit.init();
    try {
      await updateMemoryTool(
        { adapter: srcEdit, auth },
        { id: m1Id, content: "Initial storage plan (updated on A after export)" },
      );
    } finally {
      await srcEdit.close();
    }

    const driftEnCap = makeCliCapture();
    expect(
      await runCli(
        ["restore", export1, "--db", targetDb, "--source-db", sourceDb, "--lang", "en"],
        { io: driftEnCap.io },
      ),
    ).toBe(2);
    expect(driftEnCap.stderr).toMatch(/pause writes to source A/i);
    expect(driftEnCap.stderr).toContain("ownbrain restore abort --confirm");
    expect(driftEnCap.stderr).toMatch(/NEW filename/i);
    expect(driftEnCap.stderr).toMatch(/finalize --standalone/i);

    const driftViCap = makeCliCapture();
    expect(
      await runCli(
        ["restore", "finalize", "--db", targetDb, "--source-db", sourceDb, "--lang", "vi"],
        { io: driftViCap.io },
      ),
    ).toBe(2);
    expect(driftViCap.stderr).toContain("tạm dừng ghi ở nguồn A");
    expect(driftViCap.stderr).toContain("ownbrain restore abort --confirm");
    expect(driftViCap.stderr).toContain("tên file MỚI");
    expect(driftViCap.stderr).toContain("finalize --standalone");

    // 4. Execute exact documented cutover recovery: (writes to A paused) -> abort B -> export A to NEW filename -> restore --source-db A -> exit 0!
    expect(
      await runCli(["restore", "abort", "--confirm", "--db", targetDb], {
        io: makeCliCapture().io,
      }),
    ).toBe(0);
    expect(
      await runCli(["export", "--db", sourceDb, "--out", exportFinal], {
        io: makeCliCapture().io,
      }),
    ).toBe(0);
    const finalCap = makeCliCapture();
    expect(
      await runCli(
        ["restore", exportFinal, "--db", targetDb, "--source-db", sourceDb],
        { io: finalCap.io },
      ),
    ).toBe(0);
    expect(finalCap.stdout).toContain("verified unchanged");

    // Verify B matches latest A exactly, while A was never modified or deleted
    const checkA = new SQLiteAdapter(sourceDb);
    const checkB = new SQLiteAdapter(targetDb);
    await checkA.init();
    await checkB.init();
    try {
      const fpA = await snapshotFingerprintTool({ adapter: checkA, auth });
      const fpB = await snapshotFingerprintTool({ adapter: checkB, auth });
      expect(fpB.snapshot_hash).toBe(fpA.snapshot_hash);
      const listB = await listMemoriesTool({ adapter: checkB, auth }, { include_superseded: true });
      expect(listB.total).toBe(2);
      expect(
        listB.items.some((m) => m.content === "Initial storage plan (updated on A after export)"),
      ).toBe(true);
    } finally {
      await checkA.close();
      await checkB.close();
    }
  });

  it("ships updated deploy/BACKUP_AND_RESTORE.md covering Restore vs Merge, exact limits, and pause-writes-at-A cutover", () => {
    const doc = readFileSync(
      join(process.cwd(), "deploy", "BACKUP_AND_RESTORE.md"),
      "utf8",
    );
    expect(doc).not.toContain("Alternative portable restore (JSON)");
    expect(doc).toContain("ownbrain export");
    expect(doc).toContain("ownbrain restore");
    expect(doc).toContain("ownbrain restore status");
    expect(doc).toContain("ownbrain restore abort --confirm");
    expect(doc).toContain("ownbrain restore finalize --standalone");
    expect(doc).toContain("1,000");
    expect(doc).toContain("1–2,000");
    expect(doc).toContain("1,500,000");
    expect(doc).toContain("4,096–3,500,000");
    expect(doc).toContain("20,001");
    expect(doc).toContain("20,000");
    expect(doc).toContain("2 MiB");
    expect(doc).toMatch(/Pause writes to source A/i);
    expect(doc).toMatch(/Tạm dừng ghi ở nguồn A/i);
    expect(doc).toContain("chỉ xác nhận kho B khớp file xuất");
    expect(doc).toContain("người dùng tự quyết định khi nào ngừng A");
  });
});
