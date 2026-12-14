import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy, type PlatformProxy } from "wrangler";
import {
  D1Adapter,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
} from "../src/adapters/d1.js";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import {
  canonicalizeScene,
  computeContentHash,
  createDeviceToken,
  createLocalStdioAuthContext,
  listMemoriesTool,
  MemoryNotFoundError,
  normalizeForSearch,
  rememberTool,
  RestoreInProgressError,
  updateMemoryTool,
  type StorageAdapter,
} from "../src/core/index.js";
import { createHttpApp } from "../src/server/http-app.js";

interface ProxyEnv {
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
    "DROP TRIGGER IF EXISTS test_fail_link",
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

function parseToolJson<T>(result: {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
}): T {
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) {
    throw new Error(`MCP tool returned error: ${text}`);
  }
  return JSON.parse(text) as T;
}

interface RawSqlBackend {
  adapter: StorageAdapter;
  execRaw: (sql: string) => Promise<void>;
  getVersion: () => Promise<number>;
  getSnapshotHash: () => Promise<string>;
  reopenAndReadAll: () => Promise<Array<{
    id: string;
    content: string;
    scene: string;
    priority: number;
    superseded_by: string | null;
    updated_at: string;
  }>>;
  close: () => Promise<void>;
}

function hashRows(
  rows: ReadonlyArray<Record<string, unknown>>,
): string {
  const canonical = rows.map((r) => ({
    id: r.id,
    content: r.content,
    type: r.type,
    scene: r.scene,
    scene_key: r.scene_key,
    priority: r.priority,
    superseded_by: r.superseded_by ?? null,
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function createSqliteBackend(tempDirs: string[]): () => Promise<RawSqlBackend> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "ownbrain-p405-atomic-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "brain.db");
    const adapter = new SQLiteAdapter(dbPath);
    await adapter.init();

    const openRaw = () => {
      const db = new DatabaseSync(dbPath);
      db.exec("PRAGMA busy_timeout = 5000;");
      return db;
    };

    return {
      adapter,
      execRaw: async (sql: string) => {
        const db = openRaw();
        try {
          db.exec(sql);
        } finally {
          db.close();
        }
      },
      getVersion: async () => {
        const db = openRaw();
        try {
          const row = db
            .prepare(
              "SELECT int_value FROM storage_meta WHERE key = 'memories_version'",
            )
            .get() as { int_value: number } | undefined;
          return Number(row?.int_value ?? 0);
        } finally {
          db.close();
        }
      },
      getSnapshotHash: async () => {
        const db = openRaw();
        try {
          const rows = db
            .prepare(
              `SELECT id, content, type, scene, scene_key, priority, superseded_by, created_at, updated_at
               FROM memories ORDER BY row_id ASC`,
            )
            .all() as Array<Record<string, unknown>>;
          return hashRows(rows);
        } finally {
          db.close();
        }
      },
      reopenAndReadAll: async () => {
        // Reopen a brand-new SQLiteAdapter on disk to verify persisted state
        const fresh = new SQLiteAdapter(dbPath);
        await fresh.init();
        try {
          const res = await fresh.listMemories({
            allowedScenes: ["*"],
            includeSuperseded: true,
            limit: 1000,
            offset: 0,
          });
          return res.items.map((m) => ({
            id: m.id,
            content: m.content,
            scene: m.scene,
            priority: m.priority,
            superseded_by: m.superseded_by,
            updated_at: m.updated_at,
          }));
        } finally {
          await fresh.close();
        }
      },
      close: () => adapter.close(),
    };
  };
}

function createD1Backend(db: D1DatabaseLike): () => Promise<RawSqlBackend> {
  return async () => {
    await resetD1(db);
    const adapter = new D1Adapter(db);
    await adapter.init();
    return {
      adapter,
      execRaw: async (sql: string) => {
        await db.prepare(sql).run();
      },
      getVersion: async () => {
        const row = await db
          .prepare(
            "SELECT int_value FROM storage_meta WHERE key = 'memories_version'",
          )
          .first<{ int_value: number }>();
        return Number(row?.int_value ?? 0);
      },
      getSnapshotHash: async () => {
        const res = await db
          .prepare(
            `SELECT id, content, type, scene, scene_key, priority, superseded_by, created_at, updated_at
             FROM memories ORDER BY row_id ASC`,
          )
          .all<Record<string, unknown>>();
        return hashRows(res.results);
      },
      reopenAndReadAll: async () => {
        const fresh = new D1Adapter(db);
        const res = await fresh.listMemories({
          allowedScenes: ["*"],
          includeSuperseded: true,
          limit: 1000,
          offset: 0,
        });
        return res.items.map((m) => ({
          id: m.id,
          content: m.content,
          scene: m.scene,
          priority: m.priority,
          superseded_by: m.superseded_by,
          updated_at: m.updated_at,
        }));
      },
      close: async () => {},
    };
  };
}

/**
 * Deterministic two-client barrier wrapper: ensures BOTH clients finish ALL pre-write
 * reads (`resolveCanonicalScene`, and `findMemoryByHash` on legacy paths) before either
 * enters the write step, then explicitly lets `firstToWriteIndex` enter the write first
 * and the other second (zero sleep-based races).
 */
function wrapWithDeterministicBarrier(
  adapter: StorageAdapter,
  firstToWriteIndex: 0 | 1,
): { adapter0: StorageAdapter; adapter1: StorageAdapter } {
  let arrivedAtWrite = 0;
  let releaseBothAtWrite!: () => void;
  const bothReadyToWrite = new Promise<void>((resolve) => {
    releaseBothAtWrite = resolve;
  });
  let releaseSecondWriter!: () => void;
  const secondWriterGate = new Promise<void>((resolve) => {
    releaseSecondWriter = resolve;
  });

  const makeClientAdapter = (clientIdx: 0 | 1): StorageAdapter =>
    new Proxy(adapter, {
      get(target, prop, receiver) {
        if (prop === "rememberMemoryAtomic") {
          return async (
            ...args: Parameters<StorageAdapter["rememberMemoryAtomic"]>
          ) => {
            arrivedAtWrite += 1;
            if (arrivedAtWrite === 2) {
              releaseBothAtWrite();
            }
            await bothReadyToWrite;
            if (clientIdx !== firstToWriteIndex) {
              await secondWriterGate;
            }
            try {
              return await target.rememberMemoryAtomic(...args);
            } finally {
              if (clientIdx === firstToWriteIndex) {
                releaseSecondWriter();
              }
            }
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

  return {
    adapter0: makeClientAdapter(0),
    adapter1: makeClientAdapter(1),
  };
}

/**
 * Simultaneous-release barrier on ONE shared adapter connection: holds `count`
 * concurrent callers at the entry of `rememberMemoryAtomic` until all arrive,
 * then releases them at the exact same instant WITHOUT waiting for the first
 * caller to finish (reproduces same-connection nested-transaction races).
 */
function wrapWithSimultaneousReleaseBarrier(
  adapter: StorageAdapter,
  count = 2,
): StorageAdapter {
  let arrived = 0;
  let releaseAll!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseAll = resolve;
  });

  return new Proxy(adapter, {
    get(target, prop, receiver) {
      if (prop === "rememberMemoryAtomic") {
        return async (
          ...args: Parameters<StorageAdapter["rememberMemoryAtomic"]>
        ) => {
          arrived += 1;
          if (arrived === count) {
            releaseAll();
          }
          await gate;
          return target.rememberMemoryAtomic(...args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

describe("P4-05 Findings 1 & 4 — Atomic rememberMemoryAtomic, concurrency, rollback, idempotent retry, and D1 cost", () => {
  const tempDirs: string[] = [];
  let d1TempDir: string | undefined;
  let proxy: PlatformProxy<ProxyEnv> | undefined;

  beforeAll(async () => {
    d1TempDir = mkdtempSync(join(tmpdir(), "ownbrain-p405-atomic-d1-"));
    const configPath = join(d1TempDir, "wrangler.toml");
    writeFileSync(
      configPath,
      [
        'name = "ownbrain-p405-atomic-d1-test"',
        'compatibility_date = "2026-10-05"',
        "",
        "[[d1_databases]]",
        'binding = "DB"',
        'database_name = "ownbrain-p405-atomic-d1"',
        'database_id = "00000000-0000-0000-0000-000000000012"',
        "",
      ].join("\n"),
      "utf8",
    );
    proxy = await getPlatformProxy<ProxyEnv>({
      configPath,
      persist: { path: join(d1TempDir, ".wrangler-state") },
      remoteBindings: false,
    });
  }, 30_000);

  afterAll(async () => {
    if (proxy) {
      await proxy.dispose();
    }
    if (d1TempDir) {
      rmSync(d1TempDir, { recursive: true, force: true });
    }
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Finding 1: deterministically preserves A -> C and B -> C under BOTH concurrent winner orders, sequential/reversed order, and pre-existing C (SQLite & local D1)", async () => {
    const auth = createLocalStdioAuthContext();

    const runOnBackend = async (createBackend: () => Promise<RawSqlBackend>) => {
      // Test BOTH deterministic winner orders (0 = A-caller wins first, 1 = B-caller wins first)
      for (const winnerIdx of [0, 1] as const) {
        const backend = await createBackend();
        try {
          const a = await rememberTool(
            { adapter: backend.adapter, auth },
            { content: `Memory A order-${winnerIdx}`, scene: "OwnBrain" },
          );
          const b = await rememberTool(
            { adapter: backend.adapter, auth },
            { content: `Memory B order-${winnerIdx}`, scene: "OwnBrain" },
          );

          const { adapter0, adapter1 } = wrapWithDeterministicBarrier(
            backend.adapter,
            winnerIdx,
          );

          const cContent = `Unified replacement C order-${winnerIdx}`;
          const [resA, resB] = await Promise.all([
            rememberTool(
              { adapter: adapter0, auth },
              { content: cContent, scene: "OwnBrain", supersedes: a.id },
            ),
            rememberTool(
              { adapter: adapter1, auth },
              { content: cContent, scene: "OwnBrain", supersedes: b.id },
            ),
          ]);

          expect(resA.id).toBe(resB.id);
          // Reopen storage and verify persisted truth
          const allRows = await backend.reopenAndReadAll();
          const cRows = allRows.filter((r) => r.content === cContent);
          expect(cRows).toHaveLength(1);
          expect(cRows[0]!.superseded_by).toBeNull();
          expect(cRows[0]!.id).toBe(resA.id);

          const rowA = allRows.find((r) => r.id === a.id);
          const rowB = allRows.find((r) => r.id === b.id);
          expect(rowA?.superseded_by).toBe(resA.id);
          expect(rowB?.superseded_by).toBe(resA.id);
        } finally {
          await backend.close();
        }
      }

      // Sequential (A then B), reversed (B then A), and pre-existing active C
      const backend = await createBackend();
      try {
        // Sequential A then B
        const a1 = await rememberTool(
          { adapter: backend.adapter, auth },
          { content: "Seq A1", scene: "OwnBrain" },
        );
        const b1 = await rememberTool(
          { adapter: backend.adapter, auth },
          { content: "Seq B1", scene: "OwnBrain" },
        );
        const c1a = await rememberTool(
          { adapter: backend.adapter, auth },
          { content: "Seq C1", scene: "OwnBrain", supersedes: a1.id },
        );
        const c1b = await rememberTool(
          { adapter: backend.adapter, auth },
          { content: "Seq C1", scene: "OwnBrain", supersedes: b1.id },
        );
        expect(c1a.id).toBe(c1b.id);

        // Reversed B then A
        const a2 = await rememberTool(
          { adapter: backend.adapter, auth },
          { content: "Rev A2", scene: "OwnBrain" },
        );
        const b2 = await rememberTool(
          { adapter: backend.adapter, auth },
          { content: "Rev B2", scene: "OwnBrain" },
        );
        const c2b = await rememberTool(
          { adapter: backend.adapter, auth },
          { content: "Rev C2", scene: "OwnBrain", supersedes: b2.id },
        );
        const c2a = await rememberTool(
          { adapter: backend.adapter, auth },
          { content: "Rev C2", scene: "OwnBrain", supersedes: a2.id },
        );
        expect(c2b.id).toBe(c2a.id);

        // Pre-existing active C before linking A and B
        const a3 = await rememberTool(
          { adapter: backend.adapter, auth },
          { content: "Pre A3", scene: "OwnBrain" },
        );
        const b3 = await rememberTool(
          { adapter: backend.adapter, auth },
          { content: "Pre B3", scene: "OwnBrain" },
        );
        const c3 = await rememberTool(
          { adapter: backend.adapter, auth },
          { content: "Pre C3", scene: "OwnBrain" },
        );
        const c3a = await rememberTool(
          { adapter: backend.adapter, auth },
          { content: "Pre C3", scene: "OwnBrain", supersedes: a3.id },
        );
        const c3b = await rememberTool(
          { adapter: backend.adapter, auth },
          { content: "Pre C3", scene: "OwnBrain", supersedes: b3.id },
        );
        expect(c3a.id).toBe(c3.id);
        expect(c3b.id).toBe(c3.id);

        const rows = await backend.reopenAndReadAll();
        expect(rows.find((r) => r.id === a1.id)?.superseded_by).toBe(c1a.id);
        expect(rows.find((r) => r.id === b1.id)?.superseded_by).toBe(c1a.id);
        expect(rows.find((r) => r.id === a2.id)?.superseded_by).toBe(c2b.id);
        expect(rows.find((r) => r.id === b2.id)?.superseded_by).toBe(c2b.id);
        expect(rows.find((r) => r.id === a3.id)?.superseded_by).toBe(c3.id);
        expect(rows.find((r) => r.id === b3.id)?.superseded_by).toBe(c3.id);
      } finally {
        await backend.close();
      }
    };

    await runOnBackend(createSqliteBackend(tempDirs));
    await runOnBackend(createD1Backend(proxy!.env.DB));
  }, 45_000);

  it("Review Round 2 Blocker 2: simultaneous release on ONE shared connection (direct adapter & Hono HTTP POST /api/memories) succeeds without nested-transaction errors (SQLite & local D1)", async () => {
    const auth = createLocalStdioAuthContext();

    const runOnBackend = async (createBackend: () => Promise<RawSqlBackend>) => {
      // 2a. Direct shared adapter simultaneous release (both callers enter rememberMemoryAtomic together)
      const backendDirect = await createBackend();
      try {
        const a = await rememberTool(
          { adapter: backendDirect.adapter, auth },
          { content: "Shared-conn A", scene: "OwnBrain" },
        );
        const b = await rememberTool(
          { adapter: backendDirect.adapter, auth },
          { content: "Shared-conn B", scene: "OwnBrain" },
        );

        const barrierAdapter = wrapWithSimultaneousReleaseBarrier(
          backendDirect.adapter,
          2,
        );
        const cContent = "Shared-conn unified C";
        const [rA, rB] = await Promise.all([
          rememberTool(
            { adapter: barrierAdapter, auth },
            { content: cContent, scene: "OwnBrain", supersedes: a.id },
          ),
          rememberTool(
            { adapter: barrierAdapter, auth },
            { content: cContent, scene: "OwnBrain", supersedes: b.id },
          ),
        ]);

        expect(rA.id).toBe(rB.id);
        expect([rA.duplicate, rB.duplicate].sort()).toEqual([false, true]);
        const rows = await backendDirect.reopenAndReadAll();
        const cRows = rows.filter((r) => r.content === cContent);
        expect(cRows).toHaveLength(1);
        expect(cRows[0]!.superseded_by).toBeNull();
        expect(rows.find((r) => r.id === a.id)?.superseded_by).toBe(rA.id);
        expect(rows.find((r) => r.id === b.id)?.superseded_by).toBe(rA.id);
      } finally {
        await backendDirect.close();
      }

      // 2b. Two simultaneous HTTP POST /api/memories through Hono sharing ONE adapter (expect 201 + 200, NEVER 500)
      const backendHttp = await createBackend();
      try {
        const fixedNow = () => new Date("2026-12-14T12:00:00.000Z");
        const rwToken = await createDeviceToken(
          backendHttp.adapter,
          {
            name: "concurrent-http-rw",
            allowed_scenes: ["OwnBrain"],
            permissions: "read_write",
            expires_at: "2027-12-14T00:00:00.000Z",
          },
          { now: fixedNow() },
        );
        const a = await rememberTool(
          { adapter: backendHttp.adapter, auth, now: fixedNow },
          { content: "HTTP shared-conn A", scene: "OwnBrain" },
        );
        const b = await rememberTool(
          { adapter: backendHttp.adapter, auth, now: fixedNow },
          { content: "HTTP shared-conn B", scene: "OwnBrain" },
        );

        const barrierAdapter = wrapWithSimultaneousReleaseBarrier(
          backendHttp.adapter,
          2,
        );
        const app = createHttpApp({ adapter: barrierAdapter, now: fixedNow });
        const cContent = "HTTP shared-conn unified C";

        const [res1, res2] = await Promise.all([
          app.request("http://localhost/api/memories", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${rwToken.token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              content: cContent,
              scene: "OwnBrain",
              supersedes: a.id,
            }),
          }),
          app.request("http://localhost/api/memories", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${rwToken.token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              content: cContent,
              scene: "OwnBrain",
              supersedes: b.id,
            }),
          }),
        ]);

        expect([res1.status, res2.status].sort()).toEqual([200, 201]);
        const body1 = (await res1.json()) as { id: string; duplicate: boolean };
        const body2 = (await res2.json()) as { id: string; duplicate: boolean };
        expect(body1.id).toBe(body2.id);

        const rows = await backendHttp.reopenAndReadAll();
        const cRows = rows.filter((r) => r.content === cContent);
        expect(cRows).toHaveLength(1);
        expect(cRows[0]!.superseded_by).toBeNull();
        expect(rows.find((r) => r.id === a.id)?.superseded_by).toBe(body1.id);
        expect(rows.find((r) => r.id === b.id)?.superseded_by).toBe(body1.id);
      } finally {
        await backendHttp.close();
      }
    };

    await runOnBackend(createSqliteBackend(tempDirs));
    await runOnBackend(createD1Backend(proxy!.env.DB));
  }, 45_000);

  it("Finding 1 (multi-process): two real OS MCP stdio processes sharing one SQLite file preserve both A -> C and B -> C across 6 concurrent rounds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ownbrain-p405-2stdio-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "shared.db");

    const cacheRoot = join(process.cwd(), "node_modules", ".cache");
    mkdirSync(cacheRoot, { recursive: true });
    const buildDir = mkdtempSync(join(cacheRoot, "ownbrain-p405-stdio-build-"));
    tempDirs.push(buildDir);

    const tscBin = join(
      process.cwd(),
      "node_modules",
      "typescript",
      "bin",
      "tsc",
    );
    execFileSync(
      process.execPath,
      [tscBin, "-p", "tsconfig.build.json", "--outDir", buildDir],
      { cwd: process.cwd(), stdio: "pipe" },
    );

    const cliEntry = join(buildDir, "cli", "index.js");
    const t1 = new StdioClientTransport({
      command: process.execPath,
      args: [cliEntry, "stdio", "--db", dbPath],
      stderr: "pipe",
    });
    const t2 = new StdioClientTransport({
      command: process.execPath,
      args: [cliEntry, "stdio", "--db", dbPath],
      stderr: "pipe",
    });
    const c1 = new Client({ name: "stdio-proc-1", version: "1.0.0" });
    const c2 = new Client({ name: "stdio-proc-2", version: "1.0.0" });

    await Promise.all([c1.connect(t1), c2.connect(t2)]);
    try {
      for (let round = 1; round <= 6; round++) {
        const a = parseToolJson<{ id: string }>(
          (await c1.callTool({
            name: "remember",
            arguments: { content: `Proc A round ${round}`, scene: "Shared" },
          })) as never,
        );
        const b = parseToolJson<{ id: string }>(
          (await c2.callTool({
            name: "remember",
            arguments: { content: `Proc B round ${round}`, scene: "Shared" },
          })) as never,
        );

        const cContent = `Proc unified C round ${round}`;
        const [r1, r2] = await Promise.all([
          c1.callTool({
            name: "remember",
            arguments: {
              content: cContent,
              scene: "Shared",
              supersedes: a.id,
            },
          }),
          c2.callTool({
            name: "remember",
            arguments: {
              content: cContent,
              scene: "Shared",
              supersedes: b.id,
            },
          }),
        ]);
        const p1 = parseToolJson<{ id: string }>(r1 as never);
        const p2 = parseToolJson<{ id: string }>(r2 as never);
        expect(p1.id).toBe(p2.id);

        // Reopen SQLite independently to verify persisted state
        const verifyAdapter = new SQLiteAdapter(dbPath);
        await verifyAdapter.init();
        try {
          const list = await verifyAdapter.listMemories({
            allowedScenes: ["*"],
            includeSuperseded: true,
            limit: 1000,
            offset: 0,
          });
          const cMatches = list.items.filter((m) => m.content === cContent);
          expect(cMatches).toHaveLength(1);
          expect(cMatches[0]!.superseded_by).toBeNull();
          expect(list.items.find((m) => m.id === a.id)?.superseded_by).toBe(
            p1.id,
          );
          expect(list.items.find((m) => m.id === b.id)?.superseded_by).toBe(
            p1.id,
          );
        } finally {
          await verifyAdapter.close();
        }
      }
    } finally {
      await Promise.all([c1.close(), c2.close()]);
    }
  }, 60_000);

  it("Finding 4 & Review Conditions 1–2: rolls back mid-step link failures (create & reactivate), keeps lost-response retries 100% no-op on updated_at/version/hash, and aborts on non-Q3 ID collision (SQLite & local D1)", async () => {
    const auth = createLocalStdioAuthContext();

    const runOnBackend = async (createBackend: () => Promise<RawSqlBackend>) => {
      const backend = await createBackend();
      try {
        const t0 = () => new Date("2026-12-14T10:00:00.000Z");
        const t1 = () => new Date("2026-12-14T10:01:00.000Z");
        const t2 = () => new Date("2026-12-14T10:05:00.000Z");
        const t3 = () => new Date("2026-12-14T10:06:00.000Z");

        const a = await rememberTool(
          { adapter: backend.adapter, auth, now: t0 },
          { content: "Active A for fault test", scene: "OwnBrain", priority: 80 },
        );
        const b = await rememberTool(
          { adapter: backend.adapter, auth, now: t0 },
          { content: "Active B for later link", scene: "OwnBrain", priority: 80 },
        );

        // Inject DB trigger that fails ONLY when linking A -> C (simulates mid-step failure after C insert/reactivate)
        await backend.execRaw(`
          CREATE TRIGGER test_fail_link
          BEFORE UPDATE OF superseded_by ON memories
          WHEN NEW.id = '${a.id}' AND NEW.superseded_by IS NOT NULL
          BEGIN
            SELECT RAISE(ABORT, 'Injected mid-step link failure');
          END;
        `);

        // 4a. Fault during CREATE C + link A -> C -> MUST rollback C cleanly!
        const verBeforeCreate = await backend.getVersion();
        const hashBeforeCreate = await backend.getSnapshotHash();
        await expect(
          rememberTool(
            { adapter: backend.adapter, auth, now: t1 },
            {
              content: "New C that must rollback",
              scene: "OwnBrain",
              supersedes: a.id,
            },
          ),
        ).rejects.toThrow(/Injected mid-step link failure/i);

        expect(await backend.getVersion()).toBe(verBeforeCreate);
        expect(await backend.getSnapshotHash()).toBe(hashBeforeCreate);
        const afterCreateFail = await backend.reopenAndReadAll();
        expect(
          afterCreateFail.some((r) => r.content === "New C that must rollback"),
        ).toBe(false);
        expect(afterCreateFail.find((r) => r.id === a.id)?.superseded_by).toBeNull();

        // 4b. Fault during REACTIVATE superseded C + link A -> C -> MUST rollback reactivation cleanly!
        const supC = await rememberTool(
          { adapter: backend.adapter, auth, now: t0 },
          { content: "Superseded C to reactivate", scene: "OwnBrain", priority: 60 },
        );
        const holder = await rememberTool(
          { adapter: backend.adapter, auth, now: t0 },
          {
            content: "Holder superseding C",
            scene: "OwnBrain",
            supersedes: supC.id,
          },
        );
        expect((await backend.adapter.getMemoryById(supC.id))?.superseded_by).toBe(
          holder.id,
        );

        const verBeforeReactivate = await backend.getVersion();
        const hashBeforeReactivate = await backend.getSnapshotHash();
        await expect(
          rememberTool(
            { adapter: backend.adapter, auth, now: t1 },
            {
              content: "Superseded C to reactivate",
              scene: "OwnBrain",
              priority: 95,
              supersedes: a.id,
            },
          ),
        ).rejects.toThrow(/Injected mid-step link failure/i);

        expect(await backend.getVersion()).toBe(verBeforeReactivate);
        expect(await backend.getSnapshotHash()).toBe(hashBeforeReactivate);
        const supCAfterFail = await backend.adapter.getMemoryById(supC.id);
        expect(supCAfterFail?.superseded_by).toBe(holder.id);
        expect(supCAfterFail?.priority).toBe(60);
        expect((await backend.adapter.getMemoryById(a.id))?.superseded_by).toBeNull();

        // Drop fault trigger
        await backend.execRaw("DROP TRIGGER IF EXISTS test_fail_link;");

        // Condition 1: Succeed at t1 (simulate lost response), then retry exact same call at LATER timestamp t2!
        const firstOk = await rememberTool(
          { adapter: backend.adapter, auth, now: t1 },
          {
            content: "Idempotent C target",
            scene: "OwnBrain",
            supersedes: a.id,
          },
        );
        expect(firstOk.duplicate).toBe(false);
        const aAfterFirst = await backend.adapter.getMemoryById(a.id);
        const cAfterFirst = await backend.adapter.getMemoryById(firstOk.id);
        const verAfterFirst = await backend.getVersion();
        const hashAfterFirst = await backend.getSnapshotHash();
        expect(aAfterFirst?.superseded_by).toBe(firstOk.id);
        expect(aAfterFirst?.updated_at).toBe(t1().toISOString());

        // Retry with NEW timestamp t2 and NO intervening changes -> MUST be 100% no-op on DB!
        const retryRes = await rememberTool(
          { adapter: backend.adapter, auth, now: t2 },
          {
            content: "Idempotent C target",
            scene: "OwnBrain",
            supersedes: a.id,
          },
        );
        expect(retryRes.duplicate).toBe(true);
        expect(retryRes.id).toBe(firstOk.id);
        expect(await backend.getVersion()).toBe(verAfterFirst);
        expect(await backend.getSnapshotHash()).toBe(hashAfterFirst);
        expect((await backend.adapter.getMemoryById(a.id))?.updated_at).toBe(
          aAfterFirst?.updated_at,
        );
        expect((await backend.adapter.getMemoryById(firstOk.id))?.updated_at).toBe(
          cAfterFirst?.updated_at,
        );

        // Even though C already exists, linking an UNLINKED B -> C MUST still work!
        const linkB = await rememberTool(
          { adapter: backend.adapter, auth, now: t3 },
          {
            content: "Idempotent C target",
            scene: "OwnBrain",
            supersedes: b.id,
          },
        );
        expect(linkB.duplicate).toBe(true);
        expect(linkB.id).toBe(firstOk.id);
        expect((await backend.adapter.getMemoryById(b.id))?.superseded_by).toBe(
          firstOk.id,
        );

        // Condition 2: Colliding ID with a DIFFERENT Q3 key MUST throw & rollback (never silently report duplicate!)
        const activeOther = await rememberTool(
          { adapter: backend.adapter, auth, now: t0 },
          { content: "Unrelated active target for ID collision", scene: "OwnBrain" },
        );
        const verBeforeCollision = await backend.getVersion();
        const hashBeforeCollision = await backend.getSnapshotHash();

        const collidingContent = "Completely different content with colliding ID";
        await expect(
          backend.adapter.rememberMemoryAtomic({
            record: {
              id: holder.id, // COLLIDES with existing `holder.id`, DIFFERENT Q3 content_hash!
              content: collidingContent,
              type: "fact",
              scene: "OwnBrain",
              priority: 80,
              device: null,
              client: null,
              content_normalized: normalizeForSearch(collidingContent),
              content_hash: await computeContentHash(collidingContent),
              superseded_by: null,
              created_at: t3().toISOString(),
              updated_at: t3().toISOString(),
            },
            sceneKey: canonicalizeScene("OwnBrain"),
            supersedesId: activeOther.id,
            expectedSupersedesSceneKey: canonicalizeScene("OwnBrain"),
          }),
        ).rejects.toThrow();

        expect(await backend.getVersion()).toBe(verBeforeCollision);
        expect(await backend.getSnapshotHash()).toBe(hashBeforeCollision);
        expect(
          (await backend.adapter.getMemoryById(activeOther.id))?.superseded_by,
        ).toBeNull();
        expect((await backend.adapter.getMemoryById(holder.id))?.content).toBe(
          "Holder superseding C",
        );
      } finally {
        await backend.close();
      }
    };

    await runOnBackend(createSqliteBackend(tempDirs));
    await runOnBackend(createD1Backend(proxy!.env.DB));
  }, 45_000);

  it("Finding 1 & 4 invariants: reverse-cycle freedom, self-supersede, Q3 case-insensitive scene race, concurrent target delete/move, and Restore lock (SQLite & local D1)", async () => {
    const auth = createLocalStdioAuthContext();

    const runOnBackend = async (createBackend: () => Promise<RawSqlBackend>) => {
      const backend = await createBackend();
      try {
        const t0 = () => new Date("2026-12-14T11:00:00.000Z");
        const t1 = () => new Date("2026-12-14T11:01:00.000Z");

        // 1. Reverse-cycle: C -> A, then remember(C, supersedes: A) -> C active, A -> C (zero cycle!)
        const cOld = await rememberTool(
          { adapter: backend.adapter, auth, now: t0 },
          { content: "Reverse cycle C", scene: "OwnBrain" },
        );
        const aNew = await rememberTool(
          { adapter: backend.adapter, auth, now: t0 },
          {
            content: "Reverse cycle A",
            scene: "OwnBrain",
            supersedes: cOld.id,
          },
        );
        expect((await backend.adapter.getMemoryById(cOld.id))?.superseded_by).toBe(
          aNew.id,
        );

        const flipped = await rememberTool(
          { adapter: backend.adapter, auth, now: t1 },
          {
            content: "Reverse cycle C",
            scene: "OwnBrain",
            supersedes: aNew.id,
          },
        );
        expect(flipped.id).toBe(cOld.id);
        expect((await backend.adapter.getMemoryById(cOld.id))?.superseded_by).toBeNull();
        expect((await backend.adapter.getMemoryById(aNew.id))?.superseded_by).toBe(
          cOld.id,
        );

        // 2. Self-supersede on active record -> stays active with zero version bump!
        const verBeforeSelf = await backend.getVersion();
        const selfRes = await rememberTool(
          { adapter: backend.adapter, auth, now: () => new Date("2026-12-14T11:02:00.000Z") },
          {
            content: "Reverse cycle C",
            scene: "OwnBrain",
            supersedes: cOld.id,
          },
        );
        expect(selfRes.id).toBe(cOld.id);
        expect((await backend.adapter.getMemoryById(cOld.id))?.superseded_by).toBeNull();
        expect(await backend.getVersion()).toBe(verBeforeSelf);

        // 3. Q3 case-insensitive Vietnamese scene race ("Dự Án" vs "dự án")
        const vnA = await rememberTool(
          { adapter: backend.adapter, auth, now: t0 },
          { content: "Bản cũ A", scene: "Dự Án" },
        );
        const vnB = await rememberTool(
          { adapter: backend.adapter, auth, now: t0 },
          { content: "Bản cũ B", scene: "dự án" },
        );
        const { adapter0, adapter1 } = wrapWithDeterministicBarrier(
          backend.adapter,
          0,
        );
        const [vnR1, vnR2] = await Promise.all([
          rememberTool(
            { adapter: adapter0, auth, now: t1 },
            { content: "Bản mới C tiếng Việt", scene: "Dự Án", supersedes: vnA.id },
          ),
          rememberTool(
            { adapter: adapter1, auth, now: t1 },
            { content: "Bản mới C tiếng Việt", scene: "dự án", supersedes: vnB.id },
          ),
        ]);
        expect(vnR1.id).toBe(vnR2.id);
        expect((await backend.adapter.getMemoryById(vnA.id))?.superseded_by).toBe(
          vnR1.id,
        );
        expect((await backend.adapter.getMemoryById(vnB.id))?.superseded_by).toBe(
          vnR1.id,
        );

        // 4. Concurrent target delete / scene move between Core pre-check and atomic write -> MemoryNotFoundError & 0 rows inserted!
        const doomed = await rememberTool(
          { adapter: backend.adapter, auth, now: t0 },
          { content: "Target deleted mid-flight", scene: "OwnBrain" },
        );
        const deleteMidFlightProxy: StorageAdapter = new Proxy(backend.adapter, {
          get(target, prop, receiver) {
            if (prop === "resolveCanonicalScene") {
              return async (scene: string) => {
                const res = await target.resolveCanonicalScene(scene);
                await target.deleteMemory(doomed.id);
                return res;
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        await expect(
          rememberTool(
            { adapter: deleteMidFlightProxy, auth, now: t1 },
            {
              content: "Orphan C must not be created after target delete",
              scene: "OwnBrain",
              supersedes: doomed.id,
            },
          ),
        ).rejects.toBeInstanceOf(MemoryNotFoundError);
        const listed = await listMemoriesTool(
          { adapter: backend.adapter, auth },
          { include_superseded: true },
        );
        expect(
          listed.items.some(
            (m) => m.content === "Orphan C must not be created after target delete",
          ),
        ).toBe(false);

        const movedTarget = await rememberTool(
          { adapter: backend.adapter, auth, now: t0 },
          { content: "Target moved to another scene mid-flight", scene: "OwnBrain" },
        );
        const moveMidFlightProxy: StorageAdapter = new Proxy(backend.adapter, {
          get(target, prop, receiver) {
            if (prop === "resolveCanonicalScene") {
              return async (scene: string) => {
                const res = await target.resolveCanonicalScene(scene);
                await updateMemoryTool(
                  { adapter: target, auth, now: t1 },
                  { id: movedTarget.id, scene: "SecretScene" },
                );
                return res;
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        await expect(
          rememberTool(
            { adapter: moveMidFlightProxy, auth, now: t1 },
            {
              content: "Orphan C must not be created after target scene move",
              scene: "OwnBrain",
              supersedes: movedTarget.id,
            },
          ),
        ).rejects.toBeInstanceOf(MemoryNotFoundError);
        const listed2 = await listMemoriesTool(
          { adapter: backend.adapter, auth },
          { include_superseded: true },
        );
        expect(
          listed2.items.some(
            (m) =>
              m.content === "Orphan C must not be created after target scene move",
          ),
        ).toBe(false);
      } finally {
        await backend.close();
      }

      // 5. Active Restore lock blocks rememberTool & rememberMemoryAtomic with 0 rows committed
      const lockedBackend = await createBackend();
      try {
        await lockedBackend.adapter.startOrResumeRestoreSession({
          id: "rst_lock_test_01",
          file_fingerprint: "a".repeat(64),
          batch_size: 100,
          max_batch_bytes: 512 * 1024,
          total_items: 1,
          total_batches: 1,
          expected_active_count: 1,
          expected_links_count: 0,
          expected_manifest_hash: "b".repeat(64),
          require_source_check: false,
          source_scope_scene: null,
          now_iso: "2026-12-14T11:10:00.000Z",
        });
        await expect(
          rememberTool(
            { adapter: lockedBackend.adapter, auth },
            { content: "Blocked by restore lock", scene: "General" },
          ),
        ).rejects.toBeInstanceOf(RestoreInProgressError);
        const blockedContent = "Blocked direct atomic write";
        await expect(
          lockedBackend.adapter.rememberMemoryAtomic({
            record: {
              id: "mem_blocked_restore_01",
              content: blockedContent,
              type: "fact",
              scene: "General",
              priority: 80,
              device: null,
              client: null,
              content_normalized: normalizeForSearch(blockedContent),
              content_hash: await computeContentHash(blockedContent),
              superseded_by: null,
              created_at: "2026-12-14T11:10:01.000Z",
              updated_at: "2026-12-14T11:10:01.000Z",
            },
            sceneKey: canonicalizeScene("General"),
          }),
        ).rejects.toBeInstanceOf(RestoreInProgressError);
        // Verify zero rows were committed while locked
        const snap = await lockedBackend.adapter.readRestoreSnapshot("rst_lock_test_01");
        expect(snap?.memories).toHaveLength(0);
      } finally {
        await lockedBackend.close();
      }
    };

    await runOnBackend(createSqliteBackend(tempDirs));
    await runOnBackend(createD1Backend(proxy!.env.DB));
  }, 45_000);

  it("Review Condition 3: measures exact local D1 calls, SQL statement count, and max bind params across all 6 remember scenarios", async () => {
    const auth = createLocalStdioAuthContext();
    await resetD1(proxy!.env.DB);

    // Transparent D1 instrumentation wrapper
    let d1RoundTrips = 0;
    let batchCalls = 0;
    let batchSqlStatements = 0;
    let maxBindParams = 0;
    const stmtBindCounts = new WeakMap<object, number>();

    const wrapStmt = (
      stmt: D1PreparedStatementLike,
      bindCount = 0,
    ): D1PreparedStatementLike => {
      const wrapped: D1PreparedStatementLike = {
        bind(...values: unknown[]) {
          const next = stmt.bind(...values);
          return wrapStmt(next, values.length);
        },
        async all<T>() {
          d1RoundTrips += 1;
          maxBindParams = Math.max(maxBindParams, bindCount);
          return stmt.all<T>();
        },
        async first<T>() {
          d1RoundTrips += 1;
          maxBindParams = Math.max(maxBindParams, bindCount);
          return stmt.first<T>();
        },
        async run() {
          d1RoundTrips += 1;
          maxBindParams = Math.max(maxBindParams, bindCount);
          return stmt.run();
        },
      };
      // Attach raw statement for real D1.batch() while remembering its bind param count
      (wrapped as unknown as { __raw: D1PreparedStatementLike }).__raw = stmt;
      stmtBindCounts.set(wrapped, bindCount);
      return wrapped;
    };

    const instrumentedDb: D1DatabaseLike = {
      prepare(query: string) {
        return wrapStmt(proxy!.env.DB.prepare(query), 0);
      },
      async batch<T>(statements: D1PreparedStatementLike[]) {
        d1RoundTrips += 1;
        batchCalls += 1;
        batchSqlStatements += statements.length;
        const rawStmts = statements.map((s) => {
          const bc = stmtBindCounts.get(s) ?? 0;
          maxBindParams = Math.max(maxBindParams, bc);
          return (
            (s as unknown as { __raw?: D1PreparedStatementLike }).__raw ?? s
          );
        });
        return proxy!.env.DB.batch<T>(rawStmts);
      },
    };

    const adapter = new D1Adapter(instrumentedDb);
    await adapter.init();

    const measure = async <T>(label: string, fn: () => Promise<T>) => {
      d1RoundTrips = 0;
      batchCalls = 0;
      batchSqlStatements = 0;
      maxBindParams = 0;
      const result = await fn();
      const metrics = {
        label,
        d1RoundTrips,
        batchCalls,
        batchSqlStatements,
        maxBindParams,
      };
      console.log(
        `[P4_05_D1_METRICS] scenario=${label} round_trips=${d1RoundTrips} batch_calls=${batchCalls} batch_sql_stmts=${batchSqlStatements} max_bind_params=${maxBindParams}`,
      );
      expect(maxBindParams).toBeLessThanOrEqual(100);
      expect(d1RoundTrips).toBeLessThanOrEqual(5);
      return { result, metrics };
    };

    // Seed helper targets A1, A2, A3
    const a1 = await rememberTool(
      { adapter, auth },
      { content: "Metric target A1", scene: "Metrics" },
    );
    const a2 = await rememberTool(
      { adapter, auth },
      { content: "Metric target A2", scene: "Metrics" },
    );
    const a3 = await rememberTool(
      { adapter, auth },
      { content: "Metric target A3", scene: "Metrics" },
    );
    const supTargetNoSup = await rememberTool(
      { adapter, auth },
      { content: "Metric reactivate without supersedes", scene: "Metrics" },
    );
    await updateMemoryTool(
      { adapter, auth },
      { id: supTargetNoSup.id, superseded_by: a1.id },
    );
    const supTargetWithSup = await rememberTool(
      { adapter, auth },
      { content: "Metric reactivate with supersedes", scene: "Metrics" },
    );
    await updateMemoryTool(
      { adapter, auth },
      { id: supTargetWithSup.id, superseded_by: a1.id },
    );

    // 1. Create without supersedes
    const m1 = await measure("create_no_supersedes", () =>
      rememberTool(
        { adapter, auth },
        { content: "Metric create plain", scene: "Metrics" },
      ),
    );
    expect(m1.result.duplicate).toBe(false);

    // 2. Create with supersedes
    const m2 = await measure("create_with_supersedes", () =>
      rememberTool(
        { adapter, auth },
        {
          content: "Metric create with supersedes",
          scene: "Metrics",
          supersedes: a1.id,
        },
      ),
    );
    expect(m2.result.duplicate).toBe(false);

    // 3. Duplicate without supersedes
    const m3 = await measure("duplicate_no_supersedes", () =>
      rememberTool(
        { adapter, auth },
        { content: "Metric create plain", scene: "Metrics" },
      ),
    );
    expect(m3.result.duplicate).toBe(true);

    // 4a. Duplicate with supersedes (new link B -> C)
    const m4a = await measure("duplicate_with_supersedes_link", () =>
      rememberTool(
        { adapter, auth },
        {
          content: "Metric create with supersedes",
          scene: "Metrics",
          supersedes: a2.id,
        },
      ),
    );
    expect(m4a.result.duplicate).toBe(true);

    // 4b. Duplicate with supersedes (idempotent retry A -> C already linked)
    const m4b = await measure("duplicate_with_supersedes_retry", () =>
      rememberTool(
        { adapter, auth },
        {
          content: "Metric create with supersedes",
          scene: "Metrics",
          supersedes: a1.id,
        },
      ),
    );
    expect(m4b.result.duplicate).toBe(true);

    // 5. Reactivate without supersedes
    const m5 = await measure("reactivate_no_supersedes", () =>
      rememberTool(
        { adapter, auth },
        { content: "Metric reactivate without supersedes", scene: "Metrics" },
      ),
    );
    expect(m5.result.duplicate).toBe(false);

    // 6. Reactivate with supersedes
    const m6 = await measure("reactivate_with_supersedes", () =>
      rememberTool(
        { adapter, auth },
        {
          content: "Metric reactivate with supersedes",
          scene: "Metrics",
          supersedes: a3.id,
        },
      ),
    );
    expect(m6.result.duplicate).toBe(false);
  }, 30_000);
});
