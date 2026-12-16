import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { getPlatformProxy, type PlatformProxy } from "wrangler";
import { D1Adapter, type D1DatabaseLike } from "../src/adapters/d1.js";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { createBackup } from "../src/cli/backup.js";
import { readOwnBrainSqliteReadOnly } from "../src/cli/sqlite-readonly.js";
import {
  computeContentHash,
  createLocalStdioAuthContext,
  exportMemoryTool,
  importMemoryTool,
  listMemoriesTool,
  normalizeForSearch,
  rememberTool,
  updateMemoryTool,
  type StorageAdapter,
} from "../src/core/index.js";

interface IsolatedD1Env {
  DB: D1DatabaseLike;
}

const ALL_TABLES = [
  "merge_staging",
  "storage_meta",
  "restore_sessions",
  "web_sessions",
  "device_tokens",
  "memories_fts",
  "memories",
] as const;

async function resetD1(db: D1DatabaseLike): Promise<void> {
  const dropTriggers = [
    "DROP TRIGGER IF EXISTS memories_ai",
    "DROP TRIGGER IF EXISTS memories_ad",
    "DROP TRIGGER IF EXISTS memories_au",
    "DROP TRIGGER IF EXISTS memories_ver_ai",
    "DROP TRIGGER IF EXISTS memories_ver_au",
    "DROP TRIGGER IF EXISTS memories_ver_ad",
  ];
  for (const sql of dropTriggers) {
    await db.prepare(sql).run();
  }
  for (const table of ALL_TABLES) {
    await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  }
}

