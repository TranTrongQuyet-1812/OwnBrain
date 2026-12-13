import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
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
  exportMemoryTool,
  importMemoryTool,
  listMemoriesTool,
  normalizeForSearch,
  type CreateMemoryRecord,
  type MemoryView,
  type StorageAdapter,
} from "../src/core/index.js";
import { createHttpApp } from "../src/server/http-app.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createOwnBrainMcpServer } from "../src/server/mcp-server.js";

/**
 * Wraps a real local D1 binding to count D1 queries and optionally inject a write failure
 * on the N-th `INSERT OR IGNORE INTO memories` batch call (distinct from hash-lookup batches).
 */
function createFaultInjectingD1(inner: D1DatabaseLike): {
  db: D1DatabaseLike;
  getCount: () => number;
  resetCount: () => void;
  failOnWriteBatch: (n: number | null) => void;
  getWriteBatchCount: () => number;
} {
  let queryCount = 0;
  let writeBatchCount = 0;
  let failAtWriteBatch: number | null = null;
  const rawMap = new WeakMap<D1PreparedStatementLike, D1PreparedStatementLike>();
  const sqlMap = new WeakMap<D1PreparedStatementLike, string>();

  const wrapStmt = (
    stmt: D1PreparedStatementLike,
    sql: string,
  ): D1PreparedStatementLike => {
    const wrapped: D1PreparedStatementLike = {
      bind(...values: unknown[]) {
        return wrapStmt(stmt.bind(...values), sql);
      },
      async first<T>() {
        queryCount++;
        return stmt.first<T>();
      },
      async all<T>() {
        queryCount++;
        return stmt.all<T>();
      },
      async run() {
        queryCount++;
        return stmt.run();
      },
    };
    rawMap.set(wrapped, stmt);
    sqlMap.set(wrapped, sql);
    return wrapped;
  };

  return {
    db: {
      prepare(query: string) {
        return wrapStmt(inner.prepare(query), query);
      },
      async batch(statements) {
        const isInsertWriteBatch = statements.some((s) =>
          (sqlMap.get(s) ?? "").includes("INSERT OR IGNORE INTO memories"),
        );
        if (isInsertWriteBatch) {
          writeBatchCount++;
          if (failAtWriteBatch !== null && writeBatchCount === failAtWriteBatch) {
            throw new Error(
              `Simulated D1 interruption before write batch #${writeBatchCount}`,
            );
          }
        }
        queryCount++;
        const unwrapped = statements.map((s) => rawMap.get(s) ?? s);
        return inner.batch(unwrapped);
      },
    },
    getCount: () => queryCount,
    resetCount: () => {
      queryCount = 0;
    },
    failOnWriteBatch: (n: number | null) => {
      writeBatchCount = 0;
      failAtWriteBatch = n;
    },
    getWriteBatchCount: () => writeBatchCount,
  };
}

async function listAllMemories(
  adapter: SQLiteAdapter | D1Adapter,
  includeSuperseded: boolean,
): Promise<MemoryView[]> {
  const auth = createLocalStdioAuthContext();
  const out: MemoryView[] = [];
  let offset = 0;
  while (true) {
    const page = await listMemoriesTool(
      { adapter, auth },
      { limit: 100, offset, include_superseded: includeSuperseded },
    );
    out.push(...page.items);
    offset += page.items.length;
    if (page.items.length < 100 || offset >= page.total) {
      break;
    }
  }
  return out;
}

