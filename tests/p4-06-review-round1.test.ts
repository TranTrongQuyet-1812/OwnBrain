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
import { basename, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { getPlatformProxy, type PlatformProxy } from "wrangler";
import { D1Adapter, type D1DatabaseLike } from "../src/adapters/d1.js";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { createBackup } from "../src/cli/backup.js";
import { runCli } from "../src/cli/index.js";
import { runRestoreCommand } from "../src/cli/restore.js";
import { readOwnBrainSqliteReadOnly } from "../src/cli/sqlite-readonly.js";
import {
  abortRestoreTool,
  applyRestoreChunkTool,
  completeRestoreTool,
  computeSnapshotFingerprint,
  createDeviceToken,
  createLocalStdioAuthContext,
  exportMemoryTool,
  getRestoreStatusTool,
  prepareRestorePlan,
  rememberTool,
  RestoreConflictError,
  runRestoreFlow,
  startRestoreTool,
  verifyRestoreTool,
  type RestoreTargetTransport,
  type StorageAdapter,
} from "../src/core/index.js";
import { en } from "../src/i18n/en.js";
import { createHttpApp } from "../src/server/http-app.js";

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

function createLocalRestoreTransport(
  adapter: StorageAdapter,
  now: () => Date,
): RestoreTargetTransport {
  const auth = createLocalStdioAuthContext();
  const ctx = { adapter, auth, now };
  return {
    getStatus: () => getRestoreStatusTool(ctx),
    startOrResume: (input) => startRestoreTool(ctx, input),
    applyChunk: (input) => applyRestoreChunkTool(ctx, input),
    verify: (sessionId) => verifyRestoreTool(ctx, { session_id: sessionId }),
    complete: (input) => completeRestoreTool(ctx, input),
    abort: (sessionId) =>
      abortRestoreTool(ctx, { confirm: true, session_id: sessionId }),
  };
}

describe("P4-06 Review Round 1 Regressions — R1 (atomic backup publish), R2 (finalize source persistence), R3 (immutable full-store scope)", () => {
  const tempDirs: string[] = [];
  let d1TempDir: string | undefined;
  let proxy: PlatformProxy<IsolatedD1Env> | undefined;

  function makeTempDir(prefix = "ownbrain-p406-r1-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function ensureD1(): Promise<D1DatabaseLike> {
    if (!proxy) {
      d1TempDir = mkdtempSync(join(tmpdir(), "ownbrain-p406-r1-d1-"));
      const configPath = join(d1TempDir, "wrangler.toml");
      writeFileSync(
        configPath,
        [
          'name = "ownbrain-p406-r1-d1-test"',
          'compatibility_date = "2026-10-05"',
          "",
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "ownbrain-p406-r1-d1"',
          'database_id = "00000000-0000-0000-0000-000000000017"',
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
  // R1 · Concurrent same-second backups from two DBs sharing one output dir
  // ---------------------------------------------------------------------------
  it("R1: publishes backups atomically without overwriting across concurrent same-second calls (both orders), two OS CLI processes, name collisions, and suffix exhaustion while preserving existing backups", async () => {
    const dir = makeTempDir("ownbrain-r1-");
    const auth = createLocalStdioAuthContext();
    const dbA = join(dir, "store-a.db");
    const dbB = join(dir, "store-b.db");

    for (const [p, label] of [
      [dbA, "sample A"],
      [dbB, "sample B"],
    ] as const) {
      const adapter = new SQLiteAdapter(p);
      await adapter.init();
      await rememberTool({ adapter, auth }, { content: label, scene: "General" });
      await adapter.close();
    }

    const sameNow = new Date("2026-12-15T10:44:00.000Z");

    // R1a. Both launch orders (A,B and B,A) concurrently in the same second with keep=1 & prior good backups
    for (const order of [
      [
        { path: dbA, expected: "sample A" },
        { path: dbB, expected: "sample B" },
      ],
      [
        { path: dbB, expected: "sample B" },
        { path: dbA, expected: "sample A" },
      ],
    ] as const) {
      const outDir = join(dir, `concurrent-${order[0].expected.replace(/\s+/g, "-")}`);
      const prevA = await createBackup({
        dbPath: dbA,
        outDir,
        keep: 1,
        now: new Date(sameNow.getTime() - 3000),
      });
      const prevB = await createBackup({
        dbPath: dbB,
        outDir,
        keep: 1,
        now: new Date(sameNow.getTime() - 2000),
      });

      const [res0, res1] = await Promise.all([
        createBackup({ dbPath: order[0].path, outDir, keep: 1, now: sameNow }),
        createBackup({ dbPath: order[1].path, outDir, keep: 1, now: sameNow }),
      ]);

      // Returned paths MUST be distinct and each MUST hold its own store's content!
      expect(res0.backupPath).not.toBe(res1.backupPath);
      expect(existsSync(res0.backupPath)).toBe(true);
      expect(existsSync(res1.backupPath)).toBe(true);
      expect(readOwnBrainSqliteReadOnly(res0.backupPath).map((m) => m.content)).toEqual([
        order[0].expected,
      ]);
      expect(readOwnBrainSqliteReadOnly(res1.backupPath).map((m) => m.content)).toEqual([
        order[1].expected,
      ]);
      // Prior backups rotated cleanly ONLY after each new backup was published
      expect(existsSync(prevA.backupPath)).toBe(false);
      expect(existsSync(prevB.backupPath)).toBe(false);
      expect(
        readdirSync(outDir).filter((f) => f.startsWith("ownbrain-backup-")),
      ).toHaveLength(2);
    }

    // R1b. Sequential same-second backups still work cleanly
    const seqOut = join(dir, "seq");
    const seqA = await createBackup({ dbPath: dbA, outDir: seqOut, keep: 1, now: sameNow });
    const seqB = await createBackup({ dbPath: dbB, outDir: seqOut, keep: 1, now: sameNow });
    expect(seqA.backupPath).not.toBe(seqB.backupPath);
    expect(readOwnBrainSqliteReadOnly(seqA.backupPath).map((m) => m.content)).toEqual([
      "sample A",
    ]);
    expect(readOwnBrainSqliteReadOnly(seqB.backupPath).map((m) => m.content)).toEqual([
      "sample B",
    ]);

    // R1c. Suffix exhaustion (all 100 slots base + -01..-99 already occupied) -> MUST fail & keep ALL prior backups intact!
    const fullOut = join(dir, "exhausted");
    const priorGood = await createBackup({
      dbPath: dbA,
      outDir: fullOut,
      keep: 1,
      now: new Date("2026-12-15T10:43:00.000Z"),
    });
    const priorBytes = readFileSync(priorGood.backupPath);
    // Occupy base + -01..-99 for stamp 20261215-104400
    writeFileSync(join(fullOut, "ownbrain-backup-20261215-104400.db"), "occupied-00");
    for (let s = 1; s <= 99; s++) {
      writeFileSync(
        join(fullOut, `ownbrain-backup-20261215-104400-${String(s).padStart(2, "0")}.db`),
        `occupied-${s}`,
      );
    }
    await expect(
      createBackup({ dbPath: dbA, outDir: fullOut, keep: 1, now: sameNow }),
    ).rejects.toThrow(/Too many backups/i);
    // Prior good backup MUST NOT have been pruned when publish failed!
    expect(existsSync(priorGood.backupPath)).toBe(true);
    expect(readFileSync(priorGood.backupPath).equals(priorBytes)).toBe(true);

    // R1d. Invalid source (0-byte) STILL fails and keeps prior good backup intact
    const zeroFile = join(dir, "zero.db");
    writeFileSync(zeroFile, Buffer.alloc(0));
    const badCap = makeCliCapture();
    expect(
      await runCli(["backup", "--db", zeroFile, "--out", seqOut, "--keep", "1"], {
        io: badCap.io,
        now: () => sameNow,
      }),
    ).toBe(1);
    expect(existsSync(seqA.backupPath)).toBe(true);
    expect(existsSync(seqB.backupPath)).toBe(true);

    // R1e. Two REAL OS CLI processes running concurrently in the same directory (isolated temp build, never touching repo dist/)
    const cacheRoot = join(process.cwd(), "node_modules", ".cache");
    mkdirSync(cacheRoot, { recursive: true });
    const buildDir = mkdtempSync(join(cacheRoot, "ownbrain-p406-r1-cli-"));
    tempDirs.push(buildDir);
    copyFileSync(join(process.cwd(), "package.json"), join(buildDir, "package.json"));
    const tscBin = join(process.cwd(), "node_modules", "typescript", "bin", "tsc");
    execFileSync(
      process.execPath,
      [tscBin, "-p", "tsconfig.build.json", "--outDir", join(buildDir, "dist")],
      { cwd: process.cwd(), stdio: "pipe" },
    );

    const cliEntry = join(buildDir, "dist", "cli", "index.js");
    const procOut = join(dir, "two-os-procs");
    const procPrevA = await createBackup({
      dbPath: dbA,
      outDir: procOut,
      keep: 1,
      now: new Date("2026-12-14T00:00:00.000Z"),
    });
    const procPrevB = await createBackup({
      dbPath: dbB,
      outDir: procOut,
      keep: 1,
      now: new Date("2026-12-14T00:00:01.000Z"),
    });

    const spawnBackup = (targetDb: string) =>
      new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(
          process.execPath,
          [cliEntry, "backup", "--db", targetDb, "--out", procOut, "--keep", "1", "--lang", "en"],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
        });
        child.stderr.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
      });

    const [pA, pB] = await Promise.all([spawnBackup(dbA), spawnBackup(dbB)]);
    expect(pA.code, pA.stderr).toBe(0);
    expect(pB.code, pB.stderr).toBe(0);
    expect(existsSync(procPrevA.backupPath)).toBe(false);
    expect(existsSync(procPrevB.backupPath)).toBe(false);

    const procFiles = readdirSync(procOut)
      .filter((f) => f.startsWith("ownbrain-backup-"))
      .map((f) => join(procOut, f));
    expect(procFiles).toHaveLength(2);
    const procContents = procFiles
      .map((f) => readOwnBrainSqliteReadOnly(f)[0]?.content)
      .sort();
    expect(procContents).toEqual(["sample A", "sample B"]);
  }, 60_000);

  // ---------------------------------------------------------------------------
  // R2 · Adding source for the first time at `finalize` persists require_source_check
  // ---------------------------------------------------------------------------
  it("R2: persists require_source_check when source is introduced for the first time at finalize (SQLite & local D1 via simulated HTTP), keeping lock across reconnects on drift/unreachable/omitted source and allowing valid Q11 endings", async () => {
    const auth = createLocalStdioAuthContext();
    const d1 = await ensureD1();

    const dir = makeTempDir("ownbrain-r2-");
    const dbA = join(dir, "src-a.db");
    const dbB = join(dir, "src-b-drifted.db");

    const aAdapter = new SQLiteAdapter(dbA);
    await aAdapter.init();
    await rememberTool({ adapter: aAdapter, auth }, { content: "sample A", scene: "General" });
    const exp = await exportMemoryTool({ adapter: aAdapter, auth }, { format: "json" });
    await aAdapter.close();

    const bAdapter = new SQLiteAdapter(dbB);
    await bAdapter.init();
    await rememberTool({ adapter: bAdapter, auth }, { content: "sample B", scene: "General" });
    await bAdapter.close();

    const plan = await prepareRestorePlan(JSON.parse(exp.content), { batchSize: 1 });

    // Helper: create a standalone restore session interrupted right after final batch (ready for finalize)
    const seedInterruptedStandalone = async (adapter: StorageAdapter) => {
      const target = createLocalRestoreTransport(adapter, () => new Date());
      await expect(
        runRestoreFlow({
          plan,
          target,
          onBatchApplied: () => {
            throw new Error("interrupt-before-complete");
          },
        }),
      ).rejects.toThrow("interrupt-before-complete");
      const st = await getRestoreStatusTool({ adapter, auth });
      expect(st.active).toBe(true);
      expect(st.session?.require_source_check).toBe(false);
    };

    // R2a. Local SQLite CLI — drifted source -> reopen -> omitted source MUST STAY LOCKED!
    const sqliteTarget = join(dir, "target-sqlite.db");
    {
      const t = new SQLiteAdapter(sqliteTarget);
      await t.init();
      await seedInterruptedStandalone(t);
      await t.close();
    }

    // 1. finalize with drifted source B -> exit 2 AND persists require_source_check = true!
    expect(
      await runRestoreCommand(
        ["finalize", "--db", sqliteTarget, "--source-db", dbB],
        { io: makeCliCapture().io, messages: en, env: {}, now: () => new Date() },
      ),
    ).toBe(2);

    // Reopen connection and verify persisted flag
    {
      const t = new SQLiteAdapter(sqliteTarget);
      await t.init();
      try {
        const st = await getRestoreStatusTool({ adapter: t, auth });
        expect(st.active).toBe(true);
        expect(st.session?.require_source_check).toBe(true);
      } finally {
        await t.close();
      }
    }

    // 2. finalize with NO source and NO --standalone -> MUST STAY LOCKED (exit 2)!
    expect(
      await runRestoreCommand(
        ["finalize", "--db", sqliteTarget],
        { io: makeCliCapture().io, messages: en, env: {}, now: () => new Date() },
      ),
    ).toBe(2);

    // 3. finalize with unreachable source -> MUST STAY LOCKED (exit 2)!
    expect(
      await runRestoreCommand(
        ["finalize", "--db", sqliteTarget, "--source-db", join(dir, "missing.db")],
        { io: makeCliCapture().io, messages: en, env: {}, now: () => new Date() },
      ),
    ).toBe(2);

    // 4. finalize with matching source A -> unlocks cleanly (exit 0, source_verified)!
    const matchCap = makeCliCapture();
    expect(
      await runRestoreCommand(
        ["finalize", "--db", sqliteTarget, "--source-db", dbA],
        { io: matchCap.io, messages: en, env: {}, now: () => new Date() },
      ),
    ).toBe(0);
    expect(matchCap.stdout).toMatch(/verified unchanged/i);

    // R2b. Local SQLite CLI — unreachable source introduced FIRST at finalize also persists require_source_check = true,
    // and valid `--standalone` and `abort --confirm` work!
    const sqliteTargetUnreach = join(dir, "target-sqlite-unreach.db");
    {
      const t = new SQLiteAdapter(sqliteTargetUnreach);
      await t.init();
      await seedInterruptedStandalone(t);
      await t.close();
    }
    expect(
      await runRestoreCommand(
        ["finalize", "--db", sqliteTargetUnreach, "--source-db", join(dir, "missing2.db")],
        { io: makeCliCapture().io, messages: en, env: {}, now: () => new Date() },
      ),
    ).toBe(2);
    // Omitted source MUST stay locked (exit 2)
    expect(
      await runRestoreCommand(
        ["finalize", "--db", sqliteTargetUnreach],
        { io: makeCliCapture().io, messages: en, env: {}, now: () => new Date() },
      ),
    ).toBe(2);
    // Explicit `--standalone` succeeds (exit 0)
    expect(
      await runRestoreCommand(
        ["finalize", "--db", sqliteTargetUnreach, "--standalone"],
        { io: makeCliCapture().io, messages: en, env: {}, now: () => new Date() },
      ),
    ).toBe(0);

    // R2c. Local D1 via simulated HTTP (real Hono REST API backed by isolated D1Adapter!)
    await resetD1(d1);
    const d1Adapter = new D1Adapter(d1);
    await d1Adapter.init();
    const adminTok = await createDeviceToken(
      d1Adapter,
      { name: "r2-d1-admin", allowed_scenes: ["*"], permissions: "admin" },
      { now: new Date("2026-12-16T00:00:00.000Z") },
    );
    await seedInterruptedStandalone(d1Adapter);

    // Wrap Hono app on a fresh D1Adapter per request (simulating stateless Workers requests / reconnects!)
    const d1HttpFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const freshAdapter = new D1Adapter(d1);
      const app = createHttpApp({ adapter: freshAdapter });
      const urlStr = typeof input === "string" ? input : input.toString();
      const parsed = new URL(urlStr);
      return app.request(`http://localhost${parsed.pathname}${parsed.search}`, init);
    }) as typeof fetch;

    // 1. Remote finalize with drifted source B -> exit 2 AND persists require_source_check = true on D1!
    expect(
      await runRestoreCommand(
        [
          "finalize",
          "--url",
          "https://simulated-d1.ownbrain.test",
          "--token",
          adminTok.token,
          "--source-db",
          dbB,
        ],
        {
          io: makeCliCapture().io,
          messages: en,
          env: {},
          now: () => new Date(),
          fetchImpl: d1HttpFetch,
        },
      ),
    ).toBe(2);

    // Fresh D1Adapter confirms persisted require_source_check = true
    const d1Check = await getRestoreStatusTool({ adapter: new D1Adapter(d1), auth });
    expect(d1Check.active).toBe(true);
    expect(d1Check.session?.require_source_check).toBe(true);

    // 2. Remote finalize with NO source and NO --standalone -> MUST STAY LOCKED (exit 2)!
    expect(
      await runRestoreCommand(
        [
          "finalize",
          "--url",
          "https://simulated-d1.ownbrain.test",
          "--token",
          adminTok.token,
        ],
        {
          io: makeCliCapture().io,
          messages: en,
          env: {},
          now: () => new Date(),
          fetchImpl: d1HttpFetch,
        },
      ),
    ).toBe(2);

    // 3. Remote abort --confirm cleans up cleanly (Q11 valid ending)
    expect(
      await runRestoreCommand(
        [
          "abort",
          "--confirm",
          "--url",
          "https://simulated-d1.ownbrain.test",
          "--token",
          adminTok.token,
        ],
        {
          io: makeCliCapture().io,
          messages: en,
          env: {},
          now: () => new Date(),
          fetchImpl: d1HttpFetch,
        },
      ),
    ).toBe(0);
    expect((await getRestoreStatusTool({ adapter: new D1Adapter(d1), auth })).active).toBe(
      false,
    );
  }, 45_000);

  // ---------------------------------------------------------------------------
  // R3 · Stored scope (including null = full store) is immutable & checked BEFORE upgrade
  // ---------------------------------------------------------------------------
  it("R3: preserves full-store scope (null) and rejects scope narrowing before any session mutation on both SQLite and isolated local D1 (late source, initial source, valid scene scope, and full-store drift)", async () => {
    const auth = createLocalStdioAuthContext();
    const d1 = await ensureD1();

    const runR3Backend = async (
      createTarget: () => Promise<{
        open: () => Promise<{ adapter: StorageAdapter; close: () => Promise<void> }>;
      }>,
    ) => {
      const dir = makeTempDir("ownbrain-r3-");
      const srcDb = join(dir, "src.db");
      const src = new SQLiteAdapter(srcDb);
      await src.init();
      await rememberTool({ adapter: src, auth }, { content: "sample A", scene: "General" });
      const exp = await exportMemoryTool({ adapter: src, auth }, { format: "json" });
      // Add an extra record in "Other" so full-store source now differs (2 items vs 1),
      // while scene "General" alone would still match!
      await rememberTool({ adapter: src, auth }, { content: "additional", scene: "Other" });
      await src.close();

      const fullPlan = await prepareRestorePlan(JSON.parse(exp.content), { batchSize: 1 });
      const liveSource = {
        getFingerprint: async (scene?: string) =>
          computeSnapshotFingerprint(readOwnBrainSqliteReadOnly(srcDb, { scene }), scene ?? null),
      };

      // R3a. Standalone full-store session (scope = null, require_source_check = false) interrupted ->
      // resuming with late source AND `--source-scene General` MUST FAIL with RESTORE_SOURCE_SCOPE_MISMATCH
      // AND MUST NOT alter require_source_check or source_scope_scene or unlock!
      const tf1 = await createTarget();
      const c1 = await tf1.open();
      try {
        await expect(
          runRestoreFlow({
            plan: fullPlan,
            target: createLocalRestoreTransport(c1.adapter, () => new Date()),
            onBatchApplied: () => {
              throw new Error("stop-after-chunk");
            },
          }),
        ).rejects.toThrow("stop-after-chunk");
      } finally {
        await c1.close();
      }

      const c2 = await tf1.open();
      try {
        await expect(
          runRestoreFlow({
            plan: fullPlan,
            target: createLocalRestoreTransport(c2.adapter, () => new Date()),
            source: liveSource,
            sourceScopeScene: "General",
          }),
        ).rejects.toMatchObject({
          code: "RESTORE_SOURCE_SCOPE_MISMATCH",
        });

        // Session MUST remain completely untouched: active, require_source_check=false, source_scope_scene=null!
        const stAfterBadScope = await getRestoreStatusTool({ adapter: c2.adapter, auth });
        expect(stAfterBadScope.active).toBe(true);
        expect(stAfterBadScope.session?.require_source_check).toBe(false);
        expect(stAfterBadScope.session?.source_scope_scene).toBeNull();

        // Resuming with matching full-store scope (null) upgrades require_source_check=true AND detects drift in Other!
        const fullDriftRes = await runRestoreFlow({
          plan: fullPlan,
          target: createLocalRestoreTransport(c2.adapter, () => new Date()),
          source: liveSource,
          sourceScopeScene: null,
        });
        expect(fullDriftRes.status).toBe("locked_source_changed");
        const stAfterFull = await getRestoreStatusTool({ adapter: c2.adapter, auth });
        expect(stAfterFull.active).toBe(true);
        expect(stAfterFull.session?.require_source_check).toBe(true);
        expect(stAfterFull.session?.source_scope_scene).toBeNull();
      } finally {
        await c2.close();
      }

      // R3b. Valid scene-scoped session (started with sourceScopeScene = "General") accepts matching
      // case-variant scope ("general") and unlocks cleanly, while rejecting widening to full-store (null)!
      const tf2 = await createTarget();
      const sc1 = await tf2.open();
      try {
        await expect(
          runRestoreFlow({
            plan: fullPlan,
            target: createLocalRestoreTransport(sc1.adapter, () => new Date()),
            sourceScopeScene: "General",
            onBatchApplied: () => {
              throw new Error("stop-scene-chunk");
            },
          }),
        ).rejects.toThrow("stop-scene-chunk");

        // Widening to full-store (null) MUST fail without mutating session!
        await expect(
          runRestoreFlow({
            plan: fullPlan,
            target: createLocalRestoreTransport(sc1.adapter, () => new Date()),
            source: liveSource,
            sourceScopeScene: null,
          }),
        ).rejects.toBeInstanceOf(RestoreConflictError);
        const stStillScene = await getRestoreStatusTool({ adapter: sc1.adapter, auth });
        expect(stStillScene.active).toBe(true);
        expect(stStillScene.session?.require_source_check).toBe(false);
        expect(stStillScene.session?.source_scope_scene).toBe("General");

        // Resuming with matching case-variant scope ("general") succeeds and verifies General cleanly!
        const okScene = await runRestoreFlow({
          plan: fullPlan,
          target: createLocalRestoreTransport(sc1.adapter, () => new Date()),
          source: liveSource,
          sourceScopeScene: "general",
        });
        expect(okScene.status).toBe("completed_source_verified");
      } finally {
        await sc1.close();
      }
    };

    // SQLite backend
    await runR3Backend(async () => {
      const dir = makeTempDir("ownbrain-r3-sqlite-");
      const dbPath = join(dir, "target.db");
      return {
        open: async () => {
          const adapter = new SQLiteAdapter(dbPath);
          await adapter.init();
          return { adapter, close: () => adapter.close() };
        },
      };
    });

    // Isolated local D1 backend
    await runR3Backend(async () => {
      await resetD1(d1);
      const initAdapter = new D1Adapter(d1);
      await initAdapter.init();
      return {
        open: async () => ({
          adapter: new D1Adapter(d1),
          close: async () => {},
        }),
      };
    });

    // R3c. Direct CLI reproduction matching Codex's `scope-sqlite.mjs`
    const cliDir = makeTempDir("ownbrain-r3-cli-");
    const cliSrcDb = join(cliDir, "A.db");
    const cliTargetDb = join(cliDir, "T.db");
    const cliFile = join(cliDir, "export.json");
    const s = new SQLiteAdapter(cliSrcDb);
    await s.init();
    await rememberTool({ adapter: s, auth }, { content: "sample A", scene: "General" });
    const exp = await exportMemoryTool({ adapter: s, auth }, { format: "json" });
    writeFileSync(cliFile, exp.content, "utf8");
    await rememberTool({ adapter: s, auth }, { content: "additional", scene: "Other" });
    await s.close();

    const t = new SQLiteAdapter(cliTargetDb);
    await t.init();
    const p = await prepareRestorePlan(JSON.parse(exp.content), { batchSize: 1 });
    await expect(
      runRestoreFlow({
        plan: p,
        target: createLocalRestoreTransport(t, () => new Date()),
        onBatchApplied: () => {
          throw new Error("interrupt");
        },
      }),
    ).rejects.toThrow("interrupt");
    await t.close();

    const cliCap = makeCliCapture();
    const cliCode = await runRestoreCommand(
      [cliFile, "--db", cliTargetDb, "--source-db", cliSrcDb, "--source-scene", "General"],
      { io: cliCap.io, messages: en, env: {}, now: () => new Date() },
    );
    expect(cliCode).toBe(1);
    const tCheck = new SQLiteAdapter(cliTargetDb);
    await tCheck.init();
    const stCli = await getRestoreStatusTool({ adapter: tCheck, auth });
    expect(stCli.active).toBe(true);
    expect(stCli.session?.source_scope_scene).toBeNull();
    expect(stCli.session?.require_source_check).toBe(false);
    await tCheck.close();
  }, 45_000);
});
