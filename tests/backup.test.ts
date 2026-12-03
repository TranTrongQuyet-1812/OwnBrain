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
});