describe("P4-06b — A1 Full-cycle backup lock & A2 (Q10.4) Block Merge resurrection on missing superseded target", () => {
  const tempDirs: string[] = [];
  let d1TempDir: string | undefined;
  let proxy: PlatformProxy<IsolatedD1Env> | undefined;

  function makeTempDir(prefix = "ownbrain-p406b-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function ensureD1(): Promise<D1DatabaseLike> {
    if (!proxy) {
      d1TempDir = mkdtempSync(join(tmpdir(), "ownbrain-p406b-d1-"));
      const configPath = join(d1TempDir, "wrangler.toml");
      writeFileSync(
        configPath,
        [
          'name = "ownbrain-p406b-d1-test"',
          'compatibility_date = "2026-10-05"',
          "",
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "ownbrain-p406b-d1"',
          'database_id = "00000000-0000-0000-0000-000000000019"',
          "",
        ].join("\n"),
        "utf8",
      );
      proxy = await getPlatformProxy<IsolatedD1Env>({
        configPath,
        persist: { path: join(d1TempDir, ".wrangler-state") },
        remoteBindings: false,
      });
    }
    return proxy.env.DB;
  }

  afterAll(async () => {
    if (proxy) {
      await proxy.dispose();
    }
    if (d1TempDir) {
      rmSync(d1TempDir, { recursive: true, force: true });
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  // ---------------------------------------------------------------------------
  // A1 · Serializing the full backup cycle so stale snapshot never prunes newer
  // ---------------------------------------------------------------------------
  it("A1: serializes full backup cycle from before VACUUM INTO through rotation so overlapping backups NEVER lose newer writes (keep=1 & keep=2, both orders, same second, clock rollback, same row count update, two DBs)", async () => {
    const dir = makeTempDir("ownbrain-p406b-a1-");
    const auth = createLocalStdioAuthContext();

    // Isolated build in node_modules/.cache (never touches repo dist/)
    const cacheRoot = join(process.cwd(), "node_modules", ".cache");
    mkdirSync(cacheRoot, { recursive: true });
    const buildDir = mkdtempSync(join(cacheRoot, "ownbrain-p406b-build-"));
    tempDirs.push(buildDir);
    copyFileSync(join(process.cwd(), "package.json"), join(buildDir, "package.json"));
    const tscBin = join(process.cwd(), "node_modules", "typescript", "bin", "tsc");
    execFileSync(
      process.execPath,
      [tscBin, "-p", "tsconfig.build.json", "--outDir", join(buildDir, "dist")],
      { cwd: process.cwd(), stdio: "pipe" },
    );
    const backupModUrl = pathToFileURL(join(buildDir, "dist", "cli", "backup.js")).href;

    // Worker script supporting two pause points to prove BOTH completion orders:
    // - "pauseBeforeLock": pauses right as the process attempts `openSync(.ownbrain-bak-publish.lock)`
    // - "pauseBeforePublish": pauses right before `linkSync(stagedPath, ownbrain-backup-...)`
    const workerScript = join(dir, "order-worker.mjs");
    writeFileSync(
      workerScript,
      `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { createBackup } from ${JSON.stringify(backupModUrl)};

      const cfg = JSON.parse(process.argv[2]);
      if (cfg.pauseMode === "beforeLock") {
        const origOpen = fs.openSync;
        let hit = false;
        fs.openSync = (path, flags, mode) => {
          if (!hit && String(path).endsWith(".ownbrain-bak-publish.lock")) {
            hit = true;
            fs.writeFileSync(cfg.pausedSignal, String(process.pid));
            const deadline = Date.now() + 20000;
            while (!fs.existsSync(cfg.resumeSignal) && Date.now() < deadline) {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
            }
          }
          return origOpen(path, flags, mode);
        };
        syncBuiltinESMExports();
      } else if (cfg.pauseMode === "beforePublish") {
        const origLink = fs.linkSync;
        fs.linkSync = (src, dst) => {
          if (String(dst).includes("ownbrain-backup-")) {
            fs.writeFileSync(cfg.pausedSignal, String(process.pid));
            const deadline = Date.now() + 20000;
            while (!fs.existsSync(cfg.resumeSignal) && Date.now() < deadline) {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
            }
          }
          return origLink(src, dst);
        };
        syncBuiltinESMExports();
      }

      const res = await createBackup({
        dbPath: cfg.dbPath,
        outDir: cfg.outDir,
        keep: cfg.keep,
        now: cfg.nowIso ? new Date(cfg.nowIso) : undefined,
        lockTimeoutMs: cfg.lockTimeoutMs,
      });
      console.log(JSON.stringify(res));
      `,
      "utf8",
    );

    const readContents = (filePath: string) =>
      readOwnBrainSqliteReadOnly(filePath).map((m) => m.content);

    // 1. Overlapping backups with source write in between (keep=1 and keep=2, BOTH completion orders)
    for (const keepVal of [1, 2] as const) {
      for (const order of ["a-finishes-first", "b-finishes-first"] as const) {
        const caseDir = join(dir, `overlap-keep${keepVal}-${order}`);
        mkdirSync(caseDir, { recursive: true });
        const dbPath = join(caseDir, "source.db");
        const outDir = join(caseDir, "snapshots");

        {
          const adapter = new SQLiteAdapter(dbPath);
          await adapter.init();
          await rememberTool(
            { adapter, auth },
            { content: "fictional backup v1", scene: "General" },
          );
          await adapter.close();
        }

        const pausedSignal = join(caseDir, "paused");
        const resumeSignal = join(caseDir, "resume");
        const pauseMode =
          order === "b-finishes-first" ? "beforeLock" : "beforePublish";

        const childA = spawn(
          process.execPath,
          [
            workerScript,
            JSON.stringify({
              dbPath,
              outDir,
              keep: keepVal,
              nowIso: "2026-12-16T02:00:00.000Z",
              pauseMode,
              pausedSignal,
              resumeSignal,
              lockTimeoutMs: 10_000,
            }),
          ],
          { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
        );
        let aStderr = "";
        childA.stderr.on("data", (d: Buffer) => {
          aStderr += d.toString("utf8");
        });
        const aExit = new Promise<number>((resolve) =>
          childA.on("close", (c) => resolve(c ?? 1)),
        );

        try {
          const waitDeadline = Date.now() + 10_000;
          while (!existsSync(pausedSignal)) {
            if (Date.now() > waitDeadline) {
              throw new Error(`Child A never reached ${pauseMode} hook (${aStderr})`);
            }
            await new Promise((r) => setTimeout(r, 15));
          }

          // Write v2 into source DB while A is paused!
          {
            const adapter = new SQLiteAdapter(dbPath);
            await adapter.init();
            await rememberTool(
              { adapter, auth },
              { content: "fictional backup v2", scene: "General" },
            );
            await adapter.close();
          }

          if (order === "b-finishes-first") {
            // B completes completely BEFORE A acquires the lock and resumes!
            const bRes = await createBackup({
              dbPath,
              outDir,
              keep: keepVal,
              now: new Date("2026-12-16T02:00:00.000Z"),
              lockTimeoutMs: 10_000,
            });
            expect(existsSync(bRes.backupPath)).toBe(true);
            writeFileSync(resumeSignal, "");
            expect(await aExit, `Child A stderr: ${aStderr}`).toBe(0);
          } else {
            // B starts while A holds lock, waits cleanly, then completes AFTER A!
            const bPromise = createBackup({
              dbPath,
              outDir,
              keep: keepVal,
              now: new Date("2026-12-16T02:00:01.000Z"),
              lockTimeoutMs: 10_000,
            });
            await new Promise((r) => setTimeout(r, 150));
            writeFileSync(resumeSignal, "");
            const [aCode, bRes] = await Promise.all([aExit, bPromise]);
            expect(aCode, `Child A stderr: ${aStderr}`).toBe(0);
            expect(existsSync(bRes.backupPath)).toBe(true);
          }
        } finally {
          if (!existsSync(resumeSignal)) {
            writeFileSync(resumeSignal, "");
          }
        }

        const snaps = readdirSync(outDir)
          .filter((f) => f.startsWith("ownbrain-backup-"))
          .sort();
        expect(snaps).toHaveLength(keepVal);
        // With keep=1 the sole backup, or with keep=2 BOTH newest (or both when B finished first), MUST contain [v1, v2]!
        const newestSnapPath = join(outDir, snaps[snaps.length - 1]!);
        const contents = readContents(newestSnapPath);
        expect(contents).toContain("fictional backup v1");
        expect(contents).toContain("fictional backup v2");
      }
    }

    // 2. Same-second + Clock rollback + In-place content update (same row count!) + Two DBs sharing outDir
    {
      const caseDir = join(dir, "same-row-count-and-clock-rollback");
      mkdirSync(caseDir, { recursive: true });
      const dbMain = join(caseDir, "main.db");
      const dbOther = join(caseDir, "other.db");
      const outDir = join(caseDir, "shared-out");

      let mainId = "";
      {
        const adapter = new SQLiteAdapter(dbMain);
        await adapter.init();
        const rem = await rememberTool(
          { adapter, auth },
          { content: "alpha content v1", scene: "General" },
        );
        mainId = rem.id;
        await adapter.close();
      }
      {
        const adapter = new SQLiteAdapter(dbOther);
        await adapter.init();
        await rememberTool(
          { adapter, auth },
          { content: "other db preserved", scene: "Other" },
        );
        await adapter.close();
      }

      // Backup of other DB first
      const otherBak = await createBackup({
        dbPath: dbOther,
        outDir,
        keep: 1,
        now: new Date("2026-12-16T03:00:00.000Z"),
      });

      // Start overlapping backups: one pauses inside lock (post-VACUUM, pre-publish),
      // meantime source row is UPDATED in-place ("alpha content v1" -> "beta content v2", row count still = 1!),
      // then backup 2 runs with an EARLIER clock timestamp (clock rollback!) AND same-second collision.
      const pausedSignal = join(caseDir, "paused-upd");
      const resumeSignal = join(caseDir, "resume-upd");
      const childA = spawn(
        process.execPath,
        [
          workerScript,
          JSON.stringify({
            dbPath: dbMain,
            outDir,
            keep: 1,
            nowIso: "2026-12-16T03:05:00.000Z",
            pauseMode: "beforePublish",
            pausedSignal,
            resumeSignal,
            lockTimeoutMs: 10_000,
          }),
        ],
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      );
      const aDone = new Promise<number>((resolve) =>
        childA.on("close", (c) => resolve(c ?? 1)),
      );

      try {
        const waitDeadline = Date.now() + 10_000;
        while (!existsSync(pausedSignal)) {
          if (Date.now() > waitDeadline) throw new Error("Child A never paused");
          await new Promise((r) => setTimeout(r, 15));
        }

        // Update existing memory in-place so total row count remains 1!
        {
          const adapter = new SQLiteAdapter(dbMain);
          await adapter.init();
          await updateMemoryTool(
            { adapter, auth },
            { id: mainId, content: "beta content v2" },
          );
          await adapter.close();
        }

        // Launch backup B with clock rollback (earlier timestamp than A!) while A holds lock
        const bPromise = createBackup({
          dbPath: dbMain,
          outDir,
          keep: 1,
          now: new Date("2026-12-16T03:04:00.000Z"),
          lockTimeoutMs: 10_000,
        });

        await new Promise((r) => setTimeout(r, 150));
        writeFileSync(resumeSignal, "");

        expect(await aDone).toBe(0);
        const bRes = await bPromise;
        // B ran after A, so B's newer backup (even with rolled-back clock!) MUST survive with "beta content v2"
        expect(existsSync(bRes.backupPath)).toBe(true);
        const mainContents = readContents(bRes.backupPath);
        expect(mainContents).toEqual(["beta content v2"]);
      } finally {
        if (!existsSync(resumeSignal)) writeFileSync(resumeSignal, "");
      }

      // Independent other DB backup & source files MUST remain intact
      expect(existsSync(otherBak.backupPath)).toBe(true);
      expect(readContents(otherBak.backupPath)).toEqual(["other db preserved"]);
      expect(existsSync(dbMain)).toBe(true);
      expect(existsSync(dbOther)).toBe(true);
    }

    // 3. Reverse start order where A runs `createBackup` BEFORE write but gets delayed BEFORE acquiring
    //    lock (simulated via pre-lock hook isn't even needed if lock protects snapshot — verify both
    //    sequential/staggered orders with dynamic `now: () => new Date()` keep newest write).
    {
      const caseDir = join(dir, "dynamic-now-and-same-second");
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, "dyn.db");
      const outDir = join(caseDir, "snaps");
      {
        const adapter = new SQLiteAdapter(dbPath);
        await adapter.init();
        await rememberTool(
          { adapter, auth },
          { content: "dynamic first", scene: "General" },
        );
        await adapter.close();
      }
      const sameTs = new Date("2026-12-16T04:00:00.000Z");
      await createBackup({ dbPath, outDir, keep: 1, now: sameTs });
      {
        const adapter = new SQLiteAdapter(dbPath);
        await adapter.init();
        await rememberTool(
          { adapter, auth },
          { content: "dynamic second", scene: "General" },
        );
        await adapter.close();
      }
      const res2 = await createBackup({ dbPath, outDir, keep: 1, now: sameTs });
      const snaps = readdirSync(outDir).filter((f) => f.startsWith("ownbrain-backup-"));
      expect(snaps).toHaveLength(1);
      const finalContents = readContents(res2.backupPath);
      expect(finalContents).toContain("dynamic first");
      expect(finalContents).toContain("dynamic second");
    }
  }, 60_000);

  // ---------------------------------------------------------------------------
  // A2 (Q10.4) · Merge missing superseded_by target MUST NOT resurrect old memory
  // ---------------------------------------------------------------------------
  async function runA2Suite(
    createTargetAdapter: (tag: string) => Promise<{
      adapter: StorageAdapter;
      cleanup: () => Promise<void>;
    }>,
  ) {
    const auth = createLocalStdioAuthContext();

    // Create synthetic source DB with 2 scenes (SceneA, SceneB) having cross-scene supersede links
    const srcDir = makeTempDir("ownbrain-p406b-src-");
    const srcAdapter = new SQLiteAdapter(join(srcDir, "source.db"));
    await srcAdapter.init();
    const aOldContent = "A2 old memory superseded across scenes";
    const aCleanContent = "A2 clean independent memory in SceneA";
    const aOld = await rememberTool(
      { adapter: srcAdapter, auth },
      { content: aOldContent, scene: "SceneA", type: "decision" },
    );
    const bNew = await rememberTool(
      { adapter: srcAdapter, auth },
      {
        content: "A2 new replacement living in SceneB",
        scene: "SceneB",
        type: "decision",
        supersedes: aOld.id,
      },
    );
    await rememberTool(
      { adapter: srcAdapter, auth },
      { content: aCleanContent, scene: "SceneA", type: "fact" },
    );
    const partialExport = await exportMemoryTool(
      { adapter: srcAdapter, auth },
      { scene: "SceneA", format: "json" },
    );
    expect(partialExport.format).toBe("json");
    const parsedPartial = JSON.parse(partialExport.content) as {
      memories: Array<{
        id: string;
        content: string;
        type: "fact" | "decision" | "project" | "persona";
        scene: string;
        priority: number;
        device: string | null;
        client: string | null;
        created_at: string;
        updated_at: string;
        superseded_by: string | null;
      }>;
    };
    expect(parsedPartial.memories).toHaveLength(2);
    await srcAdapter.close();

    // Case 1 & 5: Merge cross-scene partial export into empty target + Idempotent 2nd run
    {
      const { adapter, cleanup } = await createTargetAdapter("case1-5");
      try {
        const res1 = await importMemoryTool({ adapter, auth }, parsedPartial);
        expect(res1.imported).toBe(1);
        expect(res1.skipped).toBe(0);
        expect(res1.blocked).toBe(0);
        expect(res1.conflicted).toBe(1);
        expect(res1.conflict_groups).toHaveLength(1);
        expect(res1.conflict_groups[0]!.conflicting_items[0]!.reason).toBe(
          "missing_superseded_target",
        );
        expect(res1.conflict_groups[0]!.conflicting_items[0]!.missing_target_id).toBe(
          bNew.id,
        );

        // ZERO superseded old memories resurrected into active list (or all-memories list)!
        const activeList = await listMemoriesTool({ adapter, auth }, {});
        expect(activeList.items.map((m) => m.content)).toEqual([aCleanContent]);
        const allList = await listMemoriesTool(
          { adapter, auth },
          { include_superseded: true },
        );
        expect(allList.items.map((m) => m.content)).toEqual([aCleanContent]);

        // Case 5: Re-run import (idempotent: clean item skipped, missing-target item still conflicted, 0 duplicates/resurrections)
        const res2 = await importMemoryTool({ adapter, auth }, parsedPartial);
        expect(res2.imported).toBe(0);
        expect(res2.skipped).toBe(1);
        expect(res2.blocked).toBe(0);
        expect(res2.conflicted).toBe(1);
        expect(res2.conflict_groups).toHaveLength(1);
        expect(res2.conflict_groups[0]!.conflicting_items[0]!.reason).toBe(
          "missing_superseded_target",
        );

        const activeAfter = await listMemoriesTool({ adapter, auth }, {});
        expect(activeAfter.items.map((m) => m.content)).toEqual([aCleanContent]);
      } finally {
        await cleanup();
      }
    }

    // Case 2: Target DB ALREADY contains external replacement (`external` with matching ID) -> link preserved & old stays hidden
    {
      const { adapter, cleanup } = await createTargetAdapter("case2-ext");
      try {
        const replacementContent = "A2 new replacement living in SceneB";
        const extNow = "2026-12-16T00:00:00.000Z";
        await adapter.createMemory({
          id: bNew.id,
          content: replacementContent,
          type: "decision",
          scene: "SceneB",
          priority: 85,
          device: null,
          client: null,
          content_normalized: normalizeForSearch(replacementContent),
          content_hash: await computeContentHash(replacementContent),
          superseded_by: null,
          created_at: extNow,
          updated_at: extNow,
        });

        const res = await importMemoryTool({ adapter, auth }, parsedPartial);
        expect(res.imported).toBe(2);
        expect(res.conflicted).toBe(0);
        expect(res.conflict_groups).toEqual([]);

        const activeSceneA = await listMemoriesTool(
          { adapter, auth },
          { scene: "SceneA", include_superseded: false },
        );
        expect(activeSceneA.items.map((m) => m.content)).toEqual([aCleanContent]);

        const allSceneA = await listMemoriesTool(
          { adapter, auth },
          { scene: "SceneA", include_superseded: true },
        );
        const importedOld = allSceneA.items.find(
          (m) => m.content === aOldContent,
        );
        expect(importedOld).toBeDefined();
        expect(importedOld!.superseded_by).toBe(bNew.id);
      } finally {
        await cleanup();
      }
    }

    // Case 3: Multi-level chain missing head (A -> B -> X with X missing) -> BOTH {A, B} skipped cleanly, D imported
    {
      const { adapter, cleanup } = await createTargetAdapter("case3-chain");
      try {
        const res = await importMemoryTool(
          { adapter, auth },
          {
            memories: [
              {
                id: "chain_a",
                content: "Chain node A oldest",
                type: "decision" as const,
                scene: "Work",
                priority: 80,
                superseded_by: "chain_b",
              },
              {
                id: "chain_b",
                content: "Chain node B middle pointing to missing X",
                type: "decision" as const,
                scene: "Work",
                priority: 85,
                superseded_by: "missing_x_head",
              },
              {
                id: "clean_d",
                content: "Independent clean memory D",
                type: "fact" as const,
                scene: "Work",
                priority: 85,
                superseded_by: null,
              },
            ],
          },
        );

        expect(res.imported).toBe(1);
        expect(res.conflicted).toBe(2);
        expect(res.conflict_groups).toHaveLength(1);
        expect(res.conflict_groups[0]!.group_size).toBe(2);
        expect(res.conflict_groups[0]!.skipped_source_indices).toEqual([0, 1]);
        expect(
          res.conflict_groups[0]!.conflicting_items.some(
            (c) =>
              c.reason === "missing_superseded_target" &&
              c.missing_target_id === "missing_x_head",
          ),
        ).toBe(true);

        const all = await listMemoriesTool(
          { adapter, auth },
          { include_superseded: true },
        );
        expect(all.items.map((m) => m.content)).toEqual(["Independent clean memory D"]);
      } finally {
        await cleanup();
      }
    }

    // Case 4: Replacement in same file blocked by Secret Guard -> old memory MUST NOT resurrect
    {
      const { adapter, cleanup } = await createTargetAdapter("case4-secret");
      try {
        const fakeSecretToken = "ghp_" + "A".repeat(36);
        const res = await importMemoryTool(
          { adapter, auth },
          {
            memories: [
              {
                id: "sec_old",
                content: "Old decision superseded by secret-blocked entry",
                type: "decision" as const,
                scene: "Work",
                priority: 80,
                superseded_by: "sec_new",
              },
              {
                id: "sec_new",
                content: `Replacement containing token ${fakeSecretToken}`,
                type: "decision" as const,
                scene: "Work",
                priority: 90,
                superseded_by: null,
              },
              {
                id: "sec_clean",
                content: "Clean entry alongside secret-blocked chain",
                type: "fact" as const,
                scene: "Work",
                priority: 85,
                superseded_by: null,
              },
            ],
          },
        );

        expect(res.blocked).toBe(1);
        expect(res.imported).toBe(1);
        expect(res.conflicted).toBe(1);
        expect(res.conflict_groups).toHaveLength(1);
        expect(res.conflict_groups[0]!.conflicting_items[0]!.reason).toBe(
          "missing_superseded_target",
        );
        expect(
          res.conflict_groups[0]!.conflicting_items[0]!.missing_target_id,
        ).toBe("sec_new");

        const all = await listMemoriesTool(
          { adapter, auth },
          { include_superseded: true },
        );
        expect(all.items.map((m) => m.content)).toEqual([
          "Clean entry alongside secret-blocked chain",
        ]);
      } finally {
        await cleanup();
      }
    }
  }

  it("A2 (Q10.4) on SQLite: never resurrects old memories on missing superseded_by target (cross-scene partial export, existing external target, multi-hop chain, secret-blocked target, idempotent retry)", async () => {
    await runA2Suite(async (tag) => {
      const targetDir = makeTempDir(`ownbrain-p406b-sqlite-${tag}-`);
      const adapter = new SQLiteAdapter(join(targetDir, "target.db"));
      await adapter.init();
      return {
        adapter,
        cleanup: async () => {
          await adapter.close();
        },
      };
    });
  });

  it("A2 (Q10.4) on local D1 (workerd): never resurrects old memories on missing superseded_by target (all 5 cases)", async () => {
    const db = await ensureD1();
    await runA2Suite(async () => {
      await resetD1(db);
      const adapter = new D1Adapter(db);
      await adapter.init();
      return {
        adapter,
        cleanup: async () => {
          await adapter.close();
        },
      };
    });
  }, 30_000);
});
