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
import { runRestoreCommand } from "../src/cli/restore.js";
import { readOwnBrainSqliteReadOnly } from "../src/cli/sqlite-readonly.js";
import {
  abortRestoreTool,
  applyRestoreChunkTool,
  completeRestoreTool,
  createDeviceToken,
  createLocalStdioAuthContext,
  exportMemoryTool,
  getRestoreStatusTool,
  prepareRestorePlan,
  rememberTool,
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

describe("P4-06 Review Round 2 Regressions — R4 (same-store concurrent backup coordination) & R5 (overlapping restore complete vs late source check)", () => {
  const tempDirs: string[] = [];
  let d1TempDir: string | undefined;
  let proxy: PlatformProxy<IsolatedD1Env> | undefined;

  function makeTempDir(prefix = "ownbrain-p406-r2-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function ensureD1(): Promise<D1DatabaseLike> {
    if (!proxy) {
      d1TempDir = mkdtempSync(join(tmpdir(), "ownbrain-p406-r2-d1-"));
      const configPath = join(d1TempDir, "wrangler.toml");
      writeFileSync(
        configPath,
        [
          'name = "ownbrain-p406-r2-d1-test"',
          'compatibility_date = "2026-10-05"',
          "",
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "ownbrain-p406-r2-d1"',
          'database_id = "00000000-0000-0000-0000-000000000018"',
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
  // R4 · Same-store concurrent backups across two OS processes never wipe directory
  // ---------------------------------------------------------------------------
  it("R4: coordinates publish and rotation for concurrent same-store backups across two OS processes (keep=1 & keep=2, same & different seconds, with & without prior backups, clock rollback, and independent store preservation)", async () => {
    const dir = makeTempDir("ownbrain-r4-");
    const auth = createLocalStdioAuthContext();
    const dbMain = join(dir, "main.db");
    const dbOther = join(dir, "other.db");

    {
      const a = new SQLiteAdapter(dbMain);
      await a.init();
      await rememberTool(
        { adapter: a, auth },
        { content: "fictional backup race R4", scene: "General" },
      );
      await a.close();
    }
    {
      const b = new SQLiteAdapter(dbOther);
      await b.init();
      await rememberTool(
        { adapter: b, auth },
        { content: "independent store R4", scene: "Other" },
      );
      await b.close();
    }

    // Build isolated dist in node_modules/.cache (never touching repo dist/)
    const cacheRoot = join(process.cwd(), "node_modules", ".cache");
    mkdirSync(cacheRoot, { recursive: true });
    const buildDir = mkdtempSync(join(cacheRoot, "ownbrain-p406-r4-build-"));
    tempDirs.push(buildDir);
    copyFileSync(join(process.cwd(), "package.json"), join(buildDir, "package.json"));
    const tscBin = join(process.cwd(), "node_modules", "typescript", "bin", "tsc");
    execFileSync(
      process.execPath,
      [tscBin, "-p", "tsconfig.build.json", "--outDir", join(buildDir, "dist")],
      { cwd: process.cwd(), stdio: "pipe" },
    );

    const backupModUrl = pathToFileURL(join(buildDir, "dist", "cli", "backup.js")).href;
    const workerScript = join(dir, "backup-worker.mjs");
    // Worker synchronizes BEFORE entering `createBackup`'s publish+rotate critical section
    // (or hooks `linkSync` ONLY in the pre-fix probe mode) to test real multi-process races.
    writeFileSync(
      workerScript,
      `
      import fs from "node:fs";
      import { join } from "node:path";
      import { createBackup } from ${JSON.stringify(backupModUrl)};

      const cfg = JSON.parse(process.argv[2]);
      const readyFile = join(cfg.syncDir, "ready-" + cfg.side);
      const peerFile = join(cfg.syncDir, "ready-" + (cfg.side === "one" ? "two" : "one"));
      fs.writeFileSync(readyFile, "");
      const deadline = Date.now() + 10000;
      while (!fs.existsSync(peerFile)) {
        if (Date.now() > deadline) throw new Error("worker barrier timeout");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
      if (cfg.delayMs > 0) {
        await new Promise((r) => setTimeout(r, cfg.delayMs));
      }
      const res = await createBackup({
        dbPath: cfg.dbPath,
        outDir: cfg.outDir,
        keep: cfg.keep,
        now: new Date(cfg.nowIso),
      });
      console.log(JSON.stringify(res));
      `,
      "utf8",
    );

    const runTwoOsProcesses = async (opts: {
      outDir: string;
      keep: number;
      nowOne: string;
      nowTwo: string;
      delayOneMs?: number;
      delayTwoMs?: number;
    }) => {
      const syncDir = mkdtempSync(join(dir, "sync-"));
      const spawnSide = (side: "one" | "two", nowIso: string, delayMs: number) =>
        new Promise<{ backupPath: string; keep: number; prunedCount: number }>(
          (resolve, reject) => {
            const child = spawn(
              process.execPath,
              [
                workerScript,
                JSON.stringify({
                  syncDir,
                  side,
                  dbPath: dbMain,
                  outDir: opts.outDir,
                  keep: opts.keep,
                  nowIso,
                  delayMs,
                }),
              ],
              { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
            );
            let stdout = "";
            let stderr = "";
            child.stdout.on("data", (d: Buffer) => {
              stdout += d.toString("utf8");
            });
            child.stderr.on("data", (d: Buffer) => {
              stderr += d.toString("utf8");
            });
            child.on("close", (code) => {
              if (code !== 0) {
                reject(new Error(`Worker ${side} exited ${code}: ${stderr}`));
                return;
              }
              try {
                resolve(JSON.parse(stdout.trim()));
              } catch (err) {
                reject(new Error(`Invalid worker JSON (${stdout}): ${String(err)}`));
              }
            });
          },
        );
      return Promise.all([
        spawnSide("one", opts.nowOne, opts.delayOneMs ?? 0),
        spawnSide("two", opts.nowTwo, opts.delayTwoMs ?? 0),
      ]);
    };

    const listBackups = (outDir: string) =>
      readdirSync(outDir).filter((f) => f.startsWith("ownbrain-backup-"));
    const listLocks = (outDir: string) =>
      readdirSync(outDir).filter((f) => f.startsWith(".ownbrain-bak-lock-"));

    // R4a. Same-second, keep=1, WITH prior backup AND independent store backup in same dir (3 rounds to stress overlap!)
    const outKeep1WithPrior = join(dir, "r4-keep1-prior");
    await createBackup({
      dbPath: dbMain,
      outDir: outKeep1WithPrior,
      keep: 1,
      now: new Date("2026-12-16T01:09:00.000Z"),
    });
    const otherBak = await createBackup({
      dbPath: dbOther,
      outDir: outKeep1WithPrior,
      keep: 1,
      now: new Date("2026-12-16T01:09:30.000Z"),
    });
    for (let round = 0; round < 3; round++) {
      const stamp = `2026-12-16T01:10:0${round}.000Z`;
      const [r1, r2] = await runTwoOsProcesses({
        outDir: outKeep1WithPrior,
        keep: 1,
        nowOne: stamp,
        nowTwo: stamp,
      });
      expect(r1.backupPath).not.toBe(r2.backupPath);
      expect(listLocks(outKeep1WithPrior)).toHaveLength(0);
      // MUST have EXACTLY 1 backup for dbMain + 1 preserved backup for dbOther = 2 total (NEVER 0!)
      expect(existsSync(otherBak.backupPath)).toBe(true);
      const remaining = listBackups(outKeep1WithPrior);
      expect(remaining).toHaveLength(2);
      const contents = remaining
        .map((f) => readOwnBrainSqliteReadOnly(join(outKeep1WithPrior, f))[0]?.content)
        .sort();
      expect(contents).toEqual(["fictional backup race R4", "independent store R4"]);
    }

    // R4b. Same-second, keep=1, NO prior backup, BOTH delay orders (one before two, two before one)
    for (const [d1, d2, label] of [
      [0, 15, "one-first"],
      [15, 0, "two-first"],
    ] as const) {
      const outNoPrior = join(dir, `r4-keep1-noprior-${label}`);
      const [r1, r2] = await runTwoOsProcesses({
        outDir: outNoPrior,
        keep: 1,
        nowOne: "2026-12-16T02:00:00.000Z",
        nowTwo: "2026-12-16T02:00:00.000Z",
        delayOneMs: d1,
        delayTwoMs: d2,
      });
      expect(r1.backupPath).not.toBe(r2.backupPath);
      const remaining = listBackups(outNoPrior);
      expect(remaining).toHaveLength(1);
      expect(
        readOwnBrainSqliteReadOnly(join(outNoPrior, remaining[0]!))[0]?.content,
      ).toBe("fictional backup race R4");
      expect(listLocks(outNoPrior)).toHaveLength(0);
    }

    // R4c. Different seconds + clock rollback, keep=2 -> MUST leave EXACTLY 2 valid readable backups!
    const outKeep2 = join(dir, "r4-keep2");
    await createBackup({
      dbPath: dbMain,
      outDir: outKeep2,
      keep: 2,
      now: new Date("2026-12-16T03:05:00.000Z"),
    });
    const [k2a, k2b] = await runTwoOsProcesses({
      outDir: outKeep2,
      keep: 2,
      nowOne: "2026-12-16T03:06:00.000Z",
      nowTwo: "2026-12-16T03:04:00.000Z", // clock rollback relative to 03:05 & 03:06!
    });
    expect(k2a.backupPath).not.toBe(k2b.backupPath);
    const keep2Files = listBackups(outKeep2);
    expect(keep2Files).toHaveLength(2);
    for (const f of keep2Files) {
      expect(readOwnBrainSqliteReadOnly(join(outKeep2, f))[0]?.content).toBe(
        "fictional backup race R4",
      );
    }
    expect(listLocks(outKeep2)).toHaveLength(0);

    // R4d. Deterministic overlap proof: hold two same-store createBackup calls so BOTH would
    // overlap publish+rotate without serialization (exact R4 bug mechanism!)
    const outRaceProof = join(dir, "r4-same-proc-race");
    await createBackup({
      dbPath: dbMain,
      outDir: outRaceProof,
      keep: 1,
      now: new Date("2026-12-16T04:00:00.000Z"),
    });
    const [p1, p2] = await Promise.all([
      createBackup({
        dbPath: dbMain,
        outDir: outRaceProof,
        keep: 1,
        now: new Date("2026-12-16T04:01:00.000Z"),
      }),
      createBackup({
        dbPath: dbMain,
        outDir: outRaceProof,
        keep: 1,
        now: new Date("2026-12-16T04:01:00.000Z"),
      }),
    ]);
    expect(p1.backupPath).not.toBe(p2.backupPath);
    const remainingRace = listBackups(outRaceProof);
    expect(remainingRace).toHaveLength(1);
    expect(
      readOwnBrainSqliteReadOnly(join(outRaceProof, remainingRace[0]!))[0]?.content,
    ).toBe("fictional backup race R4");
    expect(existsSync(dbMain)).toBe(true);
  }, 60_000);

  // ---------------------------------------------------------------------------
  // R5 · Overlapping finalize / file-resume without explicit --standalone
  //      & atomic completeRestoreSession guard on SQLite and local D1
  // ---------------------------------------------------------------------------
  it("R5: blocks stale overlapping finalize & file-resume (without explicit --standalone) once another command requires source verification (drifted or unreachable) AND enforces require_source_check atomically in completeRestoreSession on SQLite & local D1", async () => {
    const auth = createLocalStdioAuthContext();
    const d1 = await ensureD1();
    const dir = makeTempDir("ownbrain-r5-");

    const dbA = join(dir, "src-a.db");
    const dbB = join(dir, "src-b-drifted.db");
    const exportFile = join(dir, "export-a.json");

    {
      const a = new SQLiteAdapter(dbA);
      await a.init();
      await rememberTool({ adapter: a, auth }, { content: "sample A", scene: "General" });
      const exp = await exportMemoryTool({ adapter: a, auth }, { format: "json" });
      writeFileSync(exportFile, exp.content, "utf8");
      await a.close();
    }
    {
      const b = new SQLiteAdapter(dbB);
      await b.init();
      await rememberTool({ adapter: b, auth }, { content: "sample B", scene: "General" });
      await b.close();
    }

    const plan = await prepareRestorePlan(
      JSON.parse(readFileSync(exportFile, "utf8")),
      { batchSize: 1 },
    );

    const runR5Backend = async (
      label: string,
      createEnv: () => Promise<{
        adapter: StorageAdapter;
        reopenCheck: () => Promise<{ active: boolean; requireSourceCheck?: boolean }>;
        close: () => Promise<void>;
      }>,
    ) => {
      const seedStandaloneInterrupted = async (adapter: StorageAdapter) => {
        const target = createLocalRestoreTransport(adapter, () => new Date());
        await expect(
          runRestoreFlow({
            plan,
            target,
            onBatchApplied: () => {
              throw new Error("interrupt-r5");
            },
          }),
        ).rejects.toThrow("interrupt-r5");
      };

      // R5a & R5b: Overlapping `finalize` (without --standalone) vs drifted AND unreachable source
      for (const sourceCase of [
        { name: "drifted", sourceDbArg: dbB },
        { name: "unreachable", sourceDbArg: join(dir, "missing-source.db") },
      ] as const) {
        const env = await createEnv();
        try {
          const adm = await createDeviceToken(
            env.adapter,
            { name: `r5-${label}-${sourceCase.name}`, allowed_scenes: ["*"], permissions: "admin" },
            { now: new Date() },
          );
          await seedStandaloneInterrupted(env.adapter);

          const app = createHttpApp({ adapter: env.adapter });
          const baseArgs = [
            "finalize",
            "--url",
            "https://simulated.ownbrain.test",
            "--token",
            adm.token,
          ];
          const http: typeof fetch = ((input: string | URL | Request, init?: RequestInit) => {
            const u = new URL(typeof input === "string" ? input : input.toString());
            return app.request(`http://localhost${u.pathname}${u.search}`, init);
          }) as typeof fetch;

          let interleaved = false;
          const delayedFetch: typeof fetch = (async (
            input: string | URL | Request,
            init?: RequestInit,
          ) => {
            const u = new URL(typeof input === "string" ? input : input.toString());
            if (!interleaved && u.pathname === "/api/restore/complete") {
              interleaved = true;
              // Command B introduces source verification while Command A's complete is in-flight!
              const otherCode = await runRestoreCommand(
                [...baseArgs, "--source-db", sourceCase.sourceDbArg],
                {
                  io: makeCliCapture().io,
                  messages: en,
                  env: {},
                  now: () => new Date(),
                  fetchImpl: http,
                },
              );
              expect(otherCode).toBe(2);
            }
            return http(input, init);
          }) as typeof fetch;

          const capA = makeCliCapture();
          const codeA = await runRestoreCommand(baseArgs, {
            io: capA.io,
            messages: en,
            env: {},
            now: () => new Date(),
            fetchImpl: delayedFetch,
          });
          // Command A MUST NOT unlock — MUST return exit 2 (locked_source_required)!
          expect(codeA, `${label}/${sourceCase.name} finalize overlap`).toBe(2);
          expect(capA.stdout).not.toMatch(/Restore complete and target unlocked/i);

          const after = await env.reopenCheck();
          expect(after.active).toBe(true);
          expect(after.requireSourceCheck).toBe(true);

          // Control: matching source unlocks cleanly (exit 0) for drifted, explicit --standalone unlocks for unreachable!
          if (sourceCase.name === "drifted") {
            expect(
              await runRestoreCommand([...baseArgs, "--source-db", dbA], {
                io: makeCliCapture().io,
                messages: en,
                env: {},
                now: () => new Date(),
                fetchImpl: http,
              }),
            ).toBe(0);
          } else {
            expect(
              await runRestoreCommand([...baseArgs, "--standalone"], {
                io: makeCliCapture().io,
                messages: en,
                env: {},
                now: () => new Date(),
                fetchImpl: http,
              }),
            ).toBe(0);
          }
          expect((await env.reopenCheck()).active).toBe(false);
        } finally {
          await env.close();
        }
      }

      // R5c: Overlapping FILE RESUME (`ownbrain restore <file> --url ...` without --standalone) vs drifted source
      {
        const env = await createEnv();
        try {
          const adm = await createDeviceToken(
            env.adapter,
            { name: `r5-resume-${label}`, allowed_scenes: ["*"], permissions: "admin" },
            { now: new Date() },
          );
          await seedStandaloneInterrupted(env.adapter);

          const app = createHttpApp({ adapter: env.adapter });
          const http: typeof fetch = ((input: string | URL | Request, init?: RequestInit) => {
            const u = new URL(typeof input === "string" ? input : input.toString());
            return app.request(`http://localhost${u.pathname}${u.search}`, init);
          }) as typeof fetch;

          let interleaved = false;
          const delayedFetch: typeof fetch = (async (
            input: string | URL | Request,
            init?: RequestInit,
          ) => {
            const u = new URL(typeof input === "string" ? input : input.toString());
            if (!interleaved && u.pathname === "/api/restore/complete") {
              interleaved = true;
              const otherCode = await runRestoreCommand(
                [
                  "finalize",
                  "--url",
                  "https://simulated.ownbrain.test",
                  "--token",
                  adm.token,
                  "--source-db",
                  dbB,
                ],
                {
                  io: makeCliCapture().io,
                  messages: en,
                  env: {},
                  now: () => new Date(),
                  fetchImpl: http,
                },
              );
              expect(otherCode).toBe(2);
            }
            return http(input, init);
          }) as typeof fetch;

          const resumeCap = makeCliCapture();
          const resumeCode = await runRestoreCommand(
            [
              exportFile,
              "--url",
              "https://simulated.ownbrain.test",
              "--token",
              adm.token,
            ],
            {
              io: resumeCap.io,
              messages: en,
              env: {},
              now: () => new Date(),
              fetchImpl: delayedFetch,
            },
          );
          expect(
            resumeCode,
            `${label} file-resume overlap (stderr=${resumeCap.stderr})`,
          ).toBe(2);
          expect(resumeCap.stdout).not.toMatch(/Restore complete and target unlocked/i);
          expect((await env.reopenCheck()).active).toBe(true);

          // Valid Q11 abort still works cleanly
          expect(
            await runRestoreCommand(
              [
                "abort",
                "--confirm",
                "--url",
                "https://simulated.ownbrain.test",
                "--token",
                adm.token,
              ],
              {
                io: makeCliCapture().io,
                messages: en,
                env: {},
                now: () => new Date(),
                fetchImpl: http,
              },
            ),
          ).toBe(0);
          expect((await env.reopenCheck()).active).toBe(false);
        } finally {
          await env.close();
        }
      }

      // R5d: Direct mid-`completeRestoreTool` TOCTOU guard (require_source_check flipped AFTER readRestoreSnapshot
      // and BEFORE adapter.completeRestoreSession) -> MUST stay LOCKED and reject with RESTORE_SOURCE_CHECK_REQUIRED!
      {
        const env = await createEnv();
        try {
          await seedStandaloneInterrupted(env.adapter);
          const st = await getRestoreStatusTool({ adapter: env.adapter, auth });
          const session = st.session!;

          let flipped = false;
          const racingAdapter: StorageAdapter = new Proxy(env.adapter, {
            get(target, prop, receiver) {
              if (prop === "readRestoreSnapshot") {
                return async (sessionId: string) => {
                  const snap = await target.readRestoreSnapshot(sessionId);
                  if (!flipped && snap) {
                    flipped = true;
                    // Flip require_source_check = true AFTER snapshot read, BEFORE completeRestoreSession!
                    await target.startOrResumeRestoreSession({
                      id: "rst_unused_upgrade",
                      file_fingerprint: session.file_fingerprint,
                      batch_size: session.batch_size,
                      max_batch_bytes: session.max_batch_bytes,
                      total_items: session.total_items,
                      total_batches: session.total_batches,
                      expected_active_count: session.expected_active_count,
                      expected_links_count: session.expected_links_count,
                      expected_manifest_hash: session.expected_manifest_hash,
                      require_source_check: true,
                      source_scope_scene: session.source_scope_scene,
                      source_scope_scene_specified: true,
                      now_iso: new Date().toISOString(),
                    });
                  }
                  return snap;
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });

          await expect(
            completeRestoreTool(
              { adapter: racingAdapter, auth },
              { session_id: session.id },
            ),
          ).rejects.toMatchObject({ code: "RESTORE_SOURCE_CHECK_REQUIRED" });

          const afterRace = await env.reopenCheck();
          expect(afterRace.active).toBe(true);
          expect(afterRace.requireSourceCheck).toBe(true);
        } finally {
          await env.close();
        }
      }

      // R5e: Control — session that NEVER required source verification finishes cleanly without --standalone
      {
        const env = await createEnv();
        try {
          await seedStandaloneInterrupted(env.adapter);
          const st = await getRestoreStatusTool({ adapter: env.adapter, auth });
          const done = await completeRestoreTool(
            { adapter: env.adapter, auth },
            { session_id: st.session!.id },
          );
          expect(done.completed).toBe(true);
          expect(done.mode).toBe("standalone");
          expect((await env.reopenCheck()).active).toBe(false);
        } finally {
          await env.close();
        }
      }
    };

    // SQLite backend
    await runR5Backend("sqlite", async () => {
      const subDir = makeTempDir("ownbrain-r5-sqlite-");
      const dbPath = join(subDir, "target.db");
      const adapter = new SQLiteAdapter(dbPath);
      await adapter.init();
      return {
        adapter,
        reopenCheck: async () => {
          const fresh = new SQLiteAdapter(dbPath);
          await fresh.init();
          try {
            const st = await getRestoreStatusTool({ adapter: fresh, auth });
            return {
              active: st.active,
              requireSourceCheck: st.session?.require_source_check,
            };
          } finally {
            await fresh.close();
          }
        },
        close: () => adapter.close(),
      };
    });

    // Isolated local D1 backend
    await runR5Backend("d1", async () => {
      await resetD1(d1);
      const adapter = new D1Adapter(d1);
      await adapter.init();
      return {
        adapter,
        reopenCheck: async () => {
          const fresh = new D1Adapter(d1);
          const st = await getRestoreStatusTool({ adapter: fresh, auth });
          return {
            active: st.active,
            requireSourceCheck: st.session?.require_source_check,
          };
        },
        close: async () => {},
      };
    });
  }, 60_000);
});
