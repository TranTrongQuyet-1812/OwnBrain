import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import { D1Adapter, type D1DatabaseLike } from "../src/adapters/d1.js";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { migrateTencentDatabase } from "../src/cli/migrate-tencent.js";
import {
  AuthorizationError,
  canAccessScene,
  clearMemoryTool,
  computeContentHash,
  createDeviceToken,
  createLocalStdioAuthContext,
  exportMemoryTool,
  getPersonaTool,
  importMemoryTool,
  listMemoriesTool,
  memoryStatusTool,
  normalizeForSearch,
  recallTool,
  rememberTool,
  updateMemoryTool,
  type AuthContext,
  type CreateMemoryRecord,
} from "../src/core/index.js";
import { createHttpApp } from "../src/server/http-app.js";

function createCountingD1(inner: D1DatabaseLike): {
  db: D1DatabaseLike;
  getCount: () => number;
  reset: () => void;
} {
  let queryCount = 0;
  const rawMap = new WeakMap<
    ReturnType<D1DatabaseLike["prepare"]>,
    ReturnType<D1DatabaseLike["prepare"]>
  >();
  const wrapStmt = (
    stmt: ReturnType<D1DatabaseLike["prepare"]>,
  ): ReturnType<D1DatabaseLike["prepare"]> => {
    const wrapped: ReturnType<D1DatabaseLike["prepare"]> = {
      bind(...values: unknown[]) {
        return wrapStmt(stmt.bind(...values));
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
    return wrapped;
  };

  return {
    db: {
      prepare(query: string) {
        return wrapStmt(inner.prepare(query));
      },
      async batch(statements) {
        queryCount++;
        const unwrapped = statements.map((s) => rawMap.get(s) ?? s);
        return inner.batch(unwrapped);
      },
    },
    getCount: () => queryCount,
    reset: () => {
      queryCount = 0;
    },
  };
}

async function seedLargeMemories(
  adapter: SQLiteAdapter | D1Adapter,
  count: number,
): Promise<{ chainOldId: string; chainMidId: string; chainHeadId: string }> {
  const baseMs = Date.parse("2026-01-01T00:00:00.000Z");
  const records: CreateMemoryRecord[] = [];
  const chainHeadId = "mem_chain_head_0001";
  const chainMidId = "mem_chain_mid_0002";
  const chainOldId = "mem_chain_old_0003";

  for (let i = 0; i < count; i++) {
    const id =
      i === 0
        ? chainHeadId
        : i === 1
          ? chainMidId
          : i === 2
            ? chainOldId
            : `mem_bulk_${String(i).padStart(6, "0")}`;
    const content = `Bulk memory item #${i} documenting service architecture decision ${i % 97}`;
    const scene = i % 3 === 0 ? "OwnBrain" : i % 3 === 1 ? "General" : "Work";
    const ts = new Date(baseMs + i * 1000).toISOString();
    const superseded_by =
      i === 1 ? chainHeadId : i === 2 ? chainMidId : null;
    records.push({
      id,
      content,
      type: i % 4 === 0 ? "decision" : "fact",
      scene,
      priority: 80,
      device: "bulk-bench",
      client: "test",
      content_normalized: normalizeForSearch(content),
      content_hash: await computeContentHash(content),
      superseded_by,
      created_at: ts,
      updated_at: ts,
    });
  }

  await adapter.createMemoriesBatch(records);
  return { chainOldId, chainMidId, chainHeadId };
}

describe("P4-03 Item 1: Large export & import (>2 MiB, 12,000+ memories, D1 <= 50 queries)", () => {
  it("exports 12,000 memories (with superseded chain) over REST API, imports into empty DB cleanly, checks admin BEFORE reading large import body, and keeps 2 MiB cap on other routes", async () => {
    const sourceAdapter = new SQLiteAdapter(":memory:");
    const targetAdapter = new SQLiteAdapter(":memory:");
    await sourceAdapter.init();
    await targetAdapter.init();
    const now = new Date("2026-12-04T12:00:00.000Z");

    try {
      await seedLargeMemories(sourceAdapter, 12_000);

      const { token: srcAdmin } = await createDeviceToken(
        sourceAdapter,
        { name: "src-admin", allowed_scenes: ["*"], permissions: "admin" },
        { now },
      );
      const { token: dstAdmin } = await createDeviceToken(
        targetAdapter,
        { name: "dst-admin", allowed_scenes: ["*"], permissions: "admin" },
        { now },
      );
      const { token: dstNonAdmin } = await createDeviceToken(
        targetAdapter,
        {
          name: "dst-writer",
          allowed_scenes: ["General"],
          permissions: "read_write",
          expires_at: "2026-12-10T00:00:00.000Z",
        },
        { now },
      );

      const srcApp = createHttpApp({ adapter: sourceAdapter, now: () => now });
      const dstApp = createHttpApp({ adapter: targetAdapter, now: () => now });

      // 1. Export all 12,000 memories via GET /api/export
      const exportRes = await srcApp.fetch(
        new Request("http://127.0.0.1:3777/api/export?format=json", {
          headers: { Authorization: `Bearer ${srcAdmin}` },
        }),
      );
      expect(exportRes.status).toBe(200);
      const exportBody = (await exportRes.json()) as {
        count: number;
        content: string;
      };
      expect(exportBody.count).toBe(12_000);
      expect(Buffer.byteLength(exportBody.content, "utf8")).toBeGreaterThan(
        2 * 1024 * 1024,
      );

      // 2. Non-admin posting a >2 MiB body to /api/import MUST receive 403 BEFORE reading body
      let bodyReadByServer = false;
      const hugeNonAdminStream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            bodyReadByServer = true;
            controller.enqueue(new Uint8Array(4 * 1024 * 1024));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      const nonAdminReq = new Request("http://127.0.0.1:3777/api/import", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${dstNonAdmin}`,
          "Content-Type": "application/json",
          "Content-Length": String(4 * 1024 * 1024),
        },
        body: hugeNonAdminStream,
        duplex: "half",
      } as RequestInit);
      const nonAdminRes = await dstApp.fetch(nonAdminReq);
      expect(nonAdminRes.status).toBe(403);
      expect(bodyReadByServer).toBe(false);
      expect(nonAdminReq.bodyUsed).toBe(false);

      // 3. Regular routes (e.g. POST /api/memories) MUST still enforce the 2 MiB cap (413)
      const oversizedNote = "x".repeat(2 * 1024 * 1024 + 512);
      const regularTooLargeRes = await dstApp.fetch(
        new Request("http://127.0.0.1:3777/api/memories", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${dstAdmin}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ content: oversizedNote, scene: "General" }),
        }),
      );
      expect(regularTooLargeRes.status).toBe(413);

      // 4. Admin imports the full 12,000-memory (>2 MiB) export into empty target DB
      const importRes = await dstApp.fetch(
        new Request("http://127.0.0.1:3777/api/import", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${dstAdmin}`,
            "Content-Type": "application/json",
          },
          body: exportBody.content,
        }),
      );
      expect(importRes.status).toBe(200);
      const importJson = (await importRes.json()) as {
        total: number;
        imported: number;
        skipped: number;
        blocked: number;
      };
      expect(importJson.total).toBe(12_000);
      expect(importJson.imported).toBe(12_000);
      expect(importJson.skipped).toBe(0);
      expect(importJson.blocked).toBe(0);

      // Verify superseded chain survived intact (old -> mid -> head)
      const activeOnly = await targetAdapter.listMemories({
        allowedScenes: ["*"],
        includeSuperseded: false,
        limit: 1,
        offset: 0,
      });
      const allTarget = await targetAdapter.listMemories({
        allowedScenes: ["*"],
        includeSuperseded: true,
        limit: 1,
        offset: 0,
      });
      expect(allTarget.total).toBe(12_000);
      expect(activeOnly.total).toBe(11_998);
      const headRec = await targetAdapter.findMemoryByHash(
        "OwnBrain",
        await computeContentHash(
          "Bulk memory item #0 documenting service architecture decision 0",
        ),
      );
      const midRec = await targetAdapter.findMemoryByHash(
        "General",
        await computeContentHash(
          "Bulk memory item #1 documenting service architecture decision 1",
        ),
      );
      const oldRec = await targetAdapter.findMemoryByHash(
        "Work",
        await computeContentHash(
          "Bulk memory item #2 documenting service architecture decision 2",
        ),
      );
      expect(headRec?.superseded_by).toBeNull();
      expect(midRec?.superseded_by).toBe(headRec?.id);
      expect(oldRec?.superseded_by).toBe(midRec?.id);
    } finally {
      await sourceAdapter.close();
      await targetAdapter.close();
    }
  }, 60_000);

  it("exports and imports 12,000 memories (with superseded chain) on real local Cloudflare D1 within <= 50 D1 queries", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-p403-d1-"));
    const configPath = join(tempDir, "wrangler.toml");
    writeFileSync(
      configPath,
      [
        'name = "ownbrain-p403-d1-test"',
        'compatibility_date = "2026-10-05"',
        "",
        "[[d1_databases]]",
        'binding = "DB"',
        'database_name = "ownbrain-p403-local"',
        'database_id = "00000000-0000-0000-0000-000000000000"',
        "",
      ].join("\n"),
      "utf8",
    );
    const proxy = await getPlatformProxy<{ DB: D1DatabaseLike }>({
      configPath,
      persist: { path: join(tempDir, ".wrangler-state") },
    });

    try {
      const counter = createCountingD1(proxy.env.DB);
      const adapter = new D1Adapter(counter.db);
      await adapter.init();
      const auth = createLocalStdioAuthContext();

      // Seed 12,000 memories (including 2-hop superseded chain)
      await seedLargeMemories(adapter, 12_000);

      // 1. Export all 12,000 memories and verify <= 50 D1 queries
      counter.reset();
      const exported = await exportMemoryTool(
        { adapter, auth },
        { format: "json" },
      );
      const exportQueries = counter.getCount();
      expect(exported.count).toBe(12_000);
      expect(exportQueries).toBeLessThanOrEqual(50);

      // 2. Clear DB and import all 12,000 memories and verify <= 50 D1 queries + intact superseded chain
      await adapter.clearMemories();
      const parsedExport = JSON.parse(exported.content) as unknown;
      counter.reset();
      const imported = await importMemoryTool({ adapter, auth }, parsedExport);
      const importQueries = counter.getCount();

      expect(imported.total).toBe(12_000);
      expect(imported.imported).toBe(12_000);
      expect(imported.skipped).toBe(0);
      expect(imported.blocked).toBe(0);
      expect(importQueries).toBeLessThanOrEqual(50);

      // Verify superseded chain intact on D1
      const activeOnly = await adapter.listMemories({
        allowedScenes: ["*"],
        includeSuperseded: false,
        limit: 1,
        offset: 0,
      });
      const allRows = await adapter.listMemories({
        allowedScenes: ["*"],
        includeSuperseded: true,
        limit: 1,
        offset: 0,
      });
      expect(allRows.total).toBe(12_000);
      expect(activeOnly.total).toBe(11_998);
    } finally {
      await proxy.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("P4-03 Item 4: Partial superseded_by index & fast pagination plan", () => {
  it("upgrades legacy DB by dropping idx_memories_superseded_by, creates partial idx_memories_superseded_nonnull, and uses idx_memories_created_id for active list pagination", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-p403-idx-"));
    const dbPath = join(tempDir, "legacy.db");

    try {
      // Create a legacy DB containing the old full index `idx_memories_superseded_by`
      const legacy = new DatabaseSync(dbPath);
      try {
        legacy.exec(`
          CREATE TABLE memories (
            row_id INTEGER PRIMARY KEY,
            id TEXT NOT NULL UNIQUE,
            content TEXT NOT NULL,
            type TEXT NOT NULL,
            scene TEXT NOT NULL,
            priority INTEGER NOT NULL,
            device TEXT,
            client TEXT,
            content_normalized TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            superseded_by TEXT DEFAULT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(scene, content_hash)
          );
          CREATE INDEX idx_memories_created_id ON memories(created_at DESC, id ASC);
          CREATE INDEX idx_memories_superseded_by ON memories(superseded_by);
        `);
        const ins = legacy.prepare(`
          INSERT INTO memories (id, content, type, scene, priority, content_normalized, content_hash, superseded_by, created_at, updated_at)
          VALUES (?, ?, 'fact', 'General', 85, ?, ?, NULL, ?, ?)
        `);
        for (let i = 0; i < 50; i++) {
          const ts = new Date(Date.parse("2026-01-01T00:00:00Z") + i * 1000).toISOString();
          ins.run(`mem_leg_${i}`, `Legacy note ${i}`, `legacy note ${i}`, `hash_${i}`, ts, ts);
        }
      } finally {
        legacy.close();
      }

      // Upgrade via SQLiteAdapter.init()
      const adapter = new SQLiteAdapter(dbPath);
      await adapter.init();
      await adapter.close();

      // Inspect indexes and EXPLAIN QUERY PLAN directly
      const raw = new DatabaseSync(dbPath);
      try {
        const indexes = raw
          .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'memories'")
          .all() as Array<{ name: string; sql: string | null }>;
        const names = indexes.map((i) => i.name);
        expect(names).not.toContain("idx_memories_superseded_by");
        expect(names).toContain("idx_memories_superseded_nonnull");
        const partialIdx = indexes.find((i) => i.name === "idx_memories_superseded_nonnull");
        expect(partialIdx?.sql).toMatch(/WHERE\s+superseded_by\s+IS\s+NOT\s+NULL/i);

        const planRows = raw
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT m.id FROM memories m
             WHERE m.superseded_by IS NULL
             ORDER BY m.created_at DESC, m.id ASC
             LIMIT 20 OFFSET 10`,
          )
          .all() as Array<{ detail: string }>;
        const planText = planRows.map((r) => r.detail).join("\n");
        expect(planText).toContain("idx_memories_created_id");
        expect(planText).not.toContain("TEMP B-TREE");
      } finally {
        raw.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("P4-03 Item 11: Case-insensitive scene names (ASCII + Vietnamese)", () => {
  it("reuses existing scene casing on write (including Vietnamese), maps general -> General, catches cross-case duplicates, enforces case-insensitive token scope, sees both legacy spellings without auto-merging, and clears by scene name", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-p403-scene-"));
    const dbPath = join(tempDir, "scene-test.db");

    try {
      const adapter = new SQLiteAdapter(dbPath);
      await adapter.init();
      const adminAuth = createLocalStdioAuthContext();

      try {
        // 1. Writing `general` / `GENERAL` always canonicalizes to `General`
        const g1 = await rememberTool(
          { adapter, auth: adminAuth },
          { content: "Global preference note", scene: "general", type: "persona" },
        );
        expect(g1.memory.scene).toBe("General");
        const gDup = await rememberTool(
          { adapter, auth: adminAuth },
          { content: "Global preference note", scene: "GENERAL", type: "persona" },
        );
        expect(gDup.duplicate).toBe(true);
        expect(gDup.id).toBe(g1.id);

        // 2. Writing with two casings (ASCII + Vietnamese) reuses existing casing and catches duplicates
        const firstAscii = await rememberTool(
          { adapter, auth: adminAuth },
          { content: "OwnBrain uses SQLite FTS5", scene: "OwnBrain" },
        );
        expect(firstAscii.memory.scene).toBe("OwnBrain");

        const secondAscii = await rememberTool(
          { adapter, auth: adminAuth },
          { content: "OwnBrain supports Cloudflare D1", scene: "ownbrain" },
        );
        expect(secondAscii.duplicate).toBe(false);
        expect(secondAscii.memory.scene).toBe("OwnBrain");

        const dupAscii = await rememberTool(
          { adapter, auth: adminAuth },
          { content: "OwnBrain uses SQLite FTS5", scene: "OWNBRAIN" },
        );
        expect(dupAscii.duplicate).toBe(true);
        expect(dupAscii.id).toBe(firstAscii.id);

        // Vietnamese casing (`Dự Án` vs `dự án` vs `DỰ ÁN`)
        const firstVi = await rememberTool(
          { adapter, auth: adminAuth },
          { content: "Ghi chú kiến trúc Dự Án tiếng Việt", scene: "Dự Án", type: "persona" },
        );
        expect(firstVi.memory.scene).toBe("Dự Án");

        const secondVi = await rememberTool(
          { adapter, auth: adminAuth },
          { content: "Ghi chú triển khai tiếng Việt", scene: "dự án" },
        );
        expect(secondVi.duplicate).toBe(false);
        expect(secondVi.memory.scene).toBe("Dự Án");

        const dupVi = await rememberTool(
          { adapter, auth: adminAuth },
          { content: "Ghi chú kiến trúc Dự Án tiếng Việt", scene: "DỰ ÁN" },
        );
        expect(dupVi.duplicate).toBe(true);
        expect(dupVi.id).toBe(firstVi.id);

        // Moving scene via update_memory also reuses existing casing
        const otherNote = await rememberTool(
          { adapter, auth: adminAuth },
          { content: "Move me into dự án", scene: "TempScene" },
        );
        const moved = await updateMemoryTool(
          { adapter, auth: adminAuth },
          { id: otherNote.id, scene: "dự án" },
        );
        expect(moved.memory.scene).toBe("Dự Án");

        // Unrelated scene for isolation check
        await rememberTool(
          { adapter, auth: adminAuth },
          { content: "Secret other scene note", scene: "PrivateVault" },
        );

        // 3. Scoped token (`ownbrain`, `dự án`) can access `OwnBrain` and `Dự Án`, and NEVER `PrivateVault`
        const scopedAuth: AuthContext = {
          tokenId: "tok_scoped",
          name: "scoped-dev",
          permissions: "read",
          allowedScenes: ["ownbrain", "dự án"],
          isLocalStdio: false,
        };
        expect(canAccessScene(scopedAuth, "OwnBrain")).toBe(true);
        expect(canAccessScene(scopedAuth, "Dự Án")).toBe(true);
        expect(canAccessScene(scopedAuth, "PrivateVault")).toBe(false);

        const listRes = await listMemoriesTool(
          { adapter, auth: scopedAuth },
          { scene: "ownbrain" },
        );
        expect(listRes.total).toBe(2);

        const recallVi = await recallTool(
          { adapter, auth: scopedAuth },
          { query: "tiếng Việt", scene: "dự án" },
        );
        expect(recallVi.items.length).toBeGreaterThanOrEqual(2);

        const personaRes = await getPersonaTool(
          { adapter, auth: scopedAuth },
          { scene: "DỰ ÁN" },
        );
        expect(personaRes.total).toBe(1);

        const statusRes = await memoryStatusTool({ adapter, auth: scopedAuth }, {});
        expect(statusRes.total).toBe(5); // 2 OwnBrain + 3 Dự Án (NOT General or PrivateVault)
        expect(statusRes.by_scene["PrivateVault"]).toBeUndefined();

        const exportRes = await exportMemoryTool(
          { adapter, auth: scopedAuth },
          { format: "json", scene: "ownbrain" },
        );
        expect(exportRes.count).toBe(2);

        await expect(
          listMemoriesTool({ adapter, auth: scopedAuth }, { scene: "PrivateVault" }),
        ).rejects.toThrow(AuthorizationError);
      } finally {
        await adapter.close();
      }
      const raw = new DatabaseSync(dbPath);
      try {
        const ts = "2026-12-04T00:00:00.000Z";
        raw
          .prepare(
            `INSERT INTO memories (id, content, type, scene, scene_key, priority, content_normalized, content_hash, created_at, updated_at)
             VALUES (?, ?, 'fact', ?, ?, 85, ?, ?, ?, ?)`,
          )
          .run("mem_mix_1", "Legacy upper entry", "LegacyMix", "legacymix", "legacy upper entry", "h_mix_1", ts, ts);
        raw
          .prepare(
            `INSERT INTO memories (id, content, type, scene, scene_key, priority, content_normalized, content_hash, created_at, updated_at)
             VALUES (?, ?, 'fact', ?, ?, 85, ?, ?, ?, ?)`,
          )
          .run("mem_mix_2", "Legacy lower entry", "legacymix", "legacymix", "legacy lower entry", "h_mix_2", ts, ts);
      } finally {
        raw.close();
      }

      const reopened = new SQLiteAdapter(dbPath);
      await reopened.init();
      try {
        const mixList = await listMemoriesTool(
          { adapter: reopened, auth: adminAuth },
          { scene: "LEGACYMIX" },
        );
        expect(mixList.total).toBe(2);
        expect(mixList.items.map((m) => m.scene).sort()).toEqual(["LegacyMix", "legacymix"]);

        // 5. clear_memory scoped by scene deletes BOTH `LegacyMix` and `legacymix` while leaving other scenes untouched
        const clearedMix = await clearMemoryTool(
          { adapter: reopened, auth: adminAuth },
          { confirm: true, scene: "legacymix" },
        );
        expect(clearedMix.deleted).toBe(2);

        const afterClearMix = await listMemoriesTool(
          { adapter: reopened, auth: adminAuth },
          { scene: "LegacyMix" },
        );
        expect(afterClearMix.total).toBe(0);

        const privateStillThere = await listMemoriesTool(
          { adapter: reopened, auth: adminAuth },
          { scene: "PrivateVault" },
        );
        expect(privateStillThere.total).toBe(1);

        // 6. import_memory reuses existing scene casing (`OwnBrain`, `Dự Án`) and maps `general` -> `General`
        const imp = await importMemoryTool(
          { adapter: reopened, auth: adminAuth },
          {
            memories: [
              { content: "Imported lower ownbrain item", scene: "ownbrain" },
              { content: "Imported lower vietnamese item", scene: "dự án" },
              { content: "Imported lower general item", scene: "general" },
              { content: "OwnBrain uses SQLite FTS5", scene: "ownbrain" }, // dup of existing OwnBrain!
            ],
          },
        );
        expect(imp.imported).toBe(3);
        expect(imp.skipped).toBe(1);
        const importedOwn = await reopened.findMemoryByHash(
          "OWNBRAIN",
          await computeContentHash("Imported lower ownbrain item"),
        );
        expect(importedOwn?.scene).toBe("OwnBrain");
        const importedVi = await reopened.findMemoryByHash(
          "DỰ ÁN",
          await computeContentHash("Imported lower vietnamese item"),
        );
        expect(importedVi?.scene).toBe("Dự Án");
        const importedGen = await reopened.findMemoryByHash(
          "GENERAL",
          await computeContentHash("Imported lower general item"),
        );
        expect(importedGen?.scene).toBe("General");
      } finally {
        await reopened.close();
      }

      // 7. migrate-tencent reuses existing scene casing (`OwnBrain`) & maps `general` -> `General`
      const legacySrcPath = join(tempDir, "vectors.db");
      const src = new DatabaseSync(legacySrcPath);
      try {
        src.exec(`
          CREATE TABLE l1_records (
            record_id TEXT, content TEXT, type TEXT, priority INTEGER,
            scene_name TEXT, created_time TEXT, updated_time TEXT,
            timestamp_str TEXT, timestamp_start TEXT
          );
        `);
        src
          .prepare(
            "INSERT INTO l1_records VALUES ('r1', 'Migrated lower ownbrain note', 'fact', 80, 'ownbrain', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', NULL, NULL)",
          )
          .run();
        src
          .prepare(
            "INSERT INTO l1_records VALUES ('r2', 'Migrated lower general note', 'fact', 80, 'general', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', NULL, NULL)",
          )
          .run();
      } finally {
        src.close();
      }

      const migRes = await migrateTencentDatabase({
        sourcePath: legacySrcPath,
        targetDbPath: dbPath,
        dryRun: false,
      });
      expect(migRes.imported).toBe(2);
      expect(migRes.scenes.map((s) => s.scene).sort()).toEqual(["General", "OwnBrain"]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("backfills Vietnamese scene_key on local D1 after migrations 0001..0004 with 0 extra queries on steady-state init", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-p403-d1-mig4-"));
    const configPath = join(tempDir, "wrangler.toml");
    writeFileSync(
      configPath,
      [
        'name = "ownbrain-p403-d1-mig4-test"',
        'compatibility_date = "2026-10-05"',
        "",
        "[[d1_databases]]",
        'binding = "DB"',
        'database_name = "ownbrain-p403-mig4-local"',
        'database_id = "00000000-0000-0000-0000-000000000000"',
        "",
      ].join("\n"),
      "utf8",
    );
    const proxy = await getPlatformProxy<{ DB: D1DatabaseLike }>({
      configPath,
      persist: { path: join(tempDir, ".wrangler-state") },
    });

    const splitSqlStatements = (sql: string): string[] => {
      // Split SQL migration file into executable statements while keeping BEGIN...END trigger bodies intact.
      const cleaned = sql
        .split(/\r?\n/)
        .filter((line) => !line.trimStart().startsWith("--"))
        .join("\n");
      const out: string[] = [];
      let current = "";
      let inTrigger = false;
      for (const line of cleaned.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (/^CREATE\s+TRIGGER\b/i.test(trimmed)) {
          inTrigger = true;
        }
        current += (current ? "\n" : "") + line;
        if (inTrigger) {
          if (/^END\s*;$/i.test(trimmed)) {
            out.push(current.replace(/;\s*$/, "").trim());
            current = "";
            inTrigger = false;
          }
        } else if (trimmed.endsWith(";")) {
          out.push(current.replace(/;\s*$/, "").trim());
          current = "";
        }
      }
      if (current.trim().length > 0) {
        out.push(current.replace(/;\s*$/, "").trim());
      }
      return out;
    };

    const runMigration = async (fileName: string) => {
      const sql = readFileSync(join(process.cwd(), "migrations", fileName), "utf8");
      const stmts = splitSqlStatements(sql);
      await proxy.env.DB.batch(stmts.map((s) => proxy.env.DB.prepare(s)));
    };

    try {
      // 1. Apply migrations 0001..0003 (pre-scene_key D1 database)
      await runMigration("0001_initial.sql");
      await runMigration("0002_web_sessions.sql");
      await runMigration("0003_superseded_by.sql");

      // 2. Insert a Vietnamese uppercase scene record (`Dự Án`)
      const content = "Kế hoạch triển khai Dự Án trên Cloudflare D1";
      const normalized = normalizeForSearch(content);
      const hash = await computeContentHash(content);
      const ts = "2026-12-04T00:00:00.000Z";
      await proxy.env.DB.prepare(
        `INSERT INTO memories (id, content, type, scene, priority, device, client, content_normalized, content_hash, superseded_by, created_at, updated_at)
         VALUES (?, ?, 'fact', ?, 85, NULL, NULL, ?, ?, NULL, ?, ?)`,
      )
        .bind("mem_vi_legacy_d1", content, "Dự Án", normalized, hash, ts, ts)
        .run();

      // 3. Apply migration 0004 (SQLite LOWER('Dự Án') leaves uppercase 'Á' -> 'dự Án')
      await runMigration("0004_partial_superseded_and_scene_key.sql");

      // 4. Call D1Adapter.init() -> must Unicode-backfill 'Dự Án' -> 'dự án'
      const counter = createCountingD1(proxy.env.DB);
      const adapter = new D1Adapter(counter.db);
      counter.reset();
      await adapter.init();
      const upgradeInitQueries = counter.getCount();
      expect(upgradeInitQueries).toBe(2); // 1 batch (DDL + SELECT DISTINCT) + 1 batch (UPDATE)

      // 5. Filtering & searching by `'dự án'` MUST find the migrated `'Dự Án'` record
      const listed = await adapter.listMemories({
        allowedScenes: ["dự án"],
        scene: "dự án",
        limit: 10,
        offset: 0,
      });
      expect(listed.total).toBe(1);
      expect(listed.items[0]?.id).toBe("mem_vi_legacy_d1");
      expect(listed.items[0]?.scene).toBe("Dự Án");

      const searched = await adapter.searchMemories({
        query: normalizeForSearch("triển khai cloudflare"),
        allowedScenes: ["dự án"],
        scene: "dự án",
        limit: 10,
      });
      expect(searched.map((h) => h.memory.id)).toEqual(["mem_vi_legacy_d1"]);

      // 6. Steady-state D1Adapter.init() on already-clean DB MUST take only 1 D1 query (0 extra)
      counter.reset();
      await adapter.init();
      expect(counter.getCount()).toBe(1);
    } finally {
      await proxy.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("prevents duplicate import when legacy DB has two scene spellings or lowercase 'general', and remaps superseded_by to existing DB ID", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-p403-imp-legacy-"));
    const dbPath = join(tempDir, "legacy-variants.db");

    try {
      const adapter = new SQLiteAdapter(dbPath);
      await adapter.init();
      await adapter.close();

      // Seed legacy DB directly with:
      // 1) Two spellings of the same scene (`LegacyMix` + `legacymix`)
      // 2) Lowercase `general`
      const ts = "2026-12-04T00:00:00.000Z";
      const contentA = "Legacy mix entry A";
      const contentB = "Legacy mix entry B";
      const contentGen = "Legacy lowercase general entry";
      const hashA = await computeContentHash(contentA);
      const hashB = await computeContentHash(contentB);
      const hashGen = await computeContentHash(contentGen);

      const raw = new DatabaseSync(dbPath);
      try {
        const ins = raw.prepare(
          `INSERT INTO memories (id, content, type, scene, scene_key, priority, content_normalized, content_hash, created_at, updated_at)
           VALUES (?, ?, 'fact', ?, ?, 85, ?, ?, ?, ?)`,
        );
        ins.run("mem_mix_a", contentA, "LegacyMix", "legacymix", normalizeForSearch(contentA), hashA, ts, ts);
        ins.run("mem_mix_b", contentB, "legacymix", "legacymix", normalizeForSearch(contentB), hashB, ts, ts);
        ins.run("mem_gen_low", contentGen, "general", "general", normalizeForSearch(contentGen), hashGen, ts, ts);
      } finally {
        raw.close();
      }

      const reopened = new SQLiteAdapter(dbPath);
      await reopened.init();
      try {
        const adminAuth = createLocalStdioAuthContext();

        // Case 1: Re-importing item B under `legacymix` MUST skip (not duplicate into `LegacyMix`)
        // AND remap an imported superseded memory referencing item B's sourceId -> `mem_mix_b`!
        const impMix = await importMemoryTool(
          { adapter: reopened, auth: adminAuth },
          {
            memories: [
              { id: "src_b", content: contentB, scene: "legacymix" },
              {
                id: "src_old_for_b",
                content: "Older note replaced by B",
                scene: "legacymix",
                superseded_by: "src_b",
              },
            ],
          },
        );
        expect(impMix.total).toBe(2);
        expect(impMix.imported).toBe(1);
        expect(impMix.skipped).toBe(1);

        const allMix = await reopened.listMemories({
          allowedScenes: ["*"],
          scene: "legacymix",
          includeSuperseded: true,
          limit: 20,
          offset: 0,
        });
        expect(allMix.total).toBe(3); // A, B (not duplicated!), and Older note
        const olderRec = allMix.items.find((m) => m.content === "Older note replaced by B");
        expect(olderRec?.superseded_by).toBe("mem_mix_b");

        // Case 2: Re-importing item under lowercase `general` (or `General`) MUST skip (not duplicate into `General`)
        const impGen = await importMemoryTool(
          { adapter: reopened, auth: adminAuth },
          {
            memories: [
              { content: contentGen, scene: "general" },
              { content: contentGen, scene: "General" },
            ],
          },
        );
        expect(impGen.total).toBe(2);
        expect(impGen.imported).toBe(0);
        expect(impGen.skipped).toBe(2);

        const allGen = await reopened.listMemories({
          allowedScenes: ["*"],
          scene: "General",
          includeSuperseded: true,
          limit: 20,
          offset: 0,
        });
        expect(allGen.total).toBe(1);
      } finally {
        await reopened.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("P4-03 Item 9: searchMemories surfaces DB errors instead of swallowing them", () => {
  it("throws when memories_fts is missing/corrupted in SQLiteAdapter and D1Adapter instead of returning []", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-p403-fts-err-"));
    const dbPath = join(tempDir, "broken.db");
    try {
      const adapter = new SQLiteAdapter(dbPath);
      await adapter.init();
      await adapter.close();

      // Drop memories_fts to simulate a broken/corrupted FTS index
      const raw = new DatabaseSync(dbPath);
      try {
        raw.exec("DROP TABLE memories_fts;");
      } finally {
        raw.close();
      }

      // Open and then drop FTS table while handle is open to simulate mid-flight DB corruption
      const brokenSqlite = new SQLiteAdapter(dbPath);
      await brokenSqlite.init();
      try {
        const raw2 = new DatabaseSync(dbPath);
        try {
          raw2.exec("DROP TABLE memories_fts;");
        } finally {
          raw2.close();
        }

        await expect(
          brokenSqlite.searchMemories({
            query: "postgres",
            allowedScenes: ["*"],
            limit: 5,
          }),
        ).rejects.toThrow();
      } finally {
        await brokenSqlite.close();
      }

      // Also verify D1Adapter propagates FTS DB errors
      const failingD1: D1DatabaseLike = {
        prepare() {
          const stmt = {
            bind() {
              return stmt;
            },
            async first() {
              throw new Error("D1_ERROR: database disk image is malformed");
            },
            async all() {
              throw new Error("D1_ERROR: database disk image is malformed");
            },
            async run() {
              throw new Error("D1_ERROR: database disk image is malformed");
            },
          };
          return stmt;
        },
        async batch() {
          throw new Error("D1_ERROR: database disk image is malformed");
        },
      };
      const d1Adapter = new D1Adapter(failingD1);
      await expect(
        d1Adapter.searchMemories({
          query: "postgres",
          allowedScenes: ["*"],
          limit: 5,
        }),
      ).rejects.toThrow(/malformed/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