describe("P4-04 OB-03: Interrupted D1 import recovery vs Q10 preservation", () => {
  it("recovers 1,001-item cross-batch superseded_by links on D1 retry without orphaned IDs or cycles", async () => {
    const persistDir = mkdtempSync(join(tmpdir(), "ownbrain-p4-04-ob03-"));
    const proxy = await getPlatformProxy<{ DB: D1DatabaseLike }>({
      persist: { path: persistDir },
    });

    try {
      const faultD1 = createFaultInjectingD1(proxy.env.DB);
      const adapter = new D1Adapter(faultD1.db);
      await adapter.init();
      const auth = createLocalStdioAuthContext();

      // Build 1,001-item payload: A at index 0 superseded by B at index 1000, 999 filler rows between.
      const baseMs = Date.parse("2026-10-01T00:00:00.000Z");
      const contentA = "OB-03 legacy decision A superseded by B";
      const contentB = "OB-03 final decision B replacing A";
      const memories: Array<{
        id: string;
        content: string;
        type: "decision" | "fact";
        scene: string;
        priority: number;
        superseded_by: string | null;
        created_at: string;
        updated_at: string;
      }> = [];

      memories.push({
        id: "src_mem_A",
        content: contentA,
        type: "decision",
        scene: "Migration",
        priority: 80,
        superseded_by: "src_mem_B",
        created_at: new Date(baseMs).toISOString(),
        updated_at: new Date(baseMs).toISOString(),
      });
      for (let i = 1; i <= 999; i++) {
        const ts = new Date(baseMs + i * 1000).toISOString();
        memories.push({
          id: `src_mid_${String(i).padStart(4, "0")}`,
          content: `OB-03 filler memory item #${i}`,
          type: "fact",
          scene: "Migration",
          priority: 70,
          superseded_by: null,
          created_at: ts,
          updated_at: ts,
        });
      }
      memories.push({
        id: "src_mem_B",
        content: contentB,
        type: "decision",
        scene: "Migration",
        priority: 95,
        superseded_by: null,
        created_at: new Date(baseMs + 1000 * 1000).toISOString(),
        updated_at: new Date(baseMs + 1000 * 1000).toISOString(),
      });

      const payload = { version: 1 as const, memories };

      // Attempt 1: interrupt right after write batch #1 (1,000 items committed) and before write batch #2
      faultD1.failOnWriteBatch(2);
      await expect(
        importMemoryTool({ adapter, auth }, payload),
      ).rejects.toThrow("Simulated D1 interruption before write batch #2");

      // Attempt 2: retry exact same payload without interruption
      faultD1.failOnWriteBatch(null);
      faultD1.resetCount();
      const retryResult = await importMemoryTool({ adapter, auth }, payload);
      expect(retryResult.total).toBe(1001);
      expect(retryResult.imported).toBe(1);
      expect(retryResult.skipped).toBe(1000);
      expect(faultD1.getCount()).toBeLessThanOrEqual(50);

      // Verify full state: 1,001 total, 1,000 active, A points to actual DB ID of B, zero orphans/cycles
      const allRows = await listAllMemories(adapter, true);
      expect(allRows).toHaveLength(1001);
      const idSet = new Set(allRows.map((m) => m.id));
      for (const row of allRows) {
        if (row.superseded_by !== null) {
          expect(idSet.has(row.superseded_by)).toBe(true);
          expect(row.superseded_by).not.toBe(row.id);
        }
      }

      const rowA = allRows.find((m) => m.content === contentA)!;
      const rowB = allRows.find((m) => m.content === contentB)!;
      expect(rowA).toBeDefined();
      expect(rowB).toBeDefined();
      expect(rowA.superseded_by).toBe(rowB.id);
      expect(rowB.superseded_by).toBeNull();

      // Compare active contents against a clean uninterrupted SQLite import
      const cleanRef = new SQLiteAdapter(":memory:");
      await cleanRef.init();
      try {
        await importMemoryTool({ adapter: cleanRef, auth }, payload);
        const cleanActive = await listAllMemories(cleanRef, false);
        const retryActive = await listAllMemories(adapter, false);
        expect(retryActive).toHaveLength(1000);
        expect(retryActive.map((m) => m.content).sort()).toEqual(
          cleanActive.map((m) => m.content).sort(),
        );
      } finally {
        await cleanRef.close();
      }

      // Attempt 3: second retry stays idempotent and keeps A -> B intact
      const retryAgain = await importMemoryTool({ adapter, auth }, payload);
      expect(retryAgain.imported).toBe(0);
      expect(retryAgain.skipped).toBe(1001);
      const rowAAfter = await adapter.getMemoryById(rowA.id);
      expect(rowAAfter?.superseded_by).toBe(rowB.id);
    } finally {
      await proxy.dispose();
      rmSync(persistDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("recovers 12,000-item multi-batch chain after mid-import D1 interruption within <= 50 D1 queries", async () => {
    const persistDir = mkdtempSync(join(tmpdir(), "ownbrain-p4-04-ob03-12k-"));
    const proxy = await getPlatformProxy<{ DB: D1DatabaseLike }>({
      persist: { path: persistDir },
    });

    try {
      const faultD1 = createFaultInjectingD1(proxy.env.DB);
      const adapter = new D1Adapter(faultD1.db);
      await adapter.init();
      const auth = createLocalStdioAuthContext();

      const baseMs = Date.parse("2026-01-01T00:00:00.000Z");
      const memories: Array<{
        id: string;
        content: string;
        type: "decision" | "fact";
        scene: string;
        priority: number;
        superseded_by: string | null;
        created_at: string;
        updated_at: string;
      }> = [];

      for (let i = 0; i < 12_000; i++) {
        const ts = new Date(baseMs + i * 1000).toISOString();
        let id = `src_12k_${String(i).padStart(5, "0")}`;
        let content = `OB-03 12k bulk item #${i}`;
        let superseded_by: string | null = null;

        if (i === 0) {
          id = "src_chain_1";
          content = "OB-03 chain step 1 (oldest)";
          superseded_by = "src_chain_2";
        } else if (i === 4000) {
          id = "src_chain_2";
          content = "OB-03 chain step 2";
          superseded_by = "src_chain_3";
        } else if (i === 8000) {
          id = "src_chain_3";
          content = "OB-03 chain step 3";
          superseded_by = "src_chain_4";
        } else if (i === 11_999) {
          id = "src_chain_4";
          content = "OB-03 chain step 4 (head)";
          superseded_by = null;
        }

        memories.push({
          id,
          content,
          type: i % 5 === 0 ? "decision" : "fact",
          scene: i % 2 === 0 ? "ChainA" : "ChainB",
          priority: 80,
          superseded_by,
          created_at: ts,
          updated_at: ts,
        });
      }

      const payload = { version: 1 as const, memories };

      // Interrupt right before write batch #7 (after 6,000 rows committed)
      faultD1.failOnWriteBatch(7);
      faultD1.resetCount();
      await expect(
        importMemoryTool({ adapter, auth }, payload),
      ).rejects.toThrow("Simulated D1 interruption before write batch #7");
      expect(faultD1.getCount()).toBeLessThanOrEqual(50);

      // Retry to completion and measure D1 query count
      faultD1.failOnWriteBatch(null);
      faultD1.resetCount();
      const retry = await importMemoryTool({ adapter, auth }, payload);
      const retryQueries = faultD1.getCount();
      expect(retry.total).toBe(12_000);
      expect(retry.imported).toBe(6_000);
      expect(retry.skipped).toBe(6_000);
      expect(retryQueries).toBeLessThanOrEqual(50);

      // getMemoryStats counts active (non-superseded) memories = 12,000 - 3 superseded chain items.
      const stats = await adapter.getMemoryStats(["*"]);
      expect(stats.total).toBe(11_997);

      const totalWithSuperseded = await adapter.listMemories({
        allowedScenes: ["*"],
        includeSuperseded: true,
        limit: 1,
        offset: 0,
      });
      expect(totalWithSuperseded.total).toBe(12_000);

      const activeHead = await adapter.listMemories({
        allowedScenes: ["*"],
        includeSuperseded: false,
        limit: 1,
        offset: 0,
      });
      expect(activeHead.total).toBe(11_997);

      const findByContent = async (text: string) => {
        const res = await adapter.listMemories({
          allowedScenes: ["*"],
          normalizedContains: text.toLowerCase(),
          includeSuperseded: true,
          limit: 10,
          offset: 0,
        });
        return res.items.find((m) => m.content === text);
      };

      const c1 = await findByContent("OB-03 chain step 1 (oldest)");
      const c2 = await findByContent("OB-03 chain step 2");
      const c3 = await findByContent("OB-03 chain step 3");
      const c4 = await findByContent("OB-03 chain step 4 (head)");
      expect(c1 && c2 && c3 && c4).toBeTruthy();
      expect(c1!.superseded_by).toBe(c2!.id);
      expect(c2!.superseded_by).toBe(c3!.id);
      expect(c3!.superseded_by).toBe(c4!.id);
      expect(c4!.superseded_by).toBeNull();
    } finally {
      await proxy.dispose();
      rmSync(persistDir, { recursive: true, force: true });
    }
  }, 120_000);

  it("Q10 separation: does NOT overwrite an existing valid active memory when importing a newer export that supersedes it", async () => {
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();
    const auth = createLocalStdioAuthContext();

    try {
      // First export contains only A (active)
      const export1 = {
        version: 1 as const,
        memories: [
          {
            id: "src_q10_a",
            content: "Q10 original decision A",
            type: "decision" as const,
            scene: "Decisions",
            priority: 85,
            superseded_by: null,
          },
        ],
      };
      const first = await importMemoryTool({ adapter, auth }, export1);
      expect(first.imported).toBe(1);

      // Second export has B superseding A
      const export2 = {
        version: 1 as const,
        memories: [
          {
            id: "src_q10_a",
            content: "Q10 original decision A",
            type: "decision" as const,
            scene: "Decisions",
            priority: 85,
            superseded_by: "src_q10_b",
          },
          {
            id: "src_q10_b",
            content: "Q10 replacement decision B",
            type: "decision" as const,
            scene: "Decisions",
            priority: 95,
            superseded_by: null,
          },
        ],
      };
      const second = await importMemoryTool({ adapter, auth }, export2);
      expect(second.imported).toBe(1);
      expect(second.skipped).toBe(1);

      // Per Q10 (still open, do not change behavior): existing valid active A is NOT overwritten
      const active = await listMemoriesTool(
        { adapter, auth },
        { scene: "Decisions" },
      );
      expect(active.items).toHaveLength(2);
      expect(active.items.every((m) => m.superseded_by === null)).toBe(true);
    } finally {
      await adapter.close();
    }
  });
});

async function seedSequentialMemories(
  adapter: StorageAdapter,
  count: number,
  scene = "ExportScope",
  idPrefix = "mem_exp",
): Promise<CreateMemoryRecord[]> {
  const baseMs = Date.parse("2026-06-01T00:00:00.000Z");
  const records: CreateMemoryRecord[] = [];
  for (let i = 0; i < count; i++) {
    const id = `${idPrefix}_${String(i).padStart(5, "0")}`;
    const content = `OB-07 ${scene} record #${i}`;
    const ts = new Date(baseMs + i * 1000).toISOString();
    records.push({
      id,
      content,
      type: i === 0 ? "decision" : "fact",
      scene,
      priority: 80,
      device: "bench",
      client: "test",
      content_normalized: normalizeForSearch(content),
      content_hash: await computeContentHash(content),
      superseded_by: i === 0 && count > 1 ? `${idPrefix}_${String(1).padStart(5, "0")}` : null,
      created_at: ts,
      updated_at: ts,
    });
  }
  await adapter.createMemoriesBatch(records);
  return records;
}

function wrapListMemoriesHook(
  adapter: StorageAdapter,
  onAfterPage: (pageCallIndex: number, firstPageTopId: string | undefined) => Promise<void>,
): StorageAdapter {
  let callIndex = 0;
  return new Proxy(adapter, {
    get(target, prop, receiver) {
      if (prop === "listMemories") {
        return async (...args: Parameters<StorageAdapter["listMemories"]>) => {
          const result = await target.listMemories(...args);
          callIndex++;
          await onAfterPage(callIndex, result.items[0]?.id);
          return result;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("P4-04 OB-07: Consistent multi-page export under concurrent mutations", () => {
  it("returns a consistent snapshot on SQLite (JSON + Markdown) when rows are deleted, inserted, or shifted between pages, and rejects continuous races", async () => {
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();
    const auth = createLocalStdioAuthContext();

    try {
      // Seed 1,002 items in ExportScope + 5 items in OtherScene to confirm scene filtering stays intact
      const seeded = await seedSequentialMemories(adapter, 1_002, "ExportScope", "mem_exp");
      await seedSequentialMemories(adapter, 5, "OtherScene", "mem_other");

      // 1. Exact OB-07 repro: delete the top item of page 1 right after page 1 is read
      let deletedTopId = "";
      let deletedOnce = false;
      const deleteHookAdapter = wrapListMemoriesHook(adapter, async (callIdx, topId) => {
        if (callIdx === 1 && !deletedOnce && topId) {
          deletedOnce = true;
          deletedTopId = topId;
          await adapter.deleteMemory(topId);
        }
      });

      const exportedJson = await exportMemoryTool(
        { adapter: deleteHookAdapter, auth },
        { format: "json", scene: "ExportScope" },
      );
      const parsed = JSON.parse(exportedJson.content) as { memories: MemoryView[] };
      const expectedIdsAfterDelete = seeded
        .map((r) => r.id)
        .filter((id) => id !== deletedTopId)
        .sort();
      expect(exportedJson.count).toBe(1_001);
      expect(parsed.memories).toHaveLength(1_001);
      expect(parsed.memories.map((m) => m.id).sort()).toEqual(expectedIdsAfterDelete);
      expect(parsed.memories.every((m) => m.scene === "ExportScope")).toBe(true);
      // Verify superseded item (#0 -> #1) is preserved in export
      const mem0 = parsed.memories.find((m) => m.id === "mem_exp_00000");
      expect(mem0?.superseded_by).toBe("mem_exp_00001");

      // 2. Concurrent INSERT between pages on Markdown export
      let insertedOnce = false;
      const insertedId = "mem_exp_inserted_new";
      const insertHookAdapter = wrapListMemoriesHook(adapter, async (callIdx) => {
        if (callIdx === 1 && !insertedOnce) {
          insertedOnce = true;
          const content = "OB-07 newly inserted record during markdown export";
          await adapter.createMemory({
            id: insertedId,
            content,
            type: "fact",
            scene: "ExportScope",
            priority: 90,
            device: "bench",
            client: "test",
            content_normalized: normalizeForSearch(content),
            content_hash: await computeContentHash(content),
            superseded_by: null,
            created_at: "2026-12-31T23:59:59.000Z",
            updated_at: "2026-12-31T23:59:59.000Z",
          });
        }
      });

      const exportedMd = await exportMemoryTool(
        { adapter: insertHookAdapter, auth },
        { format: "markdown", scene: "ExportScope" },
      );
      expect(exportedMd.count).toBe(1_002);
      expect(exportedMd.content).toContain("OB-07 newly inserted record during markdown export");
      expect(exportedMd.content).not.toContain("OB-07 export record #0\n\n- Scene: OtherScene");

      // 3. Equal-count paired shift (delete top item + insert newer top item so total stays 1,002)
      let pairedOnce = false;
      const pairedShiftId = "mem_exp_paired_head";
      const pairedShiftAdapter = wrapListMemoriesHook(adapter, async (callIdx, topId) => {
        if (callIdx === 1 && !pairedOnce && topId) {
          pairedOnce = true;
          await adapter.deleteMemory(topId);
          const content = "OB-07 paired replacement head keeping total unchanged";
          await adapter.createMemory({
            id: pairedShiftId,
            content,
            type: "fact",
            scene: "ExportScope",
            priority: 95,
            device: "bench",
            client: "test",
            content_normalized: normalizeForSearch(content),
            content_hash: await computeContentHash(content),
            superseded_by: null,
            created_at: "2027-01-01T00:00:00.000Z",
            updated_at: "2027-01-01T00:00:00.000Z",
          });
        }
      });
      const exportedPaired = await exportMemoryTool(
        { adapter: pairedShiftAdapter, auth },
        { format: "json", scene: "ExportScope" },
      );
      const parsedPaired = JSON.parse(exportedPaired.content) as { memories: MemoryView[] };
      expect(exportedPaired.count).toBe(1_002);
      expect(parsedPaired.memories[0]?.id).toBe(pairedShiftId);
      expect(parsedPaired.memories.some((m) => m.id === insertedId)).toBe(false);

      // 4. Continuous concurrent mutations (always keeping > 1,000 rows) MUST reject with EXPORT_CONFLICT
      let mutSeq = 0;
      const nonstopRaceAdapter = wrapListMemoriesHook(adapter, async () => {
        mutSeq++;
        const content = `OB-07 continuous mutation #${mutSeq}`;
        await adapter.createMemory({
          id: `mem_exp_race_${mutSeq}`,
          content,
          type: "fact",
          scene: "ExportScope",
          priority: 80,
          device: "bench",
          client: "test",
          content_normalized: normalizeForSearch(content),
          content_hash: await computeContentHash(content),
          superseded_by: null,
          created_at: `2027-02-01T00:00:${String(mutSeq).padStart(2, "0")}.000Z`,
          updated_at: `2027-02-01T00:00:${String(mutSeq).padStart(2, "0")}.000Z`,
        });
      });

      await expect(
        exportMemoryTool({ adapter: nonstopRaceAdapter, auth }, { format: "json", scene: "ExportScope" }),
      ).rejects.toMatchObject({ code: "EXPORT_CONFLICT" });
    } finally {
      await adapter.close();
    }
  });

  it("returns a consistent snapshot on real local D1 when a row is deleted between pages", async () => {
    const persistDir = mkdtempSync(join(tmpdir(), "ownbrain-p4-04-ob07-d1-"));
    const proxy = await getPlatformProxy<{ DB: D1DatabaseLike }>({
      persist: { path: persistDir },
    });

    try {
      const adapter = new D1Adapter(proxy.env.DB);
      await adapter.init();
      const auth = createLocalStdioAuthContext();

      const seeded = await seedSequentialMemories(adapter, 1_002, "D1Export");
      let deletedTopId = "";
      let deletedOnce = false;
      const hookAdapter = wrapListMemoriesHook(adapter, async (callIdx, topId) => {
        if (callIdx === 1 && !deletedOnce && topId) {
          deletedOnce = true;
          deletedTopId = topId;
          await adapter.deleteMemory(topId);
        }
      });

      const exported = await exportMemoryTool(
        { adapter: hookAdapter, auth },
        { format: "json", scene: "D1Export" },
      );
      const parsed = JSON.parse(exported.content) as { memories: MemoryView[] };
      const expectedIds = seeded
        .map((r) => r.id)
        .filter((id) => id !== deletedTopId)
        .sort();
      expect(exported.count).toBe(1_001);
      expect(parsed.memories.map((m) => m.id).sort()).toEqual(expectedIds);
    } finally {
      await proxy.dispose();
      rmSync(persistDir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("P4-04 OB-08: Export vs import 20,000 / 20,001 boundary (Core, REST, MCP — pending Q11)", () => {
  it("documents current 20,000 pass vs 20,001 item-count rejection across Core, REST, and MCP separately from HTTP byte limits", async () => {
    const srcAdapter = new SQLiteAdapter(":memory:");
    const dst20kAdapter = new SQLiteAdapter(":memory:");
    const dstRestAdapter = new SQLiteAdapter(":memory:");
    await srcAdapter.init();
    await dst20kAdapter.init();
    await dstRestAdapter.init();

    const auth = createLocalStdioAuthContext();
    const now = new Date("2026-12-13T12:00:00.000Z");

    try {
      // Seed 20,000 short distinct memories directly via two 10,000-item imports (matches OB-08 repro)
      const makeBatch = (start: number, count: number) =>
        Array.from({ length: count }, (_, idx) => {
          const n = start + idx;
          return {
            id: `src_b_${String(n).padStart(5, "0")}`,
            content: `m${n}`,
            type: "fact" as const,
            scene: "Bulk",
            priority: 50,
            superseded_by: null,
          };
        });

      const imp1 = await importMemoryTool(
        { adapter: srcAdapter, auth, now: () => now },
        { version: 1, memories: makeBatch(0, 10_000) },
      );
      const imp2 = await importMemoryTool(
        { adapter: srcAdapter, auth, now: () => now },
        { version: 1, memories: makeBatch(10_000, 10_000) },
      );
      expect(imp1.imported).toBe(10_000);
      expect(imp2.imported).toBe(10_000);

      // 1. Boundary 20,000: export succeeds AND core import succeeds into an empty DB
      const exp20k = await exportMemoryTool(
        { adapter: srcAdapter, auth, now: () => now },
        { format: "json" },
      );
      expect(exp20k.count).toBe(20_000);
      const parsed20k = JSON.parse(exp20k.content) as {
        version: 1;
        exported_at: string;
        memories: MemoryView[];
      };
      const reimport20k = await importMemoryTool(
        { adapter: dst20kAdapter, auth, now: () => now },
        parsed20k,
      );
      expect(reimport20k.imported).toBe(20_000);

      // 2. Boundary 20,001: add 1 more short item -> export succeeds, payload << 32 MiB,
      //    but import is rejected by the 20,000-item schema limit (independent of HTTP byte cap).
      const impExtra = await importMemoryTool(
        { adapter: srcAdapter, auth, now: () => now },
        { version: 1, memories: makeBatch(20_000, 1) },
      );
      expect(impExtra.imported).toBe(1);

      const exp20001 = await exportMemoryTool(
        { adapter: srcAdapter, auth, now: () => now },
        { format: "json" },
      );
      expect(exp20001.count).toBe(20_001);
      const payloadBytes = Buffer.byteLength(exp20001.content, "utf8");
      expect(payloadBytes).toBeLessThan(32 * 1024 * 1024);
      expect(payloadBytes).toBeGreaterThan(2 * 1024 * 1024); // exceeds /mcp 2 MiB default HTTP body cap

      const parsed20001 = JSON.parse(exp20001.content) as {
        version: 1;
        exported_at: string;
        memories: MemoryView[];
      };
      expect(parsed20001.memories).toHaveLength(20_001);

      // 2a. Core import_memory rejects 20,001 with Zod item-count validation error
      await expect(
        importMemoryTool({ adapter: dstRestAdapter, auth }, parsed20001),
      ).rejects.toThrow(/20000/);

      // 2b. REST POST /api/import: payload is under 32 MiB byte limit -> returns 400 VALIDATION_ERROR (count cap),
      //     whereas a small-cap HTTP app rejects even a 1-item payload with 413 (byte cap).
      const { token: adminToken } = await createDeviceToken(
        dstRestAdapter,
        { name: "ob08-admin", allowed_scenes: ["*"], permissions: "admin" },
        { now },
      );
      const app = createHttpApp({ adapter: dstRestAdapter, now: () => now });
      const rest20001 = await app.request("/api/import", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: exp20001.content,
      });
      expect(rest20001.status).toBe(400);
      const restBody = (await rest20001.json()) as { code: string; error: string };
      expect(restBody.code).toBe("VALIDATION_ERROR");
      expect(restBody.error).toContain("20000");

      // Contrast with byte-cap rejection (413) on a 1-item payload
      const tinyByteApp = createHttpApp({
        adapter: dstRestAdapter,
        now: () => now,
        importMaxBodyBytes: 256,
      });
      const rest413 = await tinyByteApp.request("/api/import", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          version: 1,
          memories: [{ content: "x".repeat(500), type: "fact", scene: "Bulk" }],
        }),
      });
      expect(rest413.status).toBe(413);

      // 2c. MCP HTTP (/mcp) hits 2 MiB byte cap (413) before schema validation on the ~5 MiB payload,
      //     while direct MCP stdio/in-memory transport hits the 20,000 item-count VALIDATION_ERROR.
      const mcpHttp413 = await app.request("/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "import_memory", arguments: parsed20001 },
        }),
      });
      expect(mcpHttp413.status).toBe(413);

      const mcpServer = createOwnBrainMcpServer({
        adapter: dstRestAdapter,
        auth,
        now: () => now,
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: "ob08-test", version: "1.0.0" });
      await mcpServer.connect(serverTransport);
      await mcpClient.connect(clientTransport);
      try {
        const mcpRes = await mcpClient.callTool({
          name: "import_memory",
          arguments: parsed20001,
        });
        expect(mcpRes.isError).toBe(true);
        const text =
          Array.isArray(mcpRes.content) && mcpRes.content[0]?.type === "text"
            ? mcpRes.content[0].text
            : "";
        expect(text).toContain("20000");
      } finally {
        await mcpClient.close();
        await mcpServer.close();
      }
    } finally {
      await srcAdapter.close();
      await dst20kAdapter.close();
      await dstRestAdapter.close();
    }
  }, 60_000);
});
