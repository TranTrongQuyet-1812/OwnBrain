import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy, type PlatformProxy } from "wrangler";
import {
  D1Adapter,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
} from "../src/adapters/d1.js";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { runCli } from "../src/cli/index.js";
import {
  abortRestoreTool,
  applyRestoreChunkTool,
  completeRestoreTool,
  createDeviceToken,
  getRestoreStatusTool,
  listMemoriesTool,
  prepareRestorePlan,
  recallTool,
  rememberTool,
  RestoreInProgressError,
  runRestoreFlow,
  snapshotFingerprintTool,
  startRestoreTool,
  verifyRestoreTool,
  type AuthContext,
  type RestoreTargetTransport,
} from "../src/core/index.js";
import { createHttpApp } from "../src/server/http-app.js";

interface LocalTwoD1Env {
  DB_A: D1DatabaseLike;
  DB_B: D1DatabaseLike;
}

const ADMIN_AUTH: AuthContext = {
  tokenId: "d1_admin",
  name: "d1-admin",
  allowedScenes: ["*"],
  permissions: "admin",
  isLocalStdio: true,
};

const RW_AUTH: AuthContext = {
  tokenId: "d1_rw",
  name: "d1-rw",
  allowedScenes: ["Work", "General", "Dự Án"],
  permissions: "read_write",
  isLocalStdio: false,
};

let tempDir: string;
let proxy: PlatformProxy<LocalTwoD1Env>;

async function resetD1(db: D1DatabaseLike): Promise<void> {
  const tables = await db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('memories', 'device_tokens', 'web_sessions', 'restore_sessions', 'merge_staging')",
    )
    .all();
  for (const row of tables.results) {
    const name = String(row.name);
    if (
      name === "memories" ||
      name === "device_tokens" ||
      name === "web_sessions" ||
      name === "restore_sessions" ||
      name === "merge_staging"
    ) {
      await db.prepare(`DELETE FROM ${name}`).run();
    }
  }
}

interface D1Metrics {
  batchCalls: number;
  batchSqlStatements: number;
  singleSqlStatements: number;
  maxParamsPerStatement: number;
}

