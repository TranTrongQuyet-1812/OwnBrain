import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { getPlatformProxy, type PlatformProxy } from "wrangler";
import { D1Adapter, type D1DatabaseLike } from "../src/adapters/d1.js";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { createBackup } from "../src/cli/backup.js";
import { runCli } from "../src/cli/index.js";
import { runRestoreCommand } from "../src/cli/restore.js";
import { en } from "../src/i18n/en.js";
import {
  abortRestoreTool,
  applyRestoreChunkTool,
  completeRestoreTool,
  computeContentHash,
  createDeviceToken,
  createLocalStdioAuthContext,
  DuplicateMemoryError,
  exportMemoryTool,
  getRestoreStatusTool,
  listMemoriesTool,
  normalizeForSearch,
  prepareRestorePlan,
  rememberTool,
  runRestoreFlow,
  startRestoreTool,
  updateMemoryTool,
  verifyRestoreTool,
  type RestoreTargetTransport,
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

function readSqliteSchema(dbPath: string): Array<{ type: string; name: string }> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
      )
      .all() as Array<{ type: string; name: string }>;
  } finally {
    db.close();
  }
}

function createForeignSqliteDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY, note TEXT);");
    db.prepare("INSERT INTO unrelated (note) VALUES (?)").run("foreign-app-data");
  } finally {
    db.close();
  }
}

/**
 * Deterministic barrier for concurrent `updateMemoryTool` calls: waits until BOTH
 * clients finish pre-write checks (`findMemoryByHash`), then releases `firstWinner`
 * into `updateMemory` first and the loser second.
 */
