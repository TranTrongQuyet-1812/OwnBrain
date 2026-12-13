import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { createBackup } from "../src/cli/backup.js";
import { runCli } from "../src/cli/index.js";
import {
  authenticateToken,
  createDeviceToken,
  createLocalStdioAuthContext,
  recallTool,
  rememberTool,
} from "../src/core/index.js";

describe("P2-03 WAL-safe SQLite backup, rotation, and restore", () => {
  it("creates consistent backups while WAL DB is actively open, rotates to keep N newest, preserves unrelated files, and restores cleanly", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-backup-test-"));
    const liveDbPath = join(tempDir, "live", "brain.db");
    const backupDir = join(tempDir, "backups");
    const restoreDbPath = join(tempDir, "restored", "brain.db");

    try {
      const liveAdapter = new SQLiteAdapter(liveDbPath);
      await liveAdapter.init();

      const adminAuth = createLocalStdioAuthContext();
      const now = new Date("2026-12-03T10:00:00.000Z");

      // Write memories and token while keeping live WAL connection open!
      const saved = await rememberTool(
        { adapter: liveAdapter, auth: adminAuth, now: () => now },
        {
          content: "Đường dẫn cấu hình sao lưu WAL an toàn",
          type: "decision",
          scene: "OwnBrain",
          priority: 95,
        },
      );
      const { token: rawToken } = await createDeviceToken(
        liveAdapter,
        {
          name: "backup-verify-token",
          allowed_scenes: ["OwnBrain"],
          permissions: "read",
          expires_at: "2026-12-10T10:00:00.000Z",
        },
        { now },
      );

      // Put an unrelated file inside backupDir to confirm rotation never deletes it
      await createBackup({
        dbPath: liveDbPath,
        outDir: backupDir,
        keep: 2,
        now: new Date("2026-12-03T10:01:00.000Z"),
      });
      writeFileSync(join(backupDir, "unrelated.txt"), "do-not-delete", "utf8");

      // Write a second memory while live WAL connection is still open, then take 2 more backups
      const saved2 = await rememberTool(
        { adapter: liveAdapter, auth: adminAuth, now: () => now },
        {
          content: "Bản ghi thứ hai viết ngay trong WAL chưa đóng kết nối",
          type: "fact",
          scene: "OwnBrain",
          priority: 90,
        },
      );

      await createBackup({
        dbPath: liveDbPath,
        outDir: backupDir,
        keep: 2,
        now: new Date("2026-12-03T10:02:00.000Z"),
      });

      const third = await createBackup({
        dbPath: liveDbPath,
        outDir: backupDir,
        keep: 2,
        now: new Date("2026-12-03T10:03:00.000Z"),
      });

      await liveAdapter.close();

      // Rotation must keep only 2 newest ownbrain-backup-*.db files and keep unrelated.txt
      const files = readdirSync(backupDir).sort();
      const backupFiles = files.filter((f) => f.startsWith("ownbrain-backup-"));
      expect(backupFiles).toHaveLength(2);
      expect(files).toContain("unrelated.txt");
      expect(third.prunedCount).toBe(1);
      expect(existsSync(third.backupPath)).toBe(true);

      if (process.platform !== "win32") {
        expect(statSync(backupDir).mode & 0o777).toBe(0o700);
        expect(statSync(third.backupPath).mode & 0o777).toBe(0o600);
      }

      // Restore from the latest backup into a brand-new location and verify ALL data + FTS5 + token!
      const restoredDir = join(tempDir, "restored");
      const restoreAdapter = new SQLiteAdapter(restoreDbPath);
      await restoreAdapter.init();
      await restoreAdapter.close();
      copyFileSync(third.backupPath, restoreDbPath);
      expect(existsSync(restoredDir)).toBe(true);

      const verifiedAdapter = new SQLiteAdapter(restoreDbPath);
      await verifiedAdapter.init();
      try {
        const hits1 = await recallTool(
          { adapter: verifiedAdapter, auth: adminAuth },
          { query: "duong dan sao luu wal" },
        );
        expect(hits1.items.map((i) => i.id)).toContain(saved.id);

        const hits2 = await recallTool(
          { adapter: verifiedAdapter, auth: adminAuth },
          { query: "ban ghi thu hai wal" },
        );
        expect(hits2.items.map((i) => i.id)).toContain(saved2.id);

        const auth = await authenticateToken(verifiedAdapter, rawToken, { now });
        expect(auth.permissions).toBe("read");
        expect(auth.allowedScenes).toEqual(["OwnBrain"]);
      } finally {
        await verifiedAdapter.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("exposes localized `ownbrain backup` CLI command with plaintext warning and ships backup script & restore guide", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-backup-cli-"));
    const dbPath = join(tempDir, "brain.db");
    const outDir = join(tempDir, "out");

    try {
      const adapter = new SQLiteAdapter(dbPath);
      await adapter.init();
      await adapter.close();

      let stdout = "";
      let stderr = "";
      const code = await runCli(
        ["backup", "--db", dbPath, "--out", outDir, "--keep", "5"],
        {
          io: {
            stdout: (c) => {
              stdout += c;
            },
            stderr: (c) => {
              stderr += c;
            },
          },
          env: { OWNBRAIN_LANG: "vi" },
        },
      );
      expect(code).toBe(0);
      expect(stdout).toContain("ownbrain-backup-");
      // Must warn that backup contains raw/plaintext memories
      expect(stderr).toMatch(/dạng thô|cất kỹ|plaintext/i);

      // Invalid --keep must fail cleanly
      let badStderr = "";
      const badCode = await runCli(
        ["backup", "--db", dbPath, "--out", outDir, "--keep", "0"],
        {
          io: {
            stdout: () => {},
            stderr: (c) => {
              badStderr += c;
            },
          },
          env: { OWNBRAIN_LANG: "en" },
        },
      );
      expect(badCode).toBe(1);
      expect(badStderr).toContain("--keep");

      // Shell helper, .gitattributes LF rule, and restore documentation must exist
      const scriptPath = join(process.cwd(), "scripts", "backup.sh");
      const docPath = join(process.cwd(), "deploy", "BACKUP_AND_RESTORE.md");
      const gitattributesPath = join(process.cwd(), ".gitattributes");
      expect(existsSync(scriptPath)).toBe(true);
      expect(existsSync(docPath)).toBe(true);
      expect(existsSync(gitattributesPath)).toBe(true);
      expect(readFileSync(gitattributesPath, "utf8")).toContain("*.sh text eol=lf");
      expect(readFileSync(scriptPath, "utf8")).not.toContain("\r\n");

      const doc = readFileSync(docPath, "utf8");
      expect(doc).toMatch(/dạng thô|plaintext/i);
      expect(doc).toMatch(/khôi phục|restore/i);
      expect(doc).toMatch(/-wal|-shm/i);
      // Must document off-site copy via docker compose cp (and mkdir -p /data/backups),
      // uid 1000 ownership fix with required caps (cap_drop: ALL), targeting only the backup file,
      // and re-revoking tokens via `compose run --rm` BEFORE `compose up -d`.
      expect(doc).toMatch(/docker compose cp/i);
      expect(doc).toMatch(/mkdir -p \/data\/backups/i);
      expect(doc).toMatch(/uid\s*1000|1000:1000/i);
      expect(doc).toContain("--cap-add CHOWN");
      expect(doc).toContain("--cap-add DAC_OVERRIDE");
      expect(doc).toContain("--cap-add FOWNER");
      expect(doc).not.toMatch(/chown\s+1000:1000[^\n]*\/data\/brain\.db/);
      const dockerRestoreSection = doc.slice(
        doc.indexOf("### Docker Compose restore"),
      );
      const runRevokeIdx = dockerRestoreSection.search(
        /docker compose run --rm[^\n]*token revoke/i,
      );
      const upIdx = dockerRestoreSection.indexOf("docker compose up -d ownbrain");
      expect(runRevokeIdx).toBeGreaterThan(-1);
      expect(upIdx).toBeGreaterThan(runRevokeIdx);

      // Existing 0755 output directory MUST keep its 0755 mode (never chmod'd to 0700),
      // while the backup file itself is atomically created as 0600
      const existingPublicDir = join(tempDir, "existing-0755");
      mkdirSync(existingPublicDir, { mode: 0o755 });
      if (process.platform !== "win32") {
        chmodSync(existingPublicDir, 0o755);
      }
      const resInExisting = await createBackup({
        dbPath,
        outDir: existingPublicDir,
        keep: 2,
      });
      expect(existsSync(resInExisting.backupPath)).toBe(true);
      if (process.platform !== "win32") {
        expect(statSync(existingPublicDir).mode & 0o777).toBe(0o755);
        expect(statSync(resInExisting.backupPath).mode & 0o777).toBe(0o600);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("OB-06: keeps the newest backup on same-second collisions (keep=1, keep=2, next-second rollover, unrelated files)", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-backup-ob06-"));
    const dbPath = join(tempDir, "brain.db");
    const outKeep1 = join(tempDir, "keep1");
    const outKeep2 = join(tempDir, "keep2");

    try {
      const adapter = new SQLiteAdapter(dbPath);
      await adapter.init();
      try {
        const auth = createLocalStdioAuthContext();
        const sameSecond = new Date("2026-12-13T12:00:00.000Z");
        const nextSecond = new Date("2026-12-13T12:00:01.000Z");

        // 1. Exact OB-06 repro: two backups at identical `now` with keep=1
        await rememberTool(
          { adapter, auth, now: () => sameSecond },
          { content: "OB-06 record one", type: "fact", scene: "Backup" },
        );
        const first = await createBackup({
          dbPath,
          outDir: outKeep1,
          keep: 1,
          now: sameSecond,
        });
        writeFileSync(join(outKeep1, "unrelated.txt"), "keep-me", "utf8");

        const secondMem = await rememberTool(
          { adapter, auth, now: () => sameSecond },
          { content: "OB-06 record two newest", type: "fact", scene: "Backup" },
        );
        const second = await createBackup({
          dbPath,
          outDir: outKeep1,
          keep: 1,
          now: sameSecond,
        });

        expect(second.prunedCount).toBe(1);
        expect(existsSync(second.backupPath)).toBe(true);
        expect(existsSync(first.backupPath)).toBe(false);
        expect(existsSync(join(outKeep1, "unrelated.txt"))).toBe(true);

        // Verify restored DB from returned `second.backupPath` contains the newest record!
        const restored = new SQLiteAdapter(second.backupPath);
        await restored.init();
        try {
          expect(await restored.getMemoryById(secondMem.id)).not.toBeNull();
        } finally {
          await restored.close();
        }

        // Third backup in the exact same second with keep=1 must advance suffix (-02),
        // not reuse the pruned base slot, and preserve the third record.
        const thirdMem = await rememberTool(
          { adapter, auth, now: () => sameSecond },
          { content: "OB-06 record three even newer", type: "fact", scene: "Backup" },
        );
        const third = await createBackup({
          dbPath,
          outDir: outKeep1,
          keep: 1,
          now: sameSecond,
        });
        expect(third.prunedCount).toBe(1);
        expect(existsSync(third.backupPath)).toBe(true);
        expect(existsSync(second.backupPath)).toBe(false);
        const restored3 = new SQLiteAdapter(third.backupPath);
        await restored3.init();
        try {
          expect(await restored3.getMemoryById(thirdMem.id)).not.toBeNull();
        } finally {
          await restored3.close();
        }

        // 2. Multi-backup burst in same second + next-second rollover with keep=2
        mkdirSync(outKeep2, { recursive: true });
        writeFileSync(join(outKeep2, "manual-copy.db"), "unrelated", "utf8");

        const b0 = await createBackup({
          dbPath,
          outDir: outKeep2,
          keep: 2,
          now: sameSecond,
        });
        const b1 = await createBackup({
          dbPath,
          outDir: outKeep2,
          keep: 2,
          now: sameSecond,
        });
        const b2 = await createBackup({
          dbPath,
          outDir: outKeep2,
          keep: 2,
          now: sameSecond,
        });
        expect(b2.prunedCount).toBe(1);
        expect(existsSync(b0.backupPath)).toBe(false);
        expect(existsSync(b1.backupPath)).toBe(true);
        expect(existsSync(b2.backupPath)).toBe(true);

        // Next second rolls over cleanly: keeps b2 (sameSecond -02) and b3 (nextSecond), prunes b1 (-01)
        const b3 = await createBackup({
          dbPath,
          outDir: outKeep2,
          keep: 2,
          now: nextSecond,
        });
        expect(b3.prunedCount).toBe(1);
        expect(existsSync(b1.backupPath)).toBe(false);
        expect(existsSync(b2.backupPath)).toBe(true);
        expect(existsSync(b3.backupPath)).toBe(true);
        expect(existsSync(join(outKeep2, "manual-copy.db"))).toBe(true);

        // 3. Review 9c047a7: rotation and chooseBackupPath MUST ignore manual files
        //    whose suffix does not match the generator's exact 2-digit 01..99 range
        //    (e.g. single-digit -1, -00, -100, -2025, both in older seconds and same second).
        const outManual = join(tempDir, "manual-guard");
        mkdirSync(outManual, { recursive: true });
        const manualFiles = [
          "ownbrain-backup-20251231-000000-2025.db",
          "ownbrain-backup-20251231-000000-1.db",
          "ownbrain-backup-20251231-000000-00.db",
          "ownbrain-backup-20251231-000000-100.db",
          "ownbrain-backup-20260102-000000-2025.db",
          "ownbrain-backup-20260102-000000-1.db",
          "ownbrain-backup-20260102-000000-00.db",
          "ownbrain-backup-20260102-000000-100.db",
        ];
        for (const name of manualFiles) {
          writeFileSync(join(outManual, name), `manual:${name}`, "utf8");
        }

        const reviewNow = new Date("2026-01-02T00:00:00.000Z");
        const m1 = await createBackup({
          dbPath,
          outDir: outManual,
          keep: 1,
          now: reviewNow,
        });
        expect(m1.prunedCount).toBe(0);
        expect(m1.backupPath.endsWith("ownbrain-backup-20260102-000000.db")).toBe(true);
        for (const name of manualFiles) {
          expect(existsSync(join(outManual, name))).toBe(true);
          expect(readFileSync(join(outManual, name), "utf8")).toBe(`manual:${name}`);
        }

        const m2 = await createBackup({
          dbPath,
          outDir: outManual,
          keep: 1,
          now: reviewNow,
        });
        expect(m2.prunedCount).toBe(1);
        expect(m2.backupPath.endsWith("ownbrain-backup-20260102-000000-01.db")).toBe(true);
        expect(existsSync(m1.backupPath)).toBe(false);
        expect(existsSync(m2.backupPath)).toBe(true);
        for (const name of manualFiles) {
          expect(existsSync(join(outManual, name))).toBe(true);
          expect(readFileSync(join(outManual, name), "utf8")).toBe(`manual:${name}`);
        }

        // 4. Review 789bd01 (OB-06): clock rollback must NEVER delete the newly created backup
        //    under either keep=1 or keep=2.
        const outClock1 = join(tempDir, "clock-rollback-keep1");
        const clockMem1 = await rememberTool(
          { adapter, auth, now: () => new Date("2026-01-02T00:00:00.000Z") },
          { content: "OB-06 clock record 1", type: "fact", scene: "Clock" },
        );
        const clk1 = await createBackup({
          dbPath,
          outDir: outClock1,
          keep: 1,
          now: new Date("2026-01-02T00:00:00.000Z"),
        });

        const clockMem2 = await rememberTool(
          { adapter, auth, now: () => new Date("2026-01-01T23:59:59.000Z") },
          { content: "OB-06 clock record 2 after rollback", type: "fact", scene: "Clock" },
        );
        const clk2 = await createBackup({
          dbPath,
          outDir: outClock1,
          keep: 1,
          now: new Date("2026-01-01T23:59:59.000Z"),
        });
        expect(clk2.prunedCount).toBe(1);
        expect(existsSync(clk2.backupPath)).toBe(true);
        expect(existsSync(clk1.backupPath)).toBe(false);

        const restoredClock1 = new SQLiteAdapter(clk2.backupPath);
        await restoredClock1.init();
        try {
          expect(await restoredClock1.getMemoryById(clockMem1.id)).not.toBeNull();
          expect(await restoredClock1.getMemoryById(clockMem2.id)).not.toBeNull();
        } finally {
          await restoredClock1.close();
        }

        // keep=2 with clock rollback: keeps newly created backup + 1 newest prior backup, prunes oldest prior
        const outClock2 = join(tempDir, "clock-rollback-keep2");
        const k2a = await createBackup({
          dbPath,
          outDir: outClock2,
          keep: 2,
          now: new Date("2026-01-02T00:00:00.000Z"),
        });
        const k2b = await createBackup({
          dbPath,
          outDir: outClock2,
          keep: 2,
          now: new Date("2026-01-02T00:00:05.000Z"),
        });
        const clockMem3 = await rememberTool(
          { adapter, auth, now: () => new Date("2026-01-01T23:59:59.000Z") },
          { content: "OB-06 clock record 3 keep2 rollback", type: "fact", scene: "Clock" },
        );
        const k2c = await createBackup({
          dbPath,
          outDir: outClock2,
          keep: 2,
          now: new Date("2026-01-01T23:59:59.000Z"),
        });
        expect(k2c.prunedCount).toBe(1);
        expect(existsSync(k2c.backupPath)).toBe(true);
        expect(existsSync(k2b.backupPath)).toBe(true);
        expect(existsSync(k2a.backupPath)).toBe(false);

        const restoredClock2 = new SQLiteAdapter(k2c.backupPath);
        await restoredClock2.init();
        try {
          expect(await restoredClock2.getMemoryById(clockMem3.id)).not.toBeNull();
        } finally {
          await restoredClock2.close();
        }
      } finally {
        await adapter.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
