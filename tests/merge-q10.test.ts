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
import {
  computeContentHash,
  createDeviceToken,
  createLocalStdioAuthContext,
  importMemoryTool,
  listMemoriesTool,
  MergeConflictRetryError,
  MergeStagingIncompleteError,
  normalizeForSearch,
  rememberTool,
  updateMemoryTool,
  type CreateMemoryRecord,
  type StorageAdapter,
} from "../src/core/index.js";
import { createHttpApp } from "../src/server/http-app.js";

interface LocalMergeD1Env {
  DB: D1DatabaseLike;
}

let tempDir: string;
let proxy: PlatformProxy<LocalMergeD1Env>;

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

interface InterceptedD1 {
  db: D1DatabaseLike;
  metrics: {
    batchCalls: number;
    batchSqlStatements: number;
    maxParamsPerStatement: number;
  };
  resetMetrics: () => void;
  setOnBeforePublish: (fn: (() => Promise<void>) | null) => void;
}

function createInterceptedD1(inner: D1DatabaseLike): InterceptedD1 {
  const metrics = {
    batchCalls: 0,
    batchSqlStatements: 0,
    maxParamsPerStatement: 0,
  };
  let onBeforePublish: (() => Promise<void>) | null = null;
  const rawMap = new WeakMap<D1PreparedStatementLike, D1PreparedStatementLike>();
  const sqlMap = new WeakMap<D1PreparedStatementLike, string>();

  const wrapStmt = (
    raw: D1PreparedStatementLike,
    sql: string,
  ): D1PreparedStatementLike => {
    const wrapped: D1PreparedStatementLike = {
      bind(...values: unknown[]) {
        if (values.length > metrics.maxParamsPerStatement) {
          metrics.maxParamsPerStatement = values.length;
        }
        return wrapStmt(raw.bind(...values), sql);
      },
      first() {
        return raw.first();
      },
      run() {
        return raw.run();
      },
      all() {
        return raw.all();
      },
    };
    rawMap.set(wrapped, raw);
    sqlMap.set(wrapped, sql);
    return wrapped;
  };

  const db: D1DatabaseLike = {
    prepare(query: string) {
      return wrapStmt(inner.prepare(query), query);
    },
    async batch(statements) {
      const isPublishBatch = statements.some((s) =>
        (sqlMap.get(s) ?? "").includes("WITH guard(ok) AS MATERIALIZED"),
      );
      if (isPublishBatch && onBeforePublish) {
        const hook = onBeforePublish;
        onBeforePublish = null;
        await hook();
      }
      metrics.batchCalls++;
      metrics.batchSqlStatements += statements.length;
      const unwrapped = statements.map((s) => rawMap.get(s) ?? s);
      return inner.batch(unwrapped);
    },
  };

  return {
    db,
    metrics,
    resetMetrics: () => {
      metrics.batchCalls = 0;
      metrics.batchSqlStatements = 0;
      metrics.maxParamsPerStatement = 0;
    },
    setOnBeforePublish: (fn) => {
      onBeforePublish = fn;
    },
  };
}

