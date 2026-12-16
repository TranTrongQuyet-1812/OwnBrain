import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { createBackup } from "../src/cli/backup.js";
import { readOwnBrainSqliteReadOnly } from "../src/cli/sqlite-readonly.js";
import { createLocalStdioAuthContext, rememberTool } from "../src/core/index.js";

describe("P4-06 Review Round 3 Regressions — R4 safe backup lock (live owner past stale window, crashed leftover lock, bounded wait, manual lock removal defense)", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix = "ownbrain-p406-r3-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterAll(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it("R4 (Round 3): never steals lock from a live paused backup process even when lock mtime is >60s old, preserves readable backups for keep=1 & keep=2 and other stores, handles abrupt crash leftover lock, respects bounded wait, and prevents old owner from deleting new owner's backup if lock was manually removed", async () => {
    const dir = makeTempDir("ownbrain-r4-r3-");
    const auth = createLocalStdioAuthContext();
    const dbMain = join(dir, "main.db");
    const dbOther = join(dir, "other.db");

    {
      const a = new SQLiteAdapter(dbMain);
      await a.init();
      await rememberTool(
        { adapter: a, auth },
        { content: "fictional backup R4 round 3", scene: "General" },
      );
      await a.close();
    }
    {
      const b = new SQLiteAdapter(dbOther);
      await b.init();
      await rememberTool(
        { adapter: b, auth },
        { content: "other store preserved R4 round 3", scene: "Other" },
      );
      await b.close();
    }

    // Isolated build in node_modules/.cache (never touches repo dist/)
    const cacheRoot = join(process.cwd(), "node_modules", ".cache");
    mkdirSync(cacheRoot, { recursive: true });
    const buildDir = mkdtempSync(join(cacheRoot, "ownbrain-p406-r3-build-"));
    tempDirs.push(buildDir);
    copyFileSync(join(process.cwd(), "package.json"), join(buildDir, "package.json"));
    const tscBin = join(process.cwd(), "node_modules", "typescript", "bin", "tsc");
    execFileSync(
      process.execPath,
      [tscBin, "-p", "tsconfig.build.json", "--outDir", join(buildDir, "dist")],
      { cwd: process.cwd(), stdio: "pipe" },
    );
    const backupModUrl = pathToFileURL(join(buildDir, "dist", "cli", "backup.js")).href;

    // Worker script that pauses right after publishing the backup hardlink (before rotation)
    const pausedWorkerPath = join(dir, "paused-backup-worker.mjs");
    writeFileSync(
      pausedWorkerPath,
      `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { createBackup } from ${JSON.stringify(backupModUrl)};

      const cfg = JSON.parse(process.argv[2]);
      const realLink = fs.linkSync;
      fs.linkSync = (src, dst) => {
        realLink(src, dst);
        if (cfg.pauseAfterPublish && String(dst).includes("ownbrain-backup-")) {
          if (cfg.backdateLockMs) {
            const past = new Date(Date.now() - cfg.backdateLockMs);
            try { fs.utimesSync(cfg.lockPath, past, past); } catch {}
          }
          fs.writeFileSync(cfg.publishedSignal, String(process.pid));
          const until = Date.now() + 20000;
          while (!fs.existsSync(cfg.resumeSignal) && Date.now() < until) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
          }
        }
      };
      syncBuiltinESMExports();

      const res = await createBackup({
        dbPath: cfg.dbPath,
        outDir: cfg.outDir,
        keep: cfg.keep,
        now: new Date(cfg.nowIso),
        lockTimeoutMs: cfg.lockTimeoutMs,
      });
      console.log(JSON.stringify(res));
      `,
      "utf8",
    );

    const listBackups = (outDir: string) =>
      readdirSync(outDir).filter((f) => f.startsWith("ownbrain-backup-"));

    // -------------------------------------------------------------------------
    // Case 1: Live owner paused after publish, lock mtime aged >60s (120s old), keep=1 & keep=2!
    // Process B MUST NOT steal the lock based on file age; B reports busy safely,
    // A resumes and finishes cleanly, and readable backup(s) + other store backup remain!
    // -------------------------------------------------------------------------
    for (const keepVal of [1, 2] as const) {
      const outDir = join(dir, `live-aged-keep-${keepVal}`);
      const lockPath = join(outDir, ".ownbrain-bak-publish.lock");
      await createBackup({
        dbPath: dbMain,
        outDir,
        keep: keepVal,
        now: new Date("2026-12-16T01:09:00.000Z"),
      });
      const otherBak = await createBackup({
        dbPath: dbOther,
        outDir,
        keep: 1,
        now: new Date("2026-12-16T01:09:30.000Z"),
      });

      const publishedSignal = join(dir, `pub-k${keepVal}`);
      const resumeSignal = join(dir, `res-k${keepVal}`);
      const childA = spawn(
        process.execPath,
        [
          pausedWorkerPath,
          JSON.stringify({
            dbPath: dbMain,
            outDir,
            keep: keepVal,
            nowIso: "2026-12-16T01:10:00.000Z",
            pauseAfterPublish: true,
            backdateLockMs: 120_000, // simulates lock aged 120s (> 60s old!) while A is STILL ALIVE
            lockPath,
            publishedSignal,
            resumeSignal,
            lockTimeoutMs: 5_000,
          }),
        ],
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      );

      let aStderr = "";
      childA.stderr.on("data", (d: Buffer) => {
        aStderr += d.toString("utf8");
      });
      const aDone = new Promise<number>((resolve) =>
        childA.on("close", (code) => resolve(code ?? 1)),
      );

      try {
        const waitDeadline = Date.now() + 10_000;
        while (!existsSync(publishedSignal)) {
          if (Date.now() > waitDeadline) {
            throw new Error(`Child A never published (stderr=${aStderr})`);
          }
          await new Promise((r) => setTimeout(r, 20));
        }

        // Now A is STILL ALIVE, holding the lock (whose mtime is 120s old!).
        // Second backup B tries with bounded wait -> MUST fail safely with busy error (NEVER steal A's lock!)
        await expect(
          createBackup({
            dbPath: dbMain,
            outDir,
            keep: keepVal,
            now: new Date("2026-12-16T01:10:00.000Z"),
            lockTimeoutMs: 250,
          }),
        ).rejects.toThrow(/busy|lock/i);

        // Lock MUST still exist (owned by A!)
        expect(existsSync(lockPath)).toBe(true);
      } finally {
        writeFileSync(resumeSignal, "");
      }

      expect(await aDone, `Child A failed: ${aStderr}`).toBe(0);
      expect(existsSync(lockPath)).toBe(false);
      // Other store's backup MUST still exist
      expect(existsSync(otherBak.backupPath)).toBe(true);
      // Main store MUST have `keepVal` valid readable backup(s) (NEVER 0!)
      const remaining = listBackups(outDir);
      expect(remaining).toHaveLength(keepVal + 1); // keepVal for main + 1 for other
      const mainCount = remaining.filter(
        (f) =>
          readOwnBrainSqliteReadOnly(join(outDir, f))[0]?.content ===
          "fictional backup R4 round 3",
      ).length;
      expect(mainCount).toBe(keepVal);
    }

    // -------------------------------------------------------------------------
    // Case 2: Abrupt crash (SIGKILL) leaving a leftover lock file ->
    // Next backup waits bounded timeout, reports actionable stale-lock error naming
    // the lock file and dead PID without deleting any good backup; once removed, succeeds!
    // -------------------------------------------------------------------------
    {
      const outDir = join(dir, "abrupt-crash");
      const lockPath = join(outDir, ".ownbrain-bak-publish.lock");
      const goodBak = await createBackup({
        dbPath: dbMain,
        outDir,
        keep: 1,
        now: new Date("2026-12-16T02:00:00.000Z"),
      });
      const goodBytes = readFileSync(goodBak.backupPath);

      const publishedSignal = join(dir, "pub-crash");
      const resumeSignal = join(dir, "res-crash");
      const victim = spawn(
        process.execPath,
        [
          pausedWorkerPath,
          JSON.stringify({
            dbPath: dbMain,
            outDir,
            keep: 1,
            nowIso: "2026-12-16T02:01:00.000Z",
            pauseAfterPublish: true,
            lockPath,
            publishedSignal,
            resumeSignal,
            lockTimeoutMs: 5_000,
          }),
        ],
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      );

      const waitDeadline = Date.now() + 10_000;
      while (!existsSync(publishedSignal)) {
        if (Date.now() > waitDeadline) {
          victim.kill("SIGKILL");
          throw new Error("Victim process never reached lock");
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      const victimPid = readFileSync(publishedSignal, "utf8").trim();
      const victimExit = new Promise<void>((resolve) =>
        victim.on("close", () => resolve()),
      );
      victim.kill("SIGKILL");
      await victimExit;

      // Leftover lock file exists from dead process
      expect(existsSync(lockPath)).toBe(true);

      // Next backup MUST respect bounded wait, fail with clear lock-recovery guidance (naming lock file & dead PID),
      // and NEVER delete the existing good backup!
      let errMsg = "";
      try {
        await createBackup({
          dbPath: dbMain,
          outDir,
          keep: 1,
          now: new Date("2026-12-16T02:02:00.000Z"),
          lockTimeoutMs: 200,
        });
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
      }
      expect(errMsg).toContain(".ownbrain-bak-publish.lock");
      expect(errMsg).toContain(victimPid);
      expect(errMsg).toMatch(/remove|stale|no longer running/i);
      expect(existsSync(goodBak.backupPath)).toBe(true);
      expect(readFileSync(goodBak.backupPath).equals(goodBytes)).toBe(true);

      // Following recovery guidance (removing leftover lock after confirming process stopped) -> backup succeeds!
      unlinkSync(lockPath);
      const recovered = await createBackup({
        dbPath: dbMain,
        outDir,
        keep: 1,
        now: new Date("2026-12-16T02:03:00.000Z"),
        lockTimeoutMs: 2_000,
      });
      expect(existsSync(recovered.backupPath)).toBe(true);
      expect(readOwnBrainSqliteReadOnly(recovered.backupPath)[0]?.content).toBe(
        "fictional backup R4 round 3",
      );
    }

    // -------------------------------------------------------------------------
    // Case 3: Bounded wait succeeds when lock is released before timeout
    // -------------------------------------------------------------------------
    {
      const outDir = join(dir, "bounded-wait-release");
      mkdirSync(outDir, { recursive: true });
      const lockPath = join(outDir, ".ownbrain-bak-publish.lock");
      writeFileSync(
        lockPath,
        JSON.stringify({
          ownerToken: "temporary-holder",
          pid: process.pid,
          hostname: hostname(),
          createdAtMs: Date.now(),
        }),
        "utf8",
      );
      const releaseTimer = setTimeout(() => {
        try {
          unlinkSync(lockPath);
        } catch {
          // ignore
        }
      }, 120);
      try {
        const res = await createBackup({
          dbPath: dbMain,
          outDir,
          keep: 1,
          now: new Date("2026-12-16T03:00:00.000Z"),
          lockTimeoutMs: 3_000,
        });
        expect(existsSync(res.backupPath)).toBe(true);
        expect(readOwnBrainSqliteReadOnly(res.backupPath)[0]?.content).toBe(
          "fictional backup R4 round 3",
        );
      } finally {
        clearTimeout(releaseTimer);
      }
    }

    // -------------------------------------------------------------------------
    // Case 4 (Defense-in-depth): If lock is manually removed while A is paused and B
    // runs and publishes a newer backup, A resuming MUST NOT delete B's backup or B's lock!
    // -------------------------------------------------------------------------
    {
      const outDir = join(dir, "manual-lock-break");
      const lockPath = join(outDir, ".ownbrain-bak-publish.lock");
      await createBackup({
        dbPath: dbMain,
        outDir,
        keep: 1,
        now: new Date("2026-12-16T04:00:00.000Z"),
      });

      const publishedSignal = join(dir, "pub-manual");
      const resumeSignal = join(dir, "res-manual");
      const childA = spawn(
        process.execPath,
        [
          pausedWorkerPath,
          JSON.stringify({
            dbPath: dbMain,
            outDir,
            keep: 1,
            nowIso: "2026-12-16T04:01:00.000Z",
            pauseAfterPublish: true,
            lockPath,
            publishedSignal,
            resumeSignal,
            lockTimeoutMs: 5_000,
          }),
        ],
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      );
      const aDone = new Promise<number>((resolve) =>
        childA.on("close", (code) => resolve(code ?? 1)),
      );

      let bResPath = "";
      try {
        const waitDeadline = Date.now() + 10_000;
        while (!existsSync(publishedSignal)) {
          if (Date.now() > waitDeadline) throw new Error("Child A never published");
          await new Promise((r) => setTimeout(r, 20));
        }

        // Simulate operator manually removing lock while A is still alive, then B runs to completion
        unlinkSync(lockPath);
        const bRes = await createBackup({
          dbPath: dbMain,
          outDir,
          keep: 1,
          now: new Date("2026-12-16T04:01:00.000Z"),
          lockTimeoutMs: 2_000,
        });
        bResPath = bRes.backupPath;
        expect(existsSync(bResPath)).toBe(true);
      } finally {
        writeFileSync(resumeSignal, "");
      }

      await aDone;
      // B's newer published backup MUST NOT have been deleted by resumed A!
      expect(existsSync(bResPath)).toBe(true);
      expect(readOwnBrainSqliteReadOnly(bResPath)[0]?.content).toBe(
        "fictional backup R4 round 3",
      );
    }

    // -------------------------------------------------------------------------
    // Case 5: Lock file backdated + unreadable/invalid content STILL respects deadline
    // and never loops forever or deletes good backups!
    // -------------------------------------------------------------------------
    {
      const outDir = join(dir, "corrupt-lock-deadline");
      const lockPath = join(outDir, ".ownbrain-bak-publish.lock");
      const goodBak = await createBackup({
        dbPath: dbMain,
        outDir,
        keep: 1,
        now: new Date("2026-12-16T05:00:00.000Z"),
      });
      // Write an aged, non-JSON lock file (cannot verify owner is dead)
      writeFileSync(lockPath, "unparseable-lock-bytes", "utf8");
      const oldTime = new Date(Date.now() - 300_000);
      utimesSync(lockPath, oldTime, oldTime);

      // Baseline read-only source validation cost (`lockTimeoutMs: 0`) so we measure
      // lock-wait time cleanly separated from unrelated SQLite source check I/O.
      const baseStartMs = Date.now();
      await expect(
        createBackup({
          dbPath: dbMain,
          outDir,
          keep: 1,
          now: new Date("2026-12-16T05:01:00.000Z"),
          lockTimeoutMs: 0,
        }),
      ).rejects.toThrow(/lock/i);
      const baselineIoMs = Date.now() - baseStartMs;

      const waitStartMs = Date.now();
      await expect(
        createBackup({
          dbPath: dbMain,
          outDir,
          keep: 1,
          now: new Date("2026-12-16T05:01:00.000Z"),
          lockTimeoutMs: 180,
        }),
      ).rejects.toThrow(/lock/i);
      const totalElapsedMs = Date.now() - waitStartMs;
      // Lock wait fails fast before any snapshot staging (.ownbrain-bak-*); pure wait time stays well under 3,000 ms.
      const pureWaitMs = Math.max(0, totalElapsedMs - baselineIoMs);
      expect(pureWaitMs).toBeLessThan(3_000);
      expect(totalElapsedMs).toBeLessThan(3_000);
      expect(
        readdirSync(outDir).some(
          (n) =>
            n !== ".ownbrain-bak-publish.lock" && n.startsWith(".ownbrain-bak-"),
        ),
      ).toBe(false);
      expect(existsSync(goodBak.backupPath)).toBe(true);
    }
  }, 60_000);
});