function wrapUpdateBarrier(
  adapterA: StorageAdapter,
  adapterB: StorageAdapter,
  firstWinner: 0 | 1,
): { wrappedA: StorageAdapter; wrappedB: StorageAdapter } {
  let arrived = 0;
  let releaseBoth!: () => void;
  const bothReady = new Promise<void>((resolve) => {
    releaseBoth = resolve;
  });
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });

  const makeProxy = (targetAdapter: StorageAdapter, idx: 0 | 1): StorageAdapter =>
    new Proxy(targetAdapter, {
      get(target, prop, receiver) {
        if (prop === "updateMemory") {
          return async (...args: Parameters<StorageAdapter["updateMemory"]>) => {
            arrived += 1;
            if (arrived === 2) {
              releaseBoth();
            }
            await bothReady;
            if (idx !== firstWinner) {
              await secondGate;
            }
            try {
              return await target.updateMemory(...args);
            } finally {
              if (idx === firstWinner) {
                releaseSecond();
              }
            }
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

  return {
    wrappedA: makeProxy(adapterA, 0),
    wrappedB: makeProxy(adapterB, 1),
  };
}

describe("P4-06 — Concurrent scene move, backup integrity, restore target isolation, resume source lock, remote completion verification, and SQLite write busy retry", () => {
  const tempDirs: string[] = [];
  let d1TempDir: string | undefined;
  let proxy: PlatformProxy<IsolatedD1Env> | undefined;

  function makeTempDir(prefix = "ownbrain-p406-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function ensureD1(): Promise<D1DatabaseLike> {
    if (!proxy) {
      d1TempDir = mkdtempSync(join(tmpdir(), "ownbrain-p406-d1-"));
      const configPath = join(d1TempDir, "wrangler.toml");
      writeFileSync(
        configPath,
        [
          'name = "ownbrain-p406-d1-test"',
          'compatibility_date = "2026-10-05"',
          "",
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "ownbrain-p406-d1"',
          'database_id = "00000000-0000-0000-0000-000000000016"',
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
  // ITEM 1 · Astra 1 · Concurrent scene move to case-variant scenes (Work vs work)
  // ---------------------------------------------------------------------------
  it("Item 1 (Astra 1): rejects concurrent scene move of identical content to 'Work' vs 'work' inside write tx (both orders, SQLite single/dual connection & local D1), keeps export restorable, and allows genuinely distinct scenes", async () => {
    const auth = createLocalStdioAuthContext();
    const d1 = await ensureD1();

    const runScenario = async (
      createPair: () => Promise<{
        adapterA: StorageAdapter;
        adapterB: StorageAdapter;
        reopen: () => Promise<{ adapter: StorageAdapter; close: () => Promise<void> }>;
        close: () => Promise<void>;
      }>,
    ) => {
      for (const winnerIdx of [0, 1] as const) {
        const pair = await createPair();
        try {
          const sharedContent = `Shared content moved to Work/work order-${winnerIdx}`;
          // Also create a superseded ancestor so Restore verifies full history parity
          const oldAnc = await rememberTool(
            { adapter: pair.adapterA, auth },
            { content: `Old ancestor order-${winnerIdx}`, scene: "SceneA" },
          );
          const recA = await rememberTool(
            { adapter: pair.adapterA, auth },
            {
              content: sharedContent,
              scene: "SceneA",
              supersedes: oldAnc.id,
            },
          );
          const recB = await rememberTool(
            { adapter: pair.adapterA, auth },
            { content: sharedContent, scene: "SceneB" },
          );

          const { wrappedA, wrappedB } = wrapUpdateBarrier(
            pair.adapterA,
            pair.adapterB,
            winnerIdx,
          );

          // Move BOTH records concurrently (scene-only change: content is NOT passed!)
          const results = await Promise.allSettled([
            updateMemoryTool(
              { adapter: wrappedA, auth },
              { id: recA.id, scene: "Work" },
            ),
            updateMemoryTool(
              { adapter: wrappedB, auth },
              { id: recB.id, scene: "work" },
            ),
          ]);

          const fulfilled = results.filter((r) => r.status === "fulfilled");
          const rejected = results.filter((r) => r.status === "rejected");
          expect(fulfilled).toHaveLength(1);
          expect(rejected).toHaveLength(1);
          expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
            DuplicateMemoryError,
          );

          // Reopen storage independently, verify winner & untouched loser, export JSON, and Restore to empty store!
          const reopened = await pair.reopen();
          try {
            const workList = await listMemoriesTool(
              { adapter: reopened.adapter, auth },
              { scene: "work", include_superseded: true },
            );
            expect(workList.items).toHaveLength(1);

            const recAAfter = await reopened.adapter.getMemoryById(recA.id);
            const recBAfter = await reopened.adapter.getMemoryById(recB.id);
            if (winnerIdx === 0) {
              expect(recAAfter?.scene).toBe("Work");
              expect(recBAfter?.scene).toBe("SceneB");
            } else {
              expect(recBAfter?.scene).toBe("work");
              expect(recAAfter?.scene).toBe("SceneA");
            }

            // Export JSON & Restore into a brand-new empty SQLite store -> MUST succeed cleanly with identical content/count/history!
            const exported = await exportMemoryTool(
              { adapter: reopened.adapter, auth },
              { format: "json" },
            );
            const plan = await prepareRestorePlan(JSON.parse(exported.content));

            const emptyDir = makeTempDir("ownbrain-p406-restore-check-");
            const emptyTarget = new SQLiteAdapter(join(emptyDir, "empty.db"));
            await emptyTarget.init();
            try {
              const flow = await runRestoreFlow({
                plan,
                target: createLocalRestoreTransport(emptyTarget, () => new Date()),
                allowStandaloneUnlock: true,
              });
              expect(flow.status).toBe("completed_standalone");

              const srcAll = await listMemoriesTool(
                { adapter: reopened.adapter, auth },
                { include_superseded: true, limit: 100 },
              );
              const dstAll = await listMemoriesTool(
                { adapter: emptyTarget, auth },
                { include_superseded: true, limit: 100 },
              );
              expect(dstAll.total).toBe(srcAll.total);
              expect(
                dstAll.items.map((m) => `${m.scene}|${m.content}`).sort(),
              ).toEqual(
                srcAll.items.map((m) => `${m.scene}|${m.content}`).sort(),
              );
              // History link oldAnc -> recA preserved!
              const dstAnc = dstAll.items.find(
                (m) => m.content === `Old ancestor order-${winnerIdx}`,
              );
              const dstRecA = dstAll.items.find(
                (m) => m.content === sharedContent && m.scene === recAAfter!.scene,
              );
              expect(dstAnc?.superseded_by).toBe(dstRecA?.id);
            } finally {
              await emptyTarget.close();
            }

            // Control: moving same content to two genuinely DIFFERENT scenes MUST still succeed
            const distinctA = await rememberTool(
              { adapter: reopened.adapter, auth },
              { content: `Distinct scene content ${winnerIdx}`, scene: "Origin1" },
            );
            const distinctB = await rememberTool(
              { adapter: reopened.adapter, auth },
              { content: `Distinct scene content ${winnerIdx}`, scene: "Origin2" },
            );
            const moved1 = await updateMemoryTool(
              { adapter: reopened.adapter, auth },
              { id: distinctA.id, scene: "Engineering" },
            );
            const moved2 = await updateMemoryTool(
              { adapter: reopened.adapter, auth },
              { id: distinctB.id, scene: "Personal" },
            );
            expect(moved1.memory.scene).toBe("Engineering");
            expect(moved2.memory.scene).toBe("Personal");
          } finally {
            await reopened.close();
          }
        } finally {
          await pair.close();
        }
      }
    };

    // 1a. SQLite single shared connection
    await runScenario(async () => {
      const dir = makeTempDir("ownbrain-p406-item1-sqlite1-");
      const dbPath = join(dir, "brain.db");
      const adapter = new SQLiteAdapter(dbPath);
      await adapter.init();
      return {
        adapterA: adapter,
        adapterB: adapter,
        reopen: async () => {
          const fresh = new SQLiteAdapter(dbPath);
          await fresh.init();
          return { adapter: fresh, close: () => fresh.close() };
        },
        close: () => adapter.close(),
      };
    });

    // 1b. SQLite TWO SEPARATE connections to the same file
    await runScenario(async () => {
      const dir = makeTempDir("ownbrain-p406-item1-sqlite2-");
      const dbPath = join(dir, "brain.db");
      const adapterA = new SQLiteAdapter(dbPath);
      const adapterB = new SQLiteAdapter(dbPath);
      await adapterA.init();
      await adapterB.init();
      return {
        adapterA,
        adapterB,
        reopen: async () => {
          const fresh = new SQLiteAdapter(dbPath);
          await fresh.init();
          return { adapter: fresh, close: () => fresh.close() };
        },
        close: async () => {
          await adapterA.close();
          await adapterB.close();
        },
      };
    });

    // 1c. Local Cloudflare D1 (isolated temp state)
    await runScenario(async () => {
      await resetD1(d1);
      const adapter = new D1Adapter(d1);
      await adapter.init();
      return {
        adapterA: adapter,
        adapterB: adapter,
        reopen: async () => {
          const fresh = new D1Adapter(d1);
          return { adapter: fresh, close: async () => {} };
        },
        close: async () => {},
      };
    });
  }, 45_000);

  // ---------------------------------------------------------------------------
  // ITEM 2 · Astra 4 · Backup source/staged verification & multi-DB isolation
  // ---------------------------------------------------------------------------
  it("Item 2 (Astra 4): rejects 0-byte and foreign SQLite sources in CLI & scripts/backup.sh preserving good backups under --keep 1, allows empty OwnBrain DB & WAL writers, and isolates two DBs sharing one backup directory", async () => {
    const dir = makeTempDir("ownbrain-p406-item2-");
    const auth = createLocalStdioAuthContext();
    const goodDb = join(dir, "good.db");
    const emptyOwnBrainDb = join(dir, "empty-ownbrain.db");
    const storeBDb = join(dir, "store-b.db");
    const zeroByteFile = join(dir, "empty-zero.db");
    const foreignDb = join(dir, "foreign.db");
    const sharedBackupDir = join(dir, "shared-backups");

    // Seed good OwnBrain DB
    const goodAdapter = new SQLiteAdapter(goodDb);
    await goodAdapter.init();
    const goodMem = await rememberTool(
      { adapter: goodAdapter, auth },
      { content: "Critical memory that backup must preserve", scene: "Ops" },
    );
    await goodAdapter.close();

    // Seed empty valid OwnBrain DB (0 memories)
    const emptyAdapter = new SQLiteAdapter(emptyOwnBrainDb);
    await emptyAdapter.init();
    await emptyAdapter.close();

    // Seed Store B (second distinct OwnBrain DB sharing the same backup dir)
    const storeBAdapter = new SQLiteAdapter(storeBDb);
    await storeBAdapter.init();
    const storeBMem = await rememberTool(
      { adapter: storeBAdapter, auth },
      { content: "Store B independent memory", scene: "Beta" },
    );
    await storeBAdapter.close();

    // Create 0-byte file and foreign SQLite DB
    writeFileSync(zeroByteFile, Buffer.alloc(0));
    createForeignSqliteDb(foreignDb);

    // Take 1 good backup of goodDb into sharedBackupDir
    const goodBackup = await createBackup({
      dbPath: goodDb,
      outDir: sharedBackupDir,
      keep: 1,
      now: new Date("2026-12-16T01:00:00.000Z"),
    });
    expect(existsSync(goodBackup.backupPath)).toBe(true);
    const goodBackupBytesBefore = readFileSync(goodBackup.backupPath);

    // 2a. Repeated CLI attempts with 0-byte source & foreign SQLite source under --keep 1 MUST fail and preserve goodBackup!
    for (let attempt = 1; attempt <= 2; attempt++) {
      const zeroCap = makeCliCapture();
      const zeroCode = await runCli(
        ["backup", "--db", zeroByteFile, "--out", sharedBackupDir, "--keep", "1"],
        {
          io: zeroCap.io,
          now: () => new Date(`2026-12-16T02:0${attempt}:00.000Z`),
        },
      );
      expect(zeroCode).toBe(1);
      expect(zeroCap.stderr.length).toBeGreaterThan(0);

      const foreignCap = makeCliCapture();
      const foreignCode = await runCli(
        ["backup", "--db", foreignDb, "--out", sharedBackupDir, "--keep", "1"],
        {
          io: foreignCap.io,
          now: () => new Date(`2026-12-16T03:0${attempt}:00.000Z`),
        },
      );
      expect(foreignCode).toBe(1);
      expect(foreignCap.stderr.length).toBeGreaterThan(0);
    }

    // Good backup MUST still exist with identical bytes and readable data!
    expect(existsSync(goodBackup.backupPath)).toBe(true);
    expect(readFileSync(goodBackup.backupPath).equals(goodBackupBytesBefore)).toBe(
      true,
    );
    expect(
      readdirSync(sharedBackupDir).filter((f) => f.startsWith("ownbrain-backup-")),
    ).toEqual([basename(goodBackup.backupPath)]);

    // 2b. Valid empty OwnBrain DB (0 memories) MUST succeed and be readable
    const emptyOut = join(dir, "empty-ownbrain-backups");
    const emptyCap = makeCliCapture();
    const emptyCode = await runCli(
      ["backup", "--db", emptyOwnBrainDb, "--out", emptyOut, "--keep", "1"],
      { io: emptyCap.io, now: () => new Date("2026-12-16T04:00:00.000Z") },
    );
    expect(emptyCode).toBe(0);
    const emptyBakFiles = readdirSync(emptyOut).filter((f) =>
      f.startsWith("ownbrain-backup-"),
    );
    expect(emptyBakFiles).toHaveLength(1);
    const verifyEmpty = new SQLiteAdapter(join(emptyOut, emptyBakFiles[0]!));
    await verifyEmpty.init();
    expect(
      (await verifyEmpty.listMemories({ allowedScenes: ["*"], limit: 10, offset: 0 }))
        .total,
    ).toBe(0);
    await verifyEmpty.close();

    // 2c. Active WAL writer on goodDb while backup runs -> readable & consistent
    const walLive = new SQLiteAdapter(goodDb);
    await walLive.init();
    try {
      const walMem = await rememberTool(
        { adapter: walLive, auth },
        { content: "Written while WAL open during backup", scene: "Ops" },
      );
      const walOut = join(dir, "wal-backups");
      const walBak = await createBackup({
        dbPath: goodDb,
        outDir: walOut,
        keep: 1,
        now: new Date("2026-12-16T05:00:00.000Z"),
      });
      const checkWal = new SQLiteAdapter(walBak.backupPath);
      await checkWal.init();
      expect((await checkWal.getMemoryById(walMem.id))?.content).toBe(
        "Written while WAL open during backup",
      );
      await checkWal.close();
    } finally {
      await walLive.close();
    }

    // 2d. Two DIFFERENT OwnBrain DBs sharing the SAME backup directory with keep=1:
    // Backing up Store B twice MUST rotate only Store B's backups and NEVER delete goodDb's backup!
    const bFirst = await createBackup({
      dbPath: storeBDb,
      outDir: sharedBackupDir,
      keep: 1,
      now: new Date("2026-12-16T06:00:00.000Z"),
    });
    expect(bFirst.prunedCount).toBe(0);
    expect(existsSync(goodBackup.backupPath)).toBe(true);
    expect(existsSync(bFirst.backupPath)).toBe(true);

    const bSecond = await createBackup({
      dbPath: storeBDb,
      outDir: sharedBackupDir,
      keep: 1,
      now: new Date("2026-12-16T06:01:00.000Z"),
    });
    expect(bSecond.prunedCount).toBe(1);
    expect(existsSync(bFirst.backupPath)).toBe(false);
    expect(existsSync(bSecond.backupPath)).toBe(true);
    // Store A's backup MUST STILL EXIST and remain readable!
    expect(existsSync(goodBackup.backupPath)).toBe(true);

    const checkGood = new SQLiteAdapter(goodBackup.backupPath);
    await checkGood.init();
    expect((await checkGood.getMemoryById(goodMem.id))?.content).toBe(
      "Critical memory that backup must preserve",
    );
    await checkGood.close();

    const checkB = new SQLiteAdapter(bSecond.backupPath);
    await checkB.init();
    expect((await checkB.getMemoryById(storeBMem.id))?.content).toBe(
      "Store B independent memory",
    );
    await checkB.close();

    // 2e. Test real `scripts/backup.sh` in an isolated temp repo copy with its own fresh build (never touching repo `dist/`)
    const shBin =
      process.platform === "win32"
        ? existsSync("C:\\Program Files\\Git\\bin\\sh.exe")
          ? "C:\\Program Files\\Git\\bin\\sh.exe"
          : "sh"
        : "sh";
    const shProbe = spawnSync(shBin, ["-c", "echo ok"], { encoding: "utf8" });
    if (shProbe.status === 0) {
      const cacheRoot = join(process.cwd(), "node_modules", ".cache");
      mkdirSync(cacheRoot, { recursive: true });
      const shRepo = mkdtempSync(join(cacheRoot, "ownbrain-p406-backupsh-"));
      tempDirs.push(shRepo);
      mkdirSync(join(shRepo, "scripts"), { recursive: true });
      copyFileSync(
        join(process.cwd(), "package.json"),
        join(shRepo, "package.json"),
      );
      copyFileSync(
        join(process.cwd(), "scripts", "backup.sh"),
        join(shRepo, "scripts", "backup.sh"),
      );
      const tscBin = join(
        process.cwd(),
        "node_modules",
        "typescript",
        "bin",
        "tsc",
      );
      execFileSync(
        process.execPath,
        [tscBin, "-p", "tsconfig.build.json", "--outDir", join(shRepo, "dist")],
        { cwd: process.cwd(), stdio: "pipe" },
      );

      const shBackupDir = join(dir, "sh-backups");
      const shOk = spawnSync(shBin, [join(shRepo, "scripts", "backup.sh")], {
        env: {
          ...process.env,
          OWNBRAIN_DB_PATH: goodDb,
          BACKUP_DIR: shBackupDir,
          KEEP: "1",
        },
        encoding: "utf8",
      });
      expect(shOk.status, `backup.sh stderr: ${shOk.stderr}`).toBe(0);
      const shGoodFiles = readdirSync(shBackupDir).filter((f) =>
        f.startsWith("ownbrain-backup-"),
      );
      expect(shGoodFiles).toHaveLength(1);
      const shGoodPath = join(shBackupDir, shGoodFiles[0]!);
      const shGoodBytes = readFileSync(shGoodPath);

      // Run scripts/backup.sh with 0-byte source & foreign SQLite source -> MUST exit non-zero & keep shGoodPath!
      for (const badPath of [zeroByteFile, foreignDb]) {
        const shBad = spawnSync(shBin, [join(shRepo, "scripts", "backup.sh")], {
          env: {
            ...process.env,
            OWNBRAIN_DB_PATH: badPath,
            BACKUP_DIR: shBackupDir,
            KEEP: "1",
          },
          encoding: "utf8",
        });
        expect(shBad.status).not.toBe(0);
        expect(existsSync(shGoodPath)).toBe(true);
        expect(readFileSync(shGoodPath).equals(shGoodBytes)).toBe(true);
      }
    }
  }, 60_000);

  // ---------------------------------------------------------------------------
  // ITEM 3 · Astra 5 · Refuse same source/target & foreign target before write
  // ---------------------------------------------------------------------------
  it("Item 3 (Astra 5): refuses restore when source and target resolve to the same file (default path, OWNBRAIN_DB_PATH, --db, relative path, hardlink/alias) or target has foreign schema, preserving bytes & schema, while valid two-file restore succeeds", async () => {
    const dir = makeTempDir("ownbrain-p406-item3-");
    const auth = createLocalStdioAuthContext();

    // Prepare a real export JSON from a valid OwnBrain DB
    const realSrcDb = join(dir, "real-source.db");
    const exportPath = join(dir, "export.json");
    const srcAdapter = new SQLiteAdapter(realSrcDb);
    await srcAdapter.init();
    await rememberTool(
      { adapter: srcAdapter, auth },
      { content: "Valid export record for Item 3", scene: "Ops" },
    );
    await srcAdapter.close();
    expect(
      await runCli(["export", "--db", realSrcDb, "--out", exportPath], {
        io: makeCliCapture().io,
      }),
    ).toBe(0);

    // Prepare a foreign SQLite DB (only table `unrelated`) and record exact bytes & schema
    const foreignDb = join(dir, "foreign-same.db");
    createForeignSqliteDb(foreignDb);
    const foreignBytesBefore = readFileSync(foreignDb);
    const foreignSchemaBefore = readSqliteSchema(foreignDb);

    // Hardlink alias pointing to the exact same inode as `foreignDb`
    const aliasDb = join(dir, "foreign-alias.db");
    linkSync(foreignDb, aliasDb);

    const sameFileCases: Array<{
      label: string;
      argv: string[];
      env?: Record<string, string | undefined>;
      defaultDbPath?: string;
    }> = [
      {
        label: "OWNBRAIN_DB_PATH matches --source-db",
        argv: ["restore", exportPath, "--source-db", foreignDb],
        env: { OWNBRAIN_DB_PATH: foreignDb },
      },
      {
        label: "defaultDbPath matches --source-db",
        argv: ["restore", exportPath, "--source-db", foreignDb],
        defaultDbPath: foreignDb,
      },
      {
        label: "explicit --db matches --source-db",
        argv: ["restore", exportPath, "--db", foreignDb, "--source-db", foreignDb],
      },
      {
        label: "relative --db matches absolute --source-db",
        argv: [
          "restore",
          exportPath,
          "--db",
          relative(process.cwd(), foreignDb),
          "--source-db",
          foreignDb,
        ],
      },
      {
        label: "hardlink alias --db matches --source-db",
        argv: ["restore", exportPath, "--db", aliasDb, "--source-db", foreignDb],
      },
      {
        label: "finalize OWNBRAIN_DB_PATH matches --source-db",
        argv: ["restore", "finalize", "--source-db", foreignDb],
        env: { OWNBRAIN_DB_PATH: foreignDb },
      },
    ];

    for (const tc of sameFileCases) {
      const cap = makeCliCapture();
      const code = tc.defaultDbPath
        ? await runRestoreCommand(tc.argv.slice(1), {
            io: cap.io,
            messages: en,
            env: tc.env ?? {},
            now: () => new Date(),
            defaultDbPath: tc.defaultDbPath,
          })
        : await runCli(tc.argv, {
            io: cap.io,
            env: tc.env ?? {},
          });
      expect(code, `Expected failure for case: ${tc.label}`).toBe(1);
      expect(
        readFileSync(foreignDb).equals(foreignBytesBefore),
        `File bytes mutated on case: ${tc.label}`,
      ).toBe(true);
      expect(
        readSqliteSchema(foreignDb),
        `Schema mutated on case: ${tc.label}`,
      ).toEqual(foreignSchemaBefore);
    }

    // Separate target DB with foreign schema (NOT same as source!) MUST ALSO be refused without mutating a single byte!
    const foreignTargetOnly = join(dir, "foreign-target-only.db");
    createForeignSqliteDb(foreignTargetOnly);
    const foreignTargetBytes = readFileSync(foreignTargetOnly);
    const foreignTargetSchema = readSqliteSchema(foreignTargetOnly);

    const foreignTargetCap = makeCliCapture();
    const foreignTargetCode = await runCli(
      ["restore", exportPath, "--db", foreignTargetOnly, "--source-db", realSrcDb],
      { io: foreignTargetCap.io },
    );
    expect(foreignTargetCode).toBe(1);
    expect(readFileSync(foreignTargetOnly).equals(foreignTargetBytes)).toBe(true);
    expect(readSqliteSchema(foreignTargetOnly)).toEqual(foreignTargetSchema);

    // Valid two-file restore MUST still succeed cleanly!
    const cleanTargetDb = join(dir, "clean-target.db");
    const okCap = makeCliCapture();
    const okCode = await runCli(
      ["restore", exportPath, "--db", cleanTargetDb, "--source-db", realSrcDb],
      { io: okCap.io },
    );
    expect(okCode).toBe(0);
    const checkTarget = new SQLiteAdapter(cleanTargetDb);
    await checkTarget.init();
    const restoredList = await listMemoriesTool(
      { adapter: checkTarget, auth },
      { include_superseded: true },
    );
    expect(restoredList.total).toBe(1);
    expect(restoredList.items[0]?.content).toBe("Valid export record for Item 3");
    await checkTarget.close();
  }, 30_000);

  // ---------------------------------------------------------------------------
  // ITEM 4 · Astra 6 & Neon 3 · Resume upgraded source check + manifest hash display
  // ---------------------------------------------------------------------------
  it("Item 4 (Astra 6 & Neon 3): persists require_source_check when added on resume across reconnects (SQLite & local D1), keeps lock on missing/drifted/unreachable source, and displays authoritative session manifest hash on timestamp-less resume", async () => {
    const auth = createLocalStdioAuthContext();
    const d1 = await ensureD1();

    // 4a. Astra 6 on BOTH SQLite (reopened) and local D1 (reopened)
    const runAstra6Backend = async (
      createTarget: () => Promise<{
        open: () => Promise<{ adapter: StorageAdapter; close: () => Promise<void> }>;
      }>,
    ) => {
      const dir = makeTempDir("ownbrain-p406-item4a-");
      const srcDb = join(dir, "src.db");
      const src = new SQLiteAdapter(srcDb);
      await src.init();
      try {
      await rememberTool(
        { adapter: src, auth },
        { content: "Item4 record 1", scene: "OwnBrain" },
      );
      await rememberTool(
        { adapter: src, auth },
        { content: "Item4 record 2", scene: "OwnBrain" },
      );
      const exp = await exportMemoryTool({ adapter: src, auth }, { format: "json" });
      const plan = await prepareRestorePlan(JSON.parse(exp.content), { batchSize: 1 });
      expect(plan.batches.length).toBe(2);

      // Mutate source A so source check will detect drift
      await rememberTool(
        { adapter: src, auth },
        { content: "Item4 drift after export", scene: "OwnBrain" },
      );
      const driftedSourceFp = async () => {
        const list = await src.listMemories({
          allowedScenes: ["*"],
          includeSuperseded: true,
          limit: 100,
          offset: 0,
        });
        const { computeSnapshotFingerprint } = await import("../src/core/index.js");
        return computeSnapshotFingerprint(list.items, null);
      };

      const targetFactory = await createTarget();

      // Step 1: Start restore WITHOUT source check and interrupt after batch 0
      const conn1 = await targetFactory.open();
      try {
        await expect(
          runRestoreFlow({
            plan,
            target: createLocalRestoreTransport(conn1.adapter, () => new Date()),
            onBatchApplied: (idx) => {
              if (idx === 0) throw new Error("Simulated crash after batch 0");
            },
          }),
        ).rejects.toThrow("Simulated crash after batch 0");
        const st1 = await getRestoreStatusTool({ adapter: conn1.adapter, auth });
        expect(st1.active).toBe(true);
        expect(st1.session?.require_source_check).toBe(false);
      } finally {
        await conn1.close();
      }

      // Step 2: Reopen & resume WITH drifted source check -> MUST stay locked AND persist require_source_check = true!
      const conn2 = await targetFactory.open();
      try {
        const res2 = await runRestoreFlow({
          plan,
          target: createLocalRestoreTransport(conn2.adapter, () => new Date()),
          source: { getFingerprint: driftedSourceFp },
        });
        expect(res2.status).toBe("locked_source_changed");
      } finally {
        await conn2.close();
      }

      // Step 3: Reopen connection -> persisted session MUST have require_source_check = true!
      const conn3 = await targetFactory.open();
      try {
        const st3 = await getRestoreStatusTool({ adapter: conn3.adapter, auth });
        expect(st3.active).toBe(true);
        expect(st3.session?.require_source_check).toBe(true);

        // Resuming WITHOUT source and WITHOUT allowStandaloneUnlock MUST stay LOCKED!
        const resNoSrc = await runRestoreFlow({
          plan,
          target: createLocalRestoreTransport(conn3.adapter, () => new Date()),
        });
        expect(resNoSrc.status).toBe("locked_source_required");

        // Resuming WITH unreachable source MUST stay LOCKED!
        const resUnreach = await runRestoreFlow({
          plan,
          target: createLocalRestoreTransport(conn3.adapter, () => new Date()),
          source: {
            getFingerprint: async () => {
              throw new Error("Source store offline");
            },
          },
        });
        expect(resUnreach.status).toBe("locked_source_unreachable");

        // Calling completeRestoreTool WITHOUT source_verified and WITHOUT standalone MUST fail!
        await expect(
          completeRestoreTool(
            { adapter: conn3.adapter, auth },
            { session_id: st3.session!.id },
          ),
        ).rejects.toThrow(/requires verifying the source store/i);

        // Session MUST STILL be active/locked
        const stStillLocked = await getRestoreStatusTool({
          adapter: conn3.adapter,
          auth,
        });
        expect(stStillLocked.active).toBe(true);

        // Valid Q11 ending: explicit standalone unlock works cleanly!
        const done = await completeRestoreTool(
          { adapter: conn3.adapter, auth },
          { session_id: st3.session!.id, standalone: true },
        );
        expect(done.completed).toBe(true);
        expect(done.mode).toBe("standalone");
      } finally {
        await conn3.close();
      }
      } finally {
        await src.close();
      }
    };

    // SQLite backend
    await runAstra6Backend(async () => {
      const dir = makeTempDir("ownbrain-p406-item4a-sqlite-");
      const dbPath = join(dir, "target.db");
      return {
        open: async () => {
          const adapter = new SQLiteAdapter(dbPath);
          await adapter.init();
          return { adapter, close: () => adapter.close() };
        },
      };
    });

    // Local D1 backend
    await runAstra6Backend(async () => {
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

    // 4b. CLI `finalize` without `--source-db` / `--standalone` MUST stay locked (exit 2) after upgraded resume!
    const cliDir = makeTempDir("ownbrain-p406-item4b-cli-");
    const cliSrcDb = join(cliDir, "src.db");
    const cliTargetDb = join(cliDir, "target.db");
    const cliExportPath = join(cliDir, "export.json");
    const cliSrc = new SQLiteAdapter(cliSrcDb);
    await cliSrc.init();
    await rememberTool({ adapter: cliSrc, auth }, { content: "CLI A4-1", scene: "Ops" });
    await rememberTool({ adapter: cliSrc, auth }, { content: "CLI A4-2", scene: "Ops" });
    expect(
      await runCli(["export", "--db", cliSrcDb, "--out", cliExportPath], {
        io: makeCliCapture().io,
      }),
    ).toBe(0);
    await rememberTool({ adapter: cliSrc, auth }, { content: "CLI A4 drift", scene: "Ops" });
    await cliSrc.close();

    // Start standalone via core, interrupt after batch 0
    const tInit = new SQLiteAdapter(cliTargetDb);
    await tInit.init();
    const cliPlan = await prepareRestorePlan(
      JSON.parse(readFileSync(cliExportPath, "utf8")),
      { batchSize: 1 },
    );
    await expect(
      runRestoreFlow({
        plan: cliPlan,
        target: createLocalRestoreTransport(tInit, () => new Date()),
        onBatchApplied: (idx) => {
          if (idx === 0) throw new Error("stop after batch 0");
        },
      }),
    ).rejects.toThrow("stop after batch 0");
    await tInit.close();

    // Resume via CLI WITH drifted `--source-db` -> exit 2 (locked)
    expect(
      await runCli(
        ["restore", cliExportPath, "--db", cliTargetDb, "--source-db", cliSrcDb],
        { io: makeCliCapture().io },
      ),
    ).toBe(2);

    // Now run CLI `finalize` WITHOUT `--source-db` and WITHOUT `--standalone` -> MUST STAY LOCKED (exit 2)!
    const finNoSrcCap = makeCliCapture();
    expect(
      await runCli(["restore", "finalize", "--db", cliTargetDb], {
        io: finNoSrcCap.io,
      }),
    ).toBe(2);

    // Run CLI `finalize` with unreachable missing `--source-db` -> MUST STAY LOCKED (exit 2)!
    expect(
      await runCli(
        [
          "restore",
          "finalize",
          "--db",
          cliTargetDb,
          "--source-db",
          join(cliDir, "does-not-exist.db"),
        ],
        { io: makeCliCapture().io },
      ),
    ).toBe(2);

    // Verify target is STILL locked, then test valid `abort --confirm`
    const tVerify = new SQLiteAdapter(cliTargetDb);
    await tVerify.init();
    expect((await getRestoreStatusTool({ adapter: tVerify, auth })).active).toBe(true);
    await tVerify.close();

    expect(
      await runCli(["restore", "abort", "--confirm", "--db", cliTargetDb], {
        io: makeCliCapture().io,
      }),
    ).toBe(0);

    // 4c. Neon 3: Timestamp-less JSON resumed at a DIFFERENT wall-clock time displays authoritative session manifest hash!
    const n3Dir = makeTempDir("ownbrain-p406-neon3-");
    const n3TargetDb = join(n3Dir, "target.db");
    const n3DriftedSrcDb = join(n3Dir, "drifted-src.db");
    const n3NoTsFile = join(n3Dir, "no-ts.json");

    writeFileSync(
      n3NoTsFile,
      JSON.stringify({
        version: 1,
        memories: [
          { content: "No-ts record 1", type: "fact", scene: "General", priority: 80 },
          { content: "No-ts record 2", type: "fact", scene: "General", priority: 85 },
        ],
      }),
      "utf8",
    );

    const driftedSrc = new SQLiteAdapter(n3DriftedSrcDb);
    await driftedSrc.init();
    await rememberTool(
      { adapter: driftedSrc, auth },
      { content: "Completely different source content", scene: "General" },
    );
    await driftedSrc.close();

    const t1 = new Date("2026-12-16T08:00:00.000Z");
    const t2 = new Date("2026-12-16T09:30:00.000Z");

    // Start at t1, interrupt after batch 0
    const n3PlanT1 = await prepareRestorePlan(
      JSON.parse(readFileSync(n3NoTsFile, "utf8")),
      { batchSize: 1, fallbackNowIso: t1.toISOString() },
    );
    const n3PlanT2 = await prepareRestorePlan(
      JSON.parse(readFileSync(n3NoTsFile, "utf8")),
      { batchSize: 1, fallbackNowIso: t2.toISOString() },
    );
    // Confirm the two wall-clock hashes genuinely differ when timestamps are omitted
    expect(n3PlanT1.expectedManifestHash).not.toBe(n3PlanT2.expectedManifestHash);

    const n3Target = new SQLiteAdapter(n3TargetDb);
    await n3Target.init();
    await expect(
      runRestoreFlow({
        plan: n3PlanT1,
        target: createLocalRestoreTransport(n3Target, () => t1),
        onBatchApplied: (idx) => {
          if (idx === 0) throw new Error("interrupt after batch 0");
        },
      }),
    ).rejects.toThrow("interrupt after batch 0");
    await n3Target.close();

    // Resume via CLI at t2 with drifted source -> stderr MUST show session's t1 manifest hash, NOT t2 hash!
    const n3Cap = makeCliCapture();
    const n3Code = await runCli(
      ["restore", n3NoTsFile, "--db", n3TargetDb, "--source-db", n3DriftedSrcDb],
      { io: n3Cap.io, now: () => t2 },
    );
    expect(n3Code).toBe(2);
    expect(n3Cap.stderr).toContain(n3PlanT1.expectedManifestHash);
    expect(n3Cap.stderr).not.toContain(n3PlanT2.expectedManifestHash);

    // Control for Neon 3 & Q11: JSON with explicit timestamps started WITH source check from the beginning,
    // interrupted, resumed at t2 against matching source -> unlocks via source_verified cleanly!
    const ctrlTargetDb = join(n3Dir, "ctrl-target.db");
    const ctrlSrcDb = join(n3Dir, "ctrl-src.db");
    const ctrlExportPath = join(n3Dir, "ctrl-ts.json");
    const ctrlSrc = new SQLiteAdapter(ctrlSrcDb);
    await ctrlSrc.init();
    await rememberTool(
      { adapter: ctrlSrc, auth, now: () => t1 },
      { content: "Explicit ts record 1", scene: "Ops" },
    );
    await rememberTool(
      { adapter: ctrlSrc, auth, now: () => t1 },
      { content: "Explicit ts record 2", scene: "Ops" },
    );
    expect(
      await runCli(["export", "--db", ctrlSrcDb, "--out", ctrlExportPath], {
        io: makeCliCapture().io,
        now: () => t1,
      }),
    ).toBe(0);
    await ctrlSrc.close();

    // Start WITH source check from the very beginning, interrupt after batch 0
    const ctrlTarget = new SQLiteAdapter(ctrlTargetDb);
    await ctrlTarget.init();
    const ctrlPlan = await prepareRestorePlan(
      JSON.parse(readFileSync(ctrlExportPath, "utf8")),
      { batchSize: 1, fallbackNowIso: t1.toISOString() },
    );
    const ctrlSrcRead = new SQLiteAdapter(ctrlSrcDb);
    await ctrlSrcRead.init();
    await expect(
      runRestoreFlow({
        plan: ctrlPlan,
        target: createLocalRestoreTransport(ctrlTarget, () => t1),
        source: {
          getFingerprint: async () => {
            const { computeSnapshotFingerprint } = await import("../src/core/index.js");
            const rows = await ctrlSrcRead.listMemories({
              allowedScenes: ["*"],
              includeSuperseded: true,
              limit: 100,
              offset: 0,
            });
            return computeSnapshotFingerprint(rows.items, null);
          },
        },
        onBatchApplied: (idx) => {
          if (idx === 0) throw new Error("ctrl interrupt after batch 0");
        },
      }),
    ).rejects.toThrow("ctrl interrupt after batch 0");
    await ctrlSrcRead.close();
    await ctrlTarget.close();

    // Resume at t2 with matching --source-db -> unlocks cleanly (exit 0) and displays exact expected manifest hash!
    const ctrlResumeCap = makeCliCapture();
    expect(
      await runCli(
        ["restore", ctrlExportPath, "--db", ctrlTargetDb, "--source-db", ctrlSrcDb],
        { io: ctrlResumeCap.io, now: () => t2 },
      ),
    ).toBe(0);
    expect(ctrlResumeCap.stdout).toContain(ctrlPlan.expectedManifestHash);
  }, 45_000);

  // ---------------------------------------------------------------------------
  // ITEM 5 · Astra 7 · Remote HTTP completion response verification
  // ---------------------------------------------------------------------------
  it("Item 5 (Astra 7): refuses to report success on invalid remote /api/restore/complete responses (HTML 200, empty body, completed=false, wrong session/hash/count/mode) while keeping target locked, and succeeds on valid response", async () => {
    const auth = createLocalStdioAuthContext();
    const dir = makeTempDir("ownbrain-p406-item5-");
    const srcDb = join(dir, "src.db");
    const exportPath = join(dir, "export.json");

    const src = new SQLiteAdapter(srcDb);
    await src.init();
    await rememberTool(
      { adapter: src, auth },
      { content: "Remote completion check memory 1", scene: "Ops" },
    );
    await rememberTool(
      { adapter: src, auth },
      { content: "Remote completion check memory 2", scene: "Ops" },
    );
    await src.close();
    expect(
      await runCli(["export", "--db", srcDb, "--out", exportPath], {
        io: makeCliCapture().io,
      }),
    ).toBe(0);

    type CompleteOverride = (ctx: {
      realSessionId: string;
      realHash: string;
      realTotal: number;
      requestedMode: "standalone" | "source_verified";
    }) => Response;

    const invalidCases: Array<{ name: string; buildResponse: CompleteOverride }> = [
      {
        name: "HTML 200 login page",
        buildResponse: () =>
          new Response("<!doctype html><html><body>Access Login</body></html>", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          }),
      },
      {
        name: "Empty body 200",
        buildResponse: () => new Response("", { status: 200 }),
      },
      {
        name: "completed: false",
        buildResponse: ({ realSessionId, realHash, realTotal, requestedMode }) =>
          new Response(
            JSON.stringify({
              completed: false,
              session_id: realSessionId,
              total_items: realTotal,
              snapshot_hash: realHash,
              mode: requestedMode,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      },
      {
        name: "Wrong session_id",
        buildResponse: ({ realHash, realTotal, requestedMode }) =>
          new Response(
            JSON.stringify({
              completed: true,
              session_id: "rst_wrong_session_id",
              total_items: realTotal,
              snapshot_hash: realHash,
              mode: requestedMode,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      },
      {
        name: "Wrong snapshot_hash",
        buildResponse: ({ realSessionId, realTotal, requestedMode }) =>
          new Response(
            JSON.stringify({
              completed: true,
              session_id: realSessionId,
              total_items: realTotal,
              snapshot_hash: "0".repeat(64),
              mode: requestedMode,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      },
      {
        name: "Wrong total_items",
        buildResponse: ({ realSessionId, realHash, requestedMode }) =>
          new Response(
            JSON.stringify({
              completed: true,
              session_id: realSessionId,
              total_items: 999,
              snapshot_hash: realHash,
              mode: requestedMode,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      },
      {
        name: "Wrong mode",
        buildResponse: ({ realSessionId, realHash, realTotal, requestedMode }) =>
          new Response(
            JSON.stringify({
              completed: true,
              session_id: realSessionId,
              total_items: realTotal,
              snapshot_hash: realHash,
              mode:
                requestedMode === "standalone" ? "source_verified" : "standalone",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      },
    ];

    const createSimulatedFetch = (
      targetAdapter: SQLiteAdapter,
      overrideComplete?: CompleteOverride,
    ): typeof fetch => {
      const transport = createLocalRestoreTransport(targetAdapter, () => new Date());
      return (async (input: string | URL | Request, init?: RequestInit) => {
        const urlStr = typeof input === "string" ? input : input.toString();
        const path = new URL(urlStr).pathname;
        const body =
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined;

        if (path === "/api/restore/status") {
          return new Response(JSON.stringify(await transport.getStatus()), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (path === "/api/restore/start") {
          return new Response(
            JSON.stringify(await transport.startOrResume(body)),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (path === "/api/restore/chunk") {
          return new Response(JSON.stringify(await transport.applyChunk(body)), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (path === "/api/restore/verify") {
          return new Response(
            JSON.stringify(await transport.verify(body.session_id)),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (path === "/api/restore/complete") {
          if (overrideComplete) {
            // Deliberately DO NOT call real transport.complete() so target stays LOCKED!
            const st = await transport.getStatus();
            const requestedMode =
              body.source_verified && !body.standalone
                ? "source_verified"
                : "standalone";
            return overrideComplete({
              realSessionId: st.session!.id,
              realHash: st.session!.expected_manifest_hash,
              realTotal: st.session!.total_items,
              requestedMode,
            });
          }
          return new Response(JSON.stringify(await transport.complete(body)), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ error: "Not found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;
    };

    for (let i = 0; i < invalidCases.length; i++) {
      const tc = invalidCases[i]!;
      const targetDb = join(dir, `remote-target-${i}.db`);
      const targetAdapter = new SQLiteAdapter(targetDb);
      await targetAdapter.init();
      try {
        const fakeFetch = createSimulatedFetch(targetAdapter, tc.buildResponse);

        // Test main `ownbrain restore <file> --url ...`
        const cap = makeCliCapture();
        const code = await runCli(
          [
            "restore",
            exportPath,
            "--url",
            "https://simulated.ownbrain.test",
            "--token",
            "fake-admin-token",
          ],
          { io: cap.io, fetchImpl: fakeFetch },
        );
        expect(code, `Expected non-zero exit for ${tc.name}`).toBe(1);
        expect(cap.stdout, `Must not print success on ${tc.name}`).not.toMatch(
          /Restore complete and target unlocked/i,
        );
        expect(cap.stderr.length).toBeGreaterThan(0);

        // Target MUST still be locked!
        expect(
          (await getRestoreStatusTool({ adapter: targetAdapter, auth })).active,
        ).toBe(true);

        // Also test `ownbrain restore finalize --standalone --url ...` against the exact same bad completion response!
        const finCap = makeCliCapture();
        const finCode = await runCli(
          [
            "restore",
            "finalize",
            "--standalone",
            "--url",
            "https://simulated.ownbrain.test",
            "--token",
            "fake-admin-token",
          ],
          { io: finCap.io, fetchImpl: fakeFetch },
        );
        expect(finCode, `Expected finalize failure for ${tc.name}`).toBe(1);
        expect(finCap.stdout).not.toMatch(/Restore complete and target unlocked/i);
        expect(
          (await getRestoreStatusTool({ adapter: targetAdapter, auth })).active,
        ).toBe(true);
      } finally {
        await targetAdapter.close();
      }
    }

    // Control case: valid HTTP 200 completion response succeeds and unlocks target!
    const okTargetDb = join(dir, "remote-target-ok.db");
    const okAdapter = new SQLiteAdapter(okTargetDb);
    await okAdapter.init();
    try {
      const okFetch = createSimulatedFetch(okAdapter);
      const okCap = makeCliCapture();
      const okCode = await runCli(
        [
          "restore",
          exportPath,
          "--url",
          "https://simulated.ownbrain.test",
          "--token",
          "fake-admin-token",
          "--source-db",
          srcDb,
        ],
        { io: okCap.io, fetchImpl: okFetch },
      );
      expect(okCode).toBe(0);
      expect(okCap.stdout).toMatch(/Restore complete and target unlocked/i);
      expect(
        (await getRestoreStatusTool({ adapter: okAdapter, auth })).active,
      ).toBe(false);
    } finally {
      await okAdapter.close();
    }
  }, 30_000);

  // ---------------------------------------------------------------------------
  // ITEM 6 · Neon 7 · SQLite write busy contention retry across write methods
  // ---------------------------------------------------------------------------
  it("Item 6 (Neon 7): retries SQLITE_BUSY across non-remember SQLite write paths, applies each mutation once, fails cleanly when lock outlives retries without dangling tx, and never retries data errors", async () => {
    const dir = makeTempDir("ownbrain-p406-item6-");
    const dbPath = join(dir, "busy.db");

    // Initialize with normal adapter, then test with short busy_timeout so lock contention triggers deterministically
    const initAdapter = new SQLiteAdapter(dbPath);
    await initAdapter.init();
    await initAdapter.close();

    // Open adapter with short SQLite busy_timeout (15ms) so a 90ms external lock ALWAYS triggers SQLITE_BUSY on attempt 1
    const adapter = new SQLiteAdapter(dbPath, {
      busyTimeoutMs: 15,
      busyMaxAttempts: 12,
      busyRetryBaseDelayMs: 15,
    });
    await adapter.init();

    const locker = new DatabaseSync(dbPath);
    locker.exec("PRAGMA busy_timeout = 5000;");

    const runWhileLockedFor = async <T>(
      holdMs: number,
      op: () => Promise<T>,
    ): Promise<T> => {
      locker.exec("BEGIN IMMEDIATE;");
      const releaseTimer = setTimeout(() => {
        try {
          locker.exec("COMMIT;");
        } catch {
          // ignore
        }
      }, holdMs);
      try {
        return await op();
      } finally {
        clearTimeout(releaseTimer);
        try {
          locker.exec("ROLLBACK;");
        } catch {
          // already committed
        }
      }
    };

    try {
      const nowIso = "2026-12-16T10:00:00.000Z";
      const makeRec = async (id: string, content: string, scene = "Busy") => ({
        id,
        content,
        type: "fact" as const,
        scene,
        priority: 85,
        device: null,
        client: null,
        content_normalized: normalizeForSearch(content),
        content_hash: await computeContentHash(content),
        superseded_by: null,
        created_at: nowIso,
        updated_at: nowIso,
      });

      // 6a. `createMemory` retries past 80ms external write lock and inserts ONCE
      const r1 = await makeRec("mem_busy_create_1", "Busy create memory");
      const created = await runWhileLockedFor(80, () => adapter.createMemory(r1));
      expect(created.id).toBe(r1.id);

      // 6b. `updateMemory` retries past 80ms external write lock and updates ONCE
      const updated = await runWhileLockedFor(80, () =>
        adapter.updateMemory(r1.id, { priority: 97, updated_at: nowIso }),
      );
      expect(updated?.priority).toBe(97);

      // 6c. `createMemoriesBatch` retries past 80ms external write lock
      const r2 = await makeRec("mem_busy_batch_1", "Busy batch memory");
      const batchRes = await runWhileLockedFor(80, () =>
        adapter.createMemoriesBatch([r2]),
      );
      expect(batchRes).toEqual({ imported: 1, skipped: 0 });

      // 6d. `createToken` & `revokeToken` retry past 80ms external write lock
      const tokRes = await runWhileLockedFor(80, () =>
        createDeviceToken(
          adapter,
          {
            name: "busy-tok",
            allowed_scenes: ["Busy"],
            permissions: "read_write",
            expires_at: "2027-12-16T00:00:00.000Z",
          },
          { now: new Date(nowIso) },
        ),
      );
      const revoked = await runWhileLockedFor(80, () =>
        adapter.revokeToken(tokRes.record.id, nowIso),
      );
      expect(revoked).toBe(true);

      // 6e. `deleteMemory` retries past 80ms external write lock
      const deleted = await runWhileLockedFor(80, () =>
        adapter.deleteMemory(r2.id),
      );
      expect(deleted).toBe(true);

      // 6f. `clearMemories` retries past 80ms external write lock
      const cleared = await runWhileLockedFor(80, () =>
        adapter.clearMemories("Busy"),
      );
      expect(cleared).toBe(1);

      // 6f-2. `createWebSession`, `deleteWebSessionByHash`, and `publishMergeRecordsAtomic` retry past 80ms lock
      const sess = await runWhileLockedFor(80, () =>
        adapter.createWebSession({
          id: "ws_busy_1",
          session_hash: "h".repeat(64),
          token_id: tokRes.record.id,
          expires_at: "2027-12-16T00:00:00.000Z",
          created_at: nowIso,
        }),
      );
      expect(sess.id).toBe("ws_busy_1");
      const sessDeleted = await runWhileLockedFor(80, () =>
        adapter.deleteWebSessionByHash("h".repeat(64)),
      );
      expect(sessDeleted).toBe(true);

      const snapBeforeMerge = await adapter.readMergeLookupSnapshot({
        contentHashes: [],
        externalIds: [],
      });
      const rMerge = await makeRec("mem_busy_merge_1", "Busy merge atomic record");
      const mergeRes = await runWhileLockedFor(80, () =>
        adapter.publishMergeRecordsAtomic({
          mergeId: "mrg_busy_1",
          expectedVersion: snapBeforeMerge.memoriesVersion,
          records: [rMerge],
          nowEpochSeconds: 1797400000,
        }),
      );
      expect(mergeRes.imported).toBe(1);

      // 6f-3. Same-connection concurrent writes via Promise.all NEVER nest transactions (P4-05 invariant)
      const [concA, concB] = await Promise.all([
        adapter.createMemory(await makeRec("mem_same_conn_1", "Same conn write A")),
        adapter.createMemory(await makeRec("mem_same_conn_2", "Same conn write B")),
      ]);
      expect(concA.id).toBe("mem_same_conn_1");
      expect(concB.id).toBe("mem_same_conn_2");

      // 6g. Data error (DuplicateMemoryError) MUST fail immediately without retrying and leave NO dangling tx!
      const dupSeed = await makeRec("mem_busy_dup_1", "Unique content for dup check");
      await adapter.createMemory(dupSeed);
      const dupAttempt = await makeRec("mem_busy_dup_2", "Unique content for dup check");
      const tStartDup = Date.now();
      await expect(adapter.createMemory(dupAttempt)).rejects.toBeInstanceOf(
        DuplicateMemoryError,
      );
      // Must fail fast (no retry backoff)
      expect(Date.now() - tStartDup).toBeLessThan(200);

      // 6h. Lock held LONGER than bounded retry window MUST throw busy error and leave NO dangling tx!
      const shortAdapter = new SQLiteAdapter(dbPath, {
        busyTimeoutMs: 10,
        busyMaxAttempts: 3,
        busyRetryBaseDelayMs: 10,
      });
      await shortAdapter.init();
      try {
        locker.exec("BEGIN IMMEDIATE;");
        try {
          const rFail = await makeRec("mem_busy_exhaust_1", "Will exhaust retries");
          await expect(shortAdapter.createMemory(rFail)).rejects.toThrow(
            /database is locked|sqlite_busy/i,
          );
        } finally {
          locker.exec("COMMIT;");
        }

        // Immediately after lock is released, shortAdapter MUST work cleanly (proving zero dangling transaction!)
        const rAfter = await makeRec("mem_busy_after_exhaust", "Clean after exhaust");
        const okAfter = await shortAdapter.createMemory(rAfter);
        expect(okAfter.id).toBe(rAfter.id);
      } finally {
        await shortAdapter.close();
      }

      // 6i. Concurrent `createBackup` while adapter performs writes -> both succeed cleanly
      const bakOut = join(dir, "busy-backups");
      const auth = createLocalStdioAuthContext();
      const [bakRes, writeRes] = await Promise.all([
        createBackup({
          dbPath,
          outDir: bakOut,
          keep: 2,
          now: new Date("2026-12-16T10:05:00.000Z"),
        }),
        rememberTool(
          { adapter, auth },
          { content: "Concurrent write during backup", scene: "Busy" },
        ),
      ]);
      expect(existsSync(bakRes.backupPath)).toBe(true);
      expect(writeRes.id).toBeTruthy();
    } finally {
      locker.close();
      await adapter.close();
    }
  }, 45_000);
});