describe("P4-04 Q10 Basic Merge (M1-a) — conflicts, whole-group atomicity, version guard & staging completeness", () => {
  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "ownbrain-merge-q10-"));
    const configPath = join(tempDir, "wrangler.toml");
    writeFileSync(
      configPath,
      [
        'name = "ownbrain-merge-q10-test"',
        'compatibility_date = "2026-10-05"',
        "",
        "[[d1_databases]]",
        'binding = "DB"',
        'database_name = "ownbrain-merge-q10"',
        'database_id = "00000000-0000-0000-0000-000000000009"',
        "",
      ].join("\n"),
      "utf8",
    );
    proxy = await getPlatformProxy<LocalMergeD1Env>({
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

  it("detects all 3 DB conflict reasons, skips entire connected groups, imports independent clean groups, keeps disjoint counts, and omits content excerpts", async () => {
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();
    const auth = createLocalStdioAuthContext();

    try {
      // Seed DB state:
      // 1) A (active)
      const memA = await rememberTool(
        { adapter, auth },
        { content: "Decision A currently active", type: "decision", scene: "Work", priority: 85 },
      );
      // 2) C -> D (C superseded by D)
      const memC = await rememberTool(
        { adapter, auth },
        { content: "Decision C superseded by D", type: "decision", scene: "Work", priority: 80 },
      );
      await rememberTool(
        { adapter, auth },
        {
          content: "Decision D replacement for C",
          type: "decision",
          scene: "Work",
          priority: 90,
          supersedes: memC.memory.id,
        },
      );
      // 3) E -> F (E superseded by F)
      const memE = await rememberTool(
        { adapter, auth },
        { content: "Decision E superseded by F", type: "decision", scene: "Work", priority: 80 },
      );
      await rememberTool(
        { adapter, auth },
        {
          content: "Decision F replacement for E",
          type: "decision",
          scene: "Work",
          priority: 90,
          supersedes: memE.memory.id,
        },
      );
      // 4) Matching clean pair H (already active in DB)
      await rememberTool(
        { adapter, auth },
        { content: "Matching clean fact H", type: "fact", scene: "Work", priority: 80 },
      );

      const res = await importMemoryTool(
        { adapter, auth },
        {
          version: 1,
          memories: [
            // Conflict 1: target_active_import_superseded (group size 2: A + B)
            { id: "imp_a", content: "Decision A currently active", type: "decision", scene: "Work", priority: 85, superseded_by: "imp_b" },
            { id: "imp_b", content: "New replacement B for A", type: "decision", scene: "Work", priority: 95, superseded_by: null },
            // Conflict 2: target_superseded_import_active (group size 1: C)
            { id: "imp_c", content: "Decision C superseded by D", type: "decision", scene: "Work", priority: 80, superseded_by: null },
            // Conflict 3: different_replacement (group size 2: E + G)
            { id: "imp_e", content: "Decision E superseded by F", type: "decision", scene: "Work", priority: 80, superseded_by: "imp_g" },
            { id: "imp_g", content: "Different replacement G for E", type: "decision", scene: "Work", priority: 95, superseded_by: null },
            // Independent clean group (X -> Y): MUST be imported!
            { id: "imp_x", content: "Independent old X", type: "decision", scene: "Work", priority: 80, superseded_by: "imp_y" },
            { id: "imp_y", content: "Independent head Y", type: "decision", scene: "Work", priority: 90, superseded_by: null },
            // Matching duplicate H (already active in DB): skipped cleanly!
            { id: "imp_h", content: "Matching clean fact H", type: "fact", scene: "Work", priority: 80, superseded_by: null },
            // Secret Guard blocked item
            { id: "imp_sec", content: "My key is sk-proj-TestMergeSecret1234567890ABCDEF", type: "fact", scene: "Work", priority: 80, superseded_by: null },
          ],
        },
      );

      expect(res.total).toBe(9);
      expect(res.imported).toBe(2); // X, Y
      expect(res.skipped).toBe(1); // H
      expect(res.conflicted).toBe(5); // A, B, C, E, G
      expect(res.blocked).toBe(1); // imp_sec
      expect(res.imported + res.skipped + res.conflicted + res.blocked).toBe(res.total);

      expect(res.conflict_groups).toHaveLength(3);
      const reasons = res.conflict_groups
        .flatMap((g) => g.conflicting_items.map((ci) => ci.reason))
        .sort();
      expect(reasons).toEqual([
        "different_replacement",
        "target_active_import_superseded",
        "target_superseded_import_active",
      ]);

      // Privacy check: NEVER emit skipped_contents or content_excerpt in default report!
      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain("skipped_contents");
      expect(serialized).not.toContain("content_excerpt");
      expect(serialized).not.toContain("Decision A currently active");
      expect(serialized).not.toContain("New replacement B for A");

      // DB state: A stays active, B & G were NOT inserted, X -> Y WAS inserted!
      const all = await listMemoriesTool({ adapter, auth }, { include_superseded: true, limit: 50 });
      expect(all.items.find((m) => m.id === memA.memory.id)?.superseded_by).toBeNull();
      expect(all.items.some((m) => m.content === "New replacement B for A")).toBe(false);
      expect(all.items.some((m) => m.content === "Different replacement G for E")).toBe(false);
      const rowX = all.items.find((m) => m.content === "Independent old X");
      const rowY = all.items.find((m) => m.content === "Independent head Y");
      expect(rowX && rowY).toBeTruthy();
      expect(rowX!.superseded_by).toBe(rowY!.id);
    } finally {
      await adapter.close();
    }
  });

  it("detects order-independent in_file_conflicting_states (Foo -> bar and foo -> baz) without dropping edges before graph construction", async () => {
    const auth = createLocalStdioAuthContext();
    const baseItems = [
      { id: "f1", content: "Foo decision", type: "decision" as const, scene: "Demo", priority: 80, superseded_by: "b1" },
      { id: "b1", content: "Bar replacement", type: "decision" as const, scene: "Demo", priority: 85, superseded_by: null },
      { id: "f2", content: "  foo  decision ", type: "decision" as const, scene: "demo", priority: 80, superseded_by: "b2" },
      { id: "b2", content: "Baz replacement", type: "decision" as const, scene: "Demo", priority: 90, superseded_by: null },
      { id: "ok1", content: "Unrelated clean note", type: "fact" as const, scene: "Demo", priority: 75, superseded_by: null },
    ];

    for (const reversed of [false, true]) {
      const adapter = new SQLiteAdapter(":memory:");
      await adapter.init();
      try {
        const items = reversed ? [...baseItems].reverse() : baseItems;
        const res = await importMemoryTool({ adapter, auth }, { version: 1, memories: items });
        expect(res.total).toBe(5);
        expect(res.imported).toBe(1); // Only ok1!
        expect(res.skipped).toBe(0);
        expect(res.conflicted).toBe(4); // f1, b1, f2, b2 all in same connected component!
        expect(res.blocked).toBe(0);
        expect(res.conflict_groups).toHaveLength(1);
        expect(res.conflict_groups[0]!.group_size).toBe(4);
        expect(
          res.conflict_groups[0]!.conflicting_items.some(
            (i) => i.reason === "in_file_conflicting_states",
          ),
        ).toBe(true);

        const all = await listMemoriesTool({ adapter, auth }, { include_superseded: true });
        expect(all.total).toBe(1);
        expect(all.items[0]!.content).toBe("Unrelated clean note");
      } finally {
        await adapter.close();
      }
    }
  });

  it("blocks same-millisecond target state mutation (even when another row holds MAX(updated_at)) on SQLite and local D1 via atomic memories_version", async () => {
    const auth = createLocalStdioAuthContext();
    const fixedT0 = new Date("2026-01-01T00:00:00.000Z");
    const fixedT1 = new Date("2026-01-01T01:00:00.000Z");

    // 1. SQLite test: intercept right between readMergeLookupSnapshot and publishMergeRecordsAtomic
    const sqlite = new SQLiteAdapter(":memory:");
    await sqlite.init();
    try {
      const a = await rememberTool(
        { adapter: sqlite, auth, now: () => fixedT0 },
        { content: "Target A fixed ms", type: "decision", scene: "Demo", priority: 85 },
      );
      const z = await rememberTool(
        { adapter: sqlite, auth, now: () => fixedT0 },
        { content: "Target Z fixed ms", type: "decision", scene: "Demo", priority: 90 },
      );
      // Third row holds MAX(updated_at) at T1 > T0
      await rememberTool(
        { adapter: sqlite, auth, now: () => fixedT1 },
        { content: "Newer unrelated row holding max updated_at", type: "fact", scene: "Demo", priority: 70 },
      );

      let mutated = false;
      const racingAdapter: StorageAdapter = new Proxy(sqlite, {
        get(target, prop, receiver) {
          if (prop === "readMergeLookupSnapshot") {
            return async (...args: Parameters<StorageAdapter["readMergeLookupSnapshot"]>) => {
              const snap = await target.readMergeLookupSnapshot(...args);
              if (!mutated) {
                mutated = true;
                // Flip A -> Z in the EXACT same millisecond T0 while row 3 still holds MAX(updated_at)=T1!
                await updateMemoryTool(
                  { adapter: sqlite, auth, now: () => fixedT0 },
                  { id: a.memory.id, superseded_by: z.memory.id },
                );
              }
              return snap;
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      await expect(
        importMemoryTool(
          { adapter: racingAdapter, auth, now: () => fixedT0 },
          {
            version: 1,
            memories: [
              { id: "m_a", content: "Target A fixed ms", type: "decision", scene: "Demo", priority: 85, superseded_by: null },
              { id: "m_new", content: "Brand new row in same merge", type: "fact", scene: "Demo", priority: 80, superseded_by: null },
            ],
          },
        ),
      ).rejects.toThrow(MergeConflictRetryError);

      // 0 rows added!
      const after = await listMemoriesTool({ adapter: sqlite, auth }, { include_superseded: true });
      expect(after.total).toBe(3);
      expect(after.items.some((m) => m.content === "Brand new row in same merge")).toBe(false);
    } finally {
      await sqlite.close();
    }

    // 2. Real local D1 (workerd) + REST HTTP 409 check with 1,001-node chain mutated right before publish!
    await resetD1(proxy.env.DB);
    const intercepted = createInterceptedD1(proxy.env.DB);
    const d1 = new D1Adapter(intercepted.db);
    await d1.init();

    const adminTok = await createDeviceToken(
      d1,
      { name: "q10-admin", allowed_scenes: ["*"], permissions: "admin" },
      { now: fixedT0 },
    );

    const targetA = await rememberTool(
      { adapter: d1, auth, now: () => fixedT0 },
      { content: "D1 chain target A", type: "decision", scene: "Chain", priority: 85 },
    );
    const targetZ = await rememberTool(
      { adapter: d1, auth, now: () => fixedT0 },
      { content: "D1 chain target Z", type: "decision", scene: "Chain", priority: 90 },
    );
    await rememberTool(
      { adapter: d1, auth, now: () => fixedT1 },
      { content: "D1 newer row holding MAX updated_at", type: "fact", scene: "Chain", priority: 70 },
    );

    // Build 1,001 new nodes linking into targetA (total 1,002 in payload: 1,001 new + targetA)
    const chainPayload = [
      { id: "existing_a", content: "D1 chain target A", type: "decision" as const, scene: "Chain", priority: 85, superseded_by: null },
      ...Array.from({ length: 1_001 }, (_, i) => ({
        id: `n_${i}`,
        content: `D1 1001-chain node #${i}`,
        type: "decision" as const,
        scene: "Chain",
        priority: 80,
        superseded_by: i === 1_000 ? "existing_a" : `n_${i + 1}`,
      })),
    ];

    // Right AFTER all 1,001 rows are staged and right BEFORE atomic publish, flip targetA -> targetZ in the SAME millisecond!
    intercepted.setOnBeforePublish(async () => {
      await updateMemoryTool(
        { adapter: new D1Adapter(proxy.env.DB), auth, now: () => fixedT0 },
        { id: targetA.memory.id, superseded_by: targetZ.memory.id },
      );
    });

    const app = createHttpApp({ adapter: d1, now: () => fixedT0 });
    const httpRes = await app.request("http://localhost/api/import", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ version: 1, memories: chainPayload }),
    });
    expect(httpRes.status).toBe(409);
    expect(((await httpRes.json()) as { code: string }).code).toBe("MERGE_CONFLICT_RETRY");

    // CRITICAL: 0 of 1,001 new rows committed to memories, AND merge_staging is completely clean!
    const allAfter = await listMemoriesTool({ adapter: d1, auth }, { include_superseded: true, limit: 20 });
    expect(allAfter.total).toBe(3);
    const stagingLeft = await proxy.env.DB.prepare("SELECT COUNT(*) AS cnt FROM merge_staging").first<{ cnt: number }>();
    expect(Number(stagingLeft?.cnt ?? 0)).toBe(0);
  }, 60_000);

  it("rejects atomic publish with 0 rows committed whenever merge_staging is missing first, middle, or last row, AND rolls back all rows on unexpected plain-INSERT anomaly on local D1", async () => {
    await resetD1(proxy.env.DB);
    const intercepted = createInterceptedD1(proxy.env.DB);
    const d1 = new D1Adapter(intercepted.db);
    await d1.init();
    const auth = createLocalStdioAuthContext();

    const build1001 = () =>
      Array.from({ length: 1_001 }, (_, i) => ({
        id: `stg_${i}`,
        content: `Staging completeness node #${i}`,
        type: "decision" as const,
        scene: "Staging",
        priority: 80,
        superseded_by: i < 1_000 ? `stg_${i + 1}` : null,
      }));

    // Test missing FIRST (0), MIDDLE (500), and LAST (1000) staged row!
    for (const missingRowOrder of [0, 500, 1_000]) {
      intercepted.setOnBeforePublish(async () => {
        await proxy.env.DB
          .prepare("DELETE FROM merge_staging WHERE row_order = ?")
          .bind(missingRowOrder)
          .run();
      });

      await expect(
        importMemoryTool({ adapter: d1, auth }, { version: 1, memories: build1001() }),
      ).rejects.toThrow(MergeStagingIncompleteError);

      // 0 rows committed to memories (zero orphan links!), staging cleaned!
      const count = await proxy.env.DB
        .prepare("SELECT COUNT(*) AS cnt FROM memories")
        .first<{ cnt: number }>();
      expect(Number(count?.cnt ?? 0)).toBe(0);
      const stgCount = await proxy.env.DB
        .prepare("SELECT COUNT(*) AS cnt FROM merge_staging")
        .first<{ cnt: number }>();
      expect(Number(stgCount?.cnt ?? 0)).toBe(0);
    }

    // Verify plain INSERT (never OR IGNORE) rolls back ALL rows on unexpected duplicate anomaly!
    const snap = await d1.readMergeLookupSnapshot({ contentHashes: [], externalIds: [] });
    const badDupRecords: CreateMemoryRecord[] = [
      {
        id: "dup_id_boom",
        content: "Row 0 valid",
        type: "fact",
        scene: "Staging",
        priority: 80,
        device: null,
        client: null,
        content_normalized: normalizeForSearch("Row 0 valid"),
        content_hash: await computeContentHash("Row 0 valid"),
        superseded_by: null,
        created_at: "2026-12-14T00:00:00.000Z",
        updated_at: "2026-12-14T00:00:00.000Z",
      },
      {
        id: "dup_id_boom", // duplicate PRIMARY/UNIQUE id on row 1!
        content: "Row 1 duplicate id collision",
        type: "fact",
        scene: "Staging",
        priority: 80,
        device: null,
        client: null,
        content_normalized: normalizeForSearch("Row 1 duplicate id collision"),
        content_hash: await computeContentHash("Row 1 duplicate id collision"),
        superseded_by: null,
        created_at: "2026-12-14T00:00:00.000Z",
        updated_at: "2026-12-14T00:00:00.000Z",
      },
    ];
    await expect(
      d1.publishMergeRecordsAtomic({
        mergeId: "mrg_boom",
        expectedVersion: snap.memoriesVersion,
        records: badDupRecords,
        nowEpochSeconds: 1_797_200_000,
      }),
    ).rejects.toThrow();

    // Row 0 MUST ALSO be rolled back (0 rows in memories)!
    const countAfterBoom = await proxy.env.DB
      .prepare("SELECT COUNT(*) AS cnt FROM memories")
      .first<{ cnt: number }>();
    expect(Number(countAfterBoom?.cnt ?? 0)).toBe(0);

    // Now run clean 1,001-node merge and measure D1 M1-a metrics!
    intercepted.resetMetrics();
    const startMs = Date.now();
    const cleanRes = await importMemoryTool(
      { adapter: d1, auth },
      { version: 1, memories: build1001() },
    );
    const elapsedMs = Date.now() - startMs;
    expect(cleanRes.imported).toBe(1_001);
    expect(cleanRes.conflicted).toBe(0);
    expect(cleanRes.skipped).toBe(0);
    expect(intercepted.metrics.maxParamsPerStatement).toBeLessThanOrEqual(100);
    expect(intercepted.metrics.batchCalls).toBeLessThanOrEqual(50);

    console.info(
      `[MERGE_D1_1001_METRICS] elapsed_ms=${elapsedMs} batch_calls=${intercepted.metrics.batchCalls} batch_sql_statements=${intercepted.metrics.batchSqlStatements} max_params_per_stmt=${intercepted.metrics.maxParamsPerStatement}`,
    );

    // Conflict at the LAST node of a 1,001-node chain -> 0/1,001 imported!
    const lastConflictChain = [
      ...Array.from({ length: 1_000 }, (_, i) => ({
        id: `lc_${i}`,
        content: `Last-node conflict chain #${i}`,
        type: "decision" as const,
        scene: "Staging",
        priority: 80,
        superseded_by: i < 999 ? `lc_${i + 1}` : "lc_tail_existing",
      })),
      // stg_0 is ALREADY superseded in DB by stg_1, but file claims it is active -> conflict at node #1001!
      {
        id: "lc_tail_existing",
        content: "Staging completeness node #0",
        type: "decision" as const,
        scene: "Staging",
        priority: 80,
        superseded_by: null,
      },
    ];
    const conflictChainRes = await importMemoryTool(
      { adapter: d1, auth },
      { version: 1, memories: lastConflictChain },
    );
    expect(conflictChainRes.imported).toBe(0);
    expect(conflictChainRes.conflicted).toBe(1_001);
    expect(conflictChainRes.conflict_groups).toHaveLength(1);
    expect(conflictChainRes.conflict_groups[0]!.group_size).toBe(1_001);
  }, 90_000);
});