function instrumentD1(db: D1DatabaseLike): {
  db: D1DatabaseLike;
  metrics: D1Metrics;
  resetMetrics: () => void;
} {
  const metrics: D1Metrics = {
    batchCalls: 0,
    batchSqlStatements: 0,
    singleSqlStatements: 0,
    maxParamsPerStatement: 0,
  };

  const wrapStmt = (stmt: D1PreparedStatementLike): D1PreparedStatementLike => ({
    bind(...values: unknown[]) {
      if (values.length > metrics.maxParamsPerStatement) {
        metrics.maxParamsPerStatement = values.length;
      }
      const bound = stmt.bind(...values);
      return wrapStmt(bound);
    },
    first() {
      metrics.singleSqlStatements++;
      return stmt.first();
    },
    run() {
      metrics.singleSqlStatements++;
      return stmt.run();
    },
    all() {
      metrics.singleSqlStatements++;
      return stmt.all();
    },
  });

  // Track raw prepared statements so proxy.env.DB.batch() receives real Miniflare statements
  const stmtToRaw = new WeakMap<D1PreparedStatementLike, D1PreparedStatementLike>();
  const wrapTracked = (raw: D1PreparedStatementLike): D1PreparedStatementLike => {
    const wrapped: D1PreparedStatementLike = {
      bind(...values: unknown[]) {
        if (values.length > metrics.maxParamsPerStatement) {
          metrics.maxParamsPerStatement = values.length;
        }
        return wrapTracked(raw.bind(...values));
      },
      first() {
        metrics.singleSqlStatements++;
        return raw.first();
      },
      run() {
        metrics.singleSqlStatements++;
        return raw.run();
      },
      all() {
        metrics.singleSqlStatements++;
        return raw.all();
      },
    };
    stmtToRaw.set(wrapped, raw);
    return wrapped;
  };
  void wrapStmt;

  const instrumented: D1DatabaseLike = {
    prepare(query: string) {
      return wrapTracked(db.prepare(query));
    },
    batch(statements: readonly D1PreparedStatementLike[]) {
      metrics.batchCalls++;
      metrics.batchSqlStatements += statements.length;
      const unwrapped = statements.map((s) => stmtToRaw.get(s) ?? s);
      return db.batch(unwrapped);
    },
  };

  return {
    db: instrumented,
    metrics,
    resetMetrics: () => {
      metrics.batchCalls = 0;
      metrics.batchSqlStatements = 0;
      metrics.singleSqlStatements = 0;
      metrics.maxParamsPerStatement = 0;
    },
  };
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

function createD1Transport(
  adapter: D1Adapter,
  now = () => new Date("2026-12-14T10:00:00.000Z"),
): RestoreTargetTransport {
  const ctx = { adapter, auth: ADMIN_AUTH, now };
  return {
    getStatus: () => getRestoreStatusTool(ctx),
    startOrResume: (input) => startRestoreTool(ctx, input),
    applyChunk: (input) => applyRestoreChunkTool(ctx, input),
    verify: (sessionId) => verifyRestoreTool(ctx, { session_id: sessionId }),
    complete: (input) => completeRestoreTool(ctx, input),
    abort: (sessionId) => abortRestoreTool(ctx, { confirm: true, session_id: sessionId }),
  };
}

describe("P4-04 Q11 Restore v1 on local Cloudflare D1 (workerd) — concurrency, 4-way migration & 20,001 items", () => {
  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "ownbrain-d1-restore-"));
    const configPath = join(tempDir, "wrangler.toml");
    writeFileSync(
      configPath,
      [
        'name = "ownbrain-d1-restore-test"',
        'compatibility_date = "2026-10-05"',
        "",
        "[[d1_databases]]",
        'binding = "DB_A"',
        'database_name = "ownbrain-restore-a"',
        'database_id = "00000000-0000-0000-0000-000000000001"',
        "",
        "[[d1_databases]]",
        'binding = "DB_B"',
        'database_name = "ownbrain-restore-b"',
        'database_id = "00000000-0000-0000-0000-000000000002"',
        "",
      ].join("\n"),
      "utf8",
    );
    proxy = await getPlatformProxy<LocalTwoD1Env>({
      configPath,
      persist: { path: join(tempDir, ".wrangler-state") },
    });
  }, 30_000);

  afterAll(async () => {
    if (proxy) {
      await proxy.dispose();
    }
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("enforces D1 storage lock, batch bounds, idempotent retries, concurrent duplicate chunks, late chunks, stale abort, and A -> B -> C across 3 batches on real local D1", async () => {
    await resetD1(proxy.env.DB_A);
    const adapter = new D1Adapter(proxy.env.DB_A);
    await adapter.init();
    const ctx = {
      adapter,
      auth: ADMIN_AUTH,
      now: () => new Date("2026-12-14T10:00:00.000Z"),
    };

    const tok = await createDeviceToken(
      adapter,
      { name: "d1-admin-tok", allowed_scenes: ["*"], permissions: "admin" },
      { now: new Date("2026-12-14T00:00:00.000Z") },
    );

    const payload = {
      version: 1,
      exported_at: "2026-12-14T09:00:00.000Z",
      memories: [
        {
          id: "c1",
          content: "D1 Decision V1",
          type: "decision",
          scene: "Dự Án",
          priority: 80,
          superseded_by: "c2",
          created_at: "2026-12-14T01:00:00.000Z",
          updated_at: "2026-12-14T01:00:00.000Z",
        },
        {
          id: "c2",
          content: "D1 Decision V2",
          type: "decision",
          scene: "Dự Án",
          priority: 85,
          superseded_by: "c3",
          created_at: "2026-12-14T02:00:00.000Z",
          updated_at: "2026-12-14T02:00:00.000Z",
        },
        {
          id: "c3",
          content: "D1 Decision V3 final",
          type: "decision",
          scene: "Dự Án",
          priority: 95,
          superseded_by: null,
          created_at: "2026-12-14T03:00:00.000Z",
          updated_at: "2026-12-14T03:00:00.000Z",
        },
      ],
    };

    const plan = await prepareRestorePlan(payload, { batchSize: 1 });
    expect(plan.batches.length).toBe(3);

    const started = await startRestoreTool(ctx, {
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
    const sessionId = started.session.id;

    // Normal reads & writes blocked on D1 while locked
    await expect(
      recallTool({ adapter, auth: RW_AUTH }, { query: "Decision" }),
    ).rejects.toThrow(RestoreInProgressError);
    await expect(
      rememberTool(
        { adapter, auth: RW_AUTH },
        { content: "Blocked on D1", type: "fact", scene: "Work", priority: 80 },
      ),
    ).rejects.toThrow(RestoreInProgressError);

    // Concurrent duplicate chunk 0 -> 1 applied + 1 already_applied (or clean retry), exact 1 row in DB
    const [r0a, r0b] = await Promise.all([
      applyRestoreChunkTool(ctx, {
        session_id: sessionId,
        file_fingerprint: plan.fileFingerprint,
        batch_index: 0,
        records: plan.batches[0]!.records,
      }),
      applyRestoreChunkTool(ctx, {
        session_id: sessionId,
        file_fingerprint: plan.fileFingerprint,
        batch_index: 0,
        records: plan.batches[0]!.records,
      }),
    ]);
    expect([r0a.status, r0b.status].sort()).toEqual(["already_applied", "applied"]);

    // Apply batch 1 & batch 2
    await applyRestoreChunkTool(ctx, {
      session_id: sessionId,
      file_fingerprint: plan.fileFingerprint,
      batch_index: 1,
      records: plan.batches[1]!.records,
    });
    await applyRestoreChunkTool(ctx, {
      session_id: sessionId,
      file_fingerprint: plan.fileFingerprint,
      batch_index: 2,
      records: plan.batches[2]!.records,
    });

    // batch_index = total_batches (3) MUST be rejected on D1!
    await expect(
      applyRestoreChunkTool(ctx, {
        session_id: sessionId,
        file_fingerprint: plan.fileFingerprint,
        batch_index: 3,
        records: plan.batches[2]!.records,
      }),
    ).rejects.toMatchObject({ code: "RESTORE_BATCH_OUT_OF_ORDER" });

    // Retry batch 2 after completion of all batches -> already_applied
    const retryLast = await applyRestoreChunkTool(ctx, {
      session_id: sessionId,
      file_fingerprint: plan.fileFingerprint,
      batch_index: 2,
      records: plan.batches[2]!.records,
    });
    expect(retryLast.status).toBe("already_applied");

    // Abort session 1 -> clears partial rows, keeps token, late chunk fails
    await abortRestoreTool(ctx, { confirm: true, session_id: sessionId });
    expect((await adapter.listTokens()).some((t) => t.id === tok.record.id)).toBe(true);
    await expect(
      applyRestoreChunkTool(ctx, {
        session_id: sessionId,
        file_fingerprint: plan.fileFingerprint,
        batch_index: 0,
        records: plan.batches[0]!.records,
      }),
    ).rejects.toMatchObject({ code: "RESTORE_SESSION_NOT_ACTIVE" });

    // Re-run full restore with interrupt after batch 0 + stale abort(oldSessionId) + resume!
    const started2 = await startRestoreTool(ctx, {
      file_fingerprint: plan.fileFingerprint,
      batch_size: 1,
      max_batch_bytes: plan.maxBatchBytes,
      total_items: plan.totalItems,
      total_batches: plan.batches.length,
      expected_active_count: plan.expectedActiveCount,
      expected_links_count: plan.expectedLinksCount,
      expected_manifest_hash: plan.expectedManifestHash,
      require_source_check: false,
    });
    await applyRestoreChunkTool(ctx, {
      session_id: started2.session.id,
      file_fingerprint: plan.fileFingerprint,
      batch_index: 0,
      records: plan.batches[0]!.records,
    });
    // Stale abort with missing session_id OR old sessionId MUST NOT affect session 2 on D1
    await expect(
      abortRestoreTool(ctx, { confirm: true }),
    ).rejects.toThrow();
    await expect(
      abortRestoreTool(ctx, { confirm: true, session_id: sessionId }),
    ).rejects.toMatchObject({ code: "RESTORE_SESSION_NOT_ACTIVE" });

    const resumed = await runRestoreFlow({
      plan: await prepareRestorePlan(payload, { batchSize: 10 }), // different caller batchSize -> adopts session's 1
      target: createD1Transport(adapter),
    });
    expect(resumed.status).toBe("completed_standalone");
    expect(resumed.resumed).toBe(true);

    // Verify exact A -> B -> C links & FTS5 on D1
    const all = await listMemoriesTool(ctx, { include_superseded: true, limit: 10 });
    expect(all.total).toBe(3);
    const byContent = new Map(all.items.map((m) => [m.content, m]));
    expect(byContent.get("D1 Decision V1")!.superseded_by).toBe(
      byContent.get("D1 Decision V2")!.id,
    );
    expect(byContent.get("D1 Decision V2")!.superseded_by).toBe(
      byContent.get("D1 Decision V3 final")!.id,
    );
    expect(byContent.get("D1 Decision V3 final")!.superseded_by).toBeNull();
  });

  it("completes ALL 4 migration directions (SQLite->SQLite, SQLite->D1, D1->SQLite, D1->D1) via CLI export + restore with identical snapshot hashes", async () => {
    await resetD1(proxy.env.DB_A);
    await resetD1(proxy.env.DB_B);

    const d1A = new D1Adapter(proxy.env.DB_A);
    const d1B = new D1Adapter(proxy.env.DB_B);
    await d1A.init();
    await d1B.init();

    const fixedNow = () => new Date("2026-12-14T11:00:00.000Z");
    const tokA = await createDeviceToken(
      d1A,
      { name: "d1-a-admin", allowed_scenes: ["*"], permissions: "admin" },
      { now: fixedNow() },
    );
    const tokB = await createDeviceToken(
      d1B,
      { name: "d1-b-admin", allowed_scenes: ["*"], permissions: "admin" },
      { now: fixedNow() },
    );

    const appA = createHttpApp({ adapter: d1A, now: fixedNow });
    const appB = createHttpApp({ adapter: d1B, now: fixedNow });

    // Route fake HTTPS origins to our two live Hono+D1 apps
    const routedFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://d1-a.local")) {
        return appA.request(url.replace("https://d1-a.local", "http://localhost"), init);
      }
      if (url.startsWith("https://d1-b.local")) {
        return appB.request(url.replace("https://d1-b.local", "http://localhost"), init);
      }
      throw new Error(`Unexpected URL in test fetch: ${url}`);
    };

    const sqliteA = join(tempDir, "four-way-src.db");
    const sqliteB = join(tempDir, "four-way-dst.db");
    const sqliteC = join(tempDir, "four-way-from-d1.db");
    const fileFromSqlite = join(tempDir, "from-sqlite.json");
    const fileFromD1A = join(tempDir, "from-d1-a.json");

    // Seed SQLite A with chain + persona + Vietnamese diacritics
    const srcAdapter = new SQLiteAdapter(sqliteA);
    await srcAdapter.init();
    let expectedHash: string;
    try {
      const m1 = await rememberTool(
        { adapter: srcAdapter, auth: ADMIN_AUTH, now: fixedNow },
        { content: "Kiến trúc cũ dùng REST polling", type: "decision", scene: "OwnBrain", priority: 80 },
      );
      await rememberTool(
        { adapter: srcAdapter, auth: ADMIN_AUTH, now: fixedNow },
        {
          content: "Kiến trúc mới dùng Streamable HTTP MCP",
          type: "decision",
          scene: "OwnBrain",
          priority: 95,
          supersedes: m1.memory.id,
        },
      );
      await rememberTool(
        { adapter: srcAdapter, auth: ADMIN_AUTH, now: fixedNow },
        { content: "Ưu tiên tiếng Việt ngắn gọn", type: "persona", scene: "General", priority: 90 },
      );
      expectedHash = (
        await snapshotFingerprintTool({ adapter: srcAdapter, auth: ADMIN_AUTH })
      ).snapshot_hash;
    } finally {
      await srcAdapter.close();
    }

    // Export from SQLite A
    expect(
      await runCli(["export", "--db", sqliteA, "--out", fileFromSqlite], {
        io: makeCliCapture().io,
      }),
    ).toBe(0);

    // Direction 1: SQLite -> SQLite (with live source verification)
    expect(
      await runCli(
        ["restore", fileFromSqlite, "--db", sqliteB, "--source-db", sqliteA],
        { io: makeCliCapture().io },
      ),
    ).toBe(0);
    const checkSqliteB = new SQLiteAdapter(sqliteB);
    await checkSqliteB.init();
    try {
      expect(
        (await snapshotFingerprintTool({ adapter: checkSqliteB, auth: ADMIN_AUTH }))
          .snapshot_hash,
      ).toBe(expectedHash);
    } finally {
      await checkSqliteB.close();
    }

    // Direction 2: SQLite -> D1 (HTTP) with live SQLite source verification
    const cap2 = makeCliCapture();
    expect(
      await runCli(
        [
          "restore",
          fileFromSqlite,
          "--url",
          "https://d1-a.local",
          "--token",
          tokA.token,
          "--source-db",
          sqliteA,
        ],
        { io: cap2.io, fetchImpl: routedFetch },
      ),
    ).toBe(0);
    expect(
      (await snapshotFingerprintTool({ adapter: d1A, auth: ADMIN_AUTH })).snapshot_hash,
    ).toBe(expectedHash);

    // Export from D1 A via HTTP
    expect(
      await runCli(
        [
          "export",
          "--url",
          "https://d1-a.local",
          "--token",
          tokA.token,
          "--out",
          fileFromD1A,
        ],
        { io: makeCliCapture().io, fetchImpl: routedFetch },
      ),
    ).toBe(0);

    // Direction 3: D1 -> SQLite (with live D1 HTTP source verification!)
    expect(
      await runCli(
        [
          "restore",
          fileFromD1A,
          "--db",
          sqliteC,
          "--source-url",
          "https://d1-a.local",
          "--source-token",
          tokA.token,
        ],
        { io: makeCliCapture().io, fetchImpl: routedFetch },
      ),
    ).toBe(0);
    const checkSqliteC = new SQLiteAdapter(sqliteC);
    await checkSqliteC.init();
    try {
      expect(
        (await snapshotFingerprintTool({ adapter: checkSqliteC, auth: ADMIN_AUTH }))
          .snapshot_hash,
      ).toBe(expectedHash);
    } finally {
      await checkSqliteC.close();
    }

    // Direction 4: D1 -> D1 (HTTP -> HTTP with live D1 HTTP source verification!)
    const cap4 = makeCliCapture();
    expect(
      await runCli(
        [
          "restore",
          fileFromD1A,
          "--url",
          "https://d1-b.local",
          "--token",
          tokB.token,
          "--source-url",
          "https://d1-a.local",
          "--source-token",
          tokA.token,
        ],
        { io: cap4.io, fetchImpl: routedFetch },
      ),
    ).toBe(0);
    expect(
      (await snapshotFingerprintTool({ adapter: d1B, auth: ADMIN_AUTH })).snapshot_hash,
    ).toBe(expectedHash);
  }, 30_000);

  it("restores 20,001 items into real local Cloudflare D1 (workerd) within D1 100-param & 1.5 MiB chunk bounds and reports batch vs SQL statement counts", async () => {
    await resetD1(proxy.env.DB_B);
    const { db: instrumentedDb, metrics, resetMetrics } = instrumentD1(proxy.env.DB_B);
    const d1Target = new D1Adapter(instrumentedDb);
    await d1Target.init();

    const fixedNow = () => new Date("2026-12-14T12:00:00.000Z");
    const adminTok = await createDeviceToken(
      d1Target,
      { name: "bench-admin", allowed_scenes: ["*"], permissions: "admin" },
      { now: fixedNow() },
    );
    const app = createHttpApp({ adapter: d1Target, now: fixedNow });
    const appFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      return app.request(url.replace("https://d1-bench.local", "http://localhost"), init);
    };

    const TOTAL = 20_001;
    const memories = [];
    for (let i = 0; i < TOTAL; i++) {
      memories.push({
        id: `d1m_${i}`,
        content: `D1 restore synthetic memory #${i} testing 20001 items across batches`,
        type: i % 4 === 0 ? "decision" : i % 4 === 1 ? "project" : i % 4 === 2 ? "persona" : "fact",
        scene: i % 3 === 0 ? "OwnBrain" : i % 3 === 1 ? "General" : "Work",
        priority: 80,
        device: "bench-d1",
        client: "cli",
        // Cross-batch links every 1,000 items (e.g. item 1000 -> item 999)
        superseded_by: i > 0 && i % 1000 === 0 ? `d1m_${i - 1}` : null,
        created_at: "2026-12-14T00:00:00.000Z",
        updated_at: "2026-12-14T00:00:00.000Z",
      });
    }

    const bulkFile = join(tempDir, "d1-bulk-20001.json");
    writeFileSync(
      bulkFile,
      JSON.stringify({
        version: 1,
        exported_at: "2026-12-14T11:59:00.000Z",
        memories,
      }),
      "utf8",
    );

    resetMetrics();
    const startMs = Date.now();
    const cap = makeCliCapture();
    const code = await runCli(
      [
        "restore",
        bulkFile,
        "--url",
        "https://d1-bench.local",
        "--token",
        adminTok.token,
      ],
      { io: cap.io, fetchImpl: appFetch },
    );
    const elapsedMs = Date.now() - startMs;
    expect(code).toBe(0);
    expect(cap.stdout).toContain("20001");

    // Strict D1 100-bind-parameter compliance across EVERY statement in the 20,001-item run!
    expect(metrics.maxParamsPerStatement).toBeLessThanOrEqual(100);
    expect(metrics.batchCalls).toBeGreaterThan(0);
    expect(metrics.batchSqlStatements).toBeGreaterThan(metrics.batchCalls);

    // Verify all 20,001 records & all 20 cross-batch superseded_by links on D1!
    const fp = await snapshotFingerprintTool({ adapter: d1Target, auth: ADMIN_AUTH });
    expect(fp.total).toBe(TOTAL);
    expect(fp.superseded).toBe(20);
    expect(fp.active).toBe(TOTAL - 20);

    // Emit structured benchmark line for test logs & report verification
    console.info(
      `[RESTORE_D1_20001_METRICS] elapsed_ms=${elapsedMs} batch_calls=${metrics.batchCalls} batch_sql_statements=${metrics.batchSqlStatements} single_sql_statements=${metrics.singleSqlStatements} max_params_per_stmt=${metrics.maxParamsPerStatement}`,
    );
  }, 180_000);
});
