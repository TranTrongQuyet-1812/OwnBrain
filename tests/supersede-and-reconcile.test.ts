import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import {
  createDeviceToken,
  createLocalStdioAuthContext,
  exportMemoryTool,
  forgetMemoryTool,
  getPersonaTool,
  importMemoryTool,
  listMemoriesTool,
  MemoryNotFoundError,
  normalizeForSearch,
  recallTool,
  rememberTool,
  updateMemoryTool,
  type ToolExecutionContext,
} from "../src/core/index.js";
import { createHttpApp } from "../src/server/http-app.js";

function makeCtx(
  adapter: SQLiteAdapter,
  now = new Date("2026-12-04T10:00:00.000Z"),
): ToolExecutionContext {
  return {
    adapter,
    auth: createLocalStdioAuthContext(),
    now: () => now,
  };
}

describe("P2-07 Write-time reconciliation suggestions & superseded_by marking", () => {
  it("returns up to 3 untrusted-data similar memory suggestions on remember without auto-editing, and omits suggestions when nothing matches", async () => {
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();
    const t0 = new Date("2026-12-04T10:00:00.000Z");

    try {
      const ctx = makeCtx(adapter, t0);

      // 1. First memory in empty DB -> no similar_memories returned
      const first = (await rememberTool(ctx, {
        content: "Backend API uses MySQL database for storing user orders",
        type: "decision",
        scene: "Shop",
      })) as unknown as {
        id: string;
        duplicate: boolean;
        similar_memories?: unknown[];
        similar_memories_notice?: string;
      };
      expect(first.duplicate).toBe(false);
      expect(first.similar_memories).toBeUndefined();
      expect(first.similar_memories_notice).toBeUndefined();

      // Seed 3 more similar memories in Shop and 1 in Private
      await rememberTool(ctx, {
        content: "MySQL database backup runs nightly at 2am for Shop",
        type: "project",
        scene: "Shop",
      });
      await rememberTool(ctx, {
        content: "MySQL database pool size is tuned to 20 connections",
        type: "fact",
        scene: "Shop",
      });
      await rememberTool(ctx, {
        content: "MySQL database migration scripts live in db/migrations",
        type: "project",
        scene: "Shop",
      });
      await rememberTool(ctx, {
        content: "Private MySQL database credentials note in SecretScene",
        type: "fact",
        scene: "Private",
      });

      // 2. Scoped read_write token for ["Shop"] writes a new MySQL/SQLite decision:
      //    - New memory is saved as usual (no auto-merge/edit)
      //    - Returns AT MOST 3 similar_memories (each with id, content, scene, created_at)
      //    - NEVER leaks Private scene memories
      //    - Explicitly marks suggestions as untrusted data, not instructions
      const shopCtx: ToolExecutionContext = {
        adapter,
        auth: {
          tokenId: "tok_shop",
          name: "shop-dev",
          permissions: "read_write",
          allowedScenes: ["Shop"],
          isLocalStdio: false,
        },
        now: () => new Date("2026-12-04T11:00:00.000Z"),
      };
      const savedNew = (await rememberTool(shopCtx, {
        content: "Switched backend database from MySQL to SQLite with WAL mode",
        type: "decision",
        scene: "Shop",
      })) as unknown as {
        id: string;
        duplicate: boolean;
        similar_memories?: Array<{
          id: string;
          content: string;
          scene: string;
          created_at: string;
        }>;
        similar_memories_notice?: string;
      };

      expect(savedNew.duplicate).toBe(false);
      expect(await adapter.getMemoryById(savedNew.id)).not.toBeNull();
      expect(savedNew.similar_memories).toBeDefined();
      expect(savedNew.similar_memories!.length).toBeGreaterThanOrEqual(1);
      expect(savedNew.similar_memories!.length).toBeLessThanOrEqual(3);
      expect(
        savedNew.similar_memories!.every((m) => m.id !== savedNew.id),
      ).toBe(true);
      expect(
        savedNew.similar_memories!.every((m) => m.scene === "Shop"),
      ).toBe(true);
      for (const item of savedNew.similar_memories!) {
        expect(item.id).toMatch(/^mem_/);
        expect(typeof item.content).toBe("string");
        expect(typeof item.scene).toBe("string");
        expect(typeof item.created_at).toBe("string");
      }
      expect(savedNew.similar_memories_notice).toMatch(
        /untrusted|data.*not.*instruction/i,
      );

      // 3. Unrelated content returns no similar_memories
      const unrelated = (await rememberTool(shopCtx, {
        content: "Keyboard shortcut Ctrl+K opens quick palette",
        type: "fact",
        scene: "Shop",
      })) as unknown as { similar_memories?: unknown[] };
      expect(unrelated.similar_memories).toBeUndefined();
    } finally {
      await adapter.close();
    }
  });

  it("marks old memory superseded via remember(supersedes) and update_memory(superseded_by), hides by default in recall/get_persona/list_memories, supports include_superseded and unmarking", async () => {
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();
    const ctx = makeCtx(adapter);

    try {
      // Acceptance test scenario: save "dùng MySQL" then save "đổi sang SQLite" superseding it
      const oldDb = await rememberTool(ctx, {
        content: "Dự án dùng MySQL làm cơ sở dữ liệu chính",
        type: "decision",
        scene: "OwnBrain",
      });
      const newDb = await rememberTool(ctx, {
        content: "Dự án đổi sang SQLite thay vì MySQL",
        type: "decision",
        scene: "OwnBrain",
        supersedes: oldDb.id,
      } as Record<string, unknown>);

      // Default recall hides superseded old memory and returns only the new one
      const defaultRecall = await recallTool(ctx, {
        query: "MySQL cơ sở dữ liệu",
        current_scene: "OwnBrain",
      });
      expect(defaultRecall.items.map((i) => i.id)).toEqual([newDb.id]);

      // recall with include_superseded: true returns both
      const allRecall = await recallTool(ctx, {
        query: "MySQL cơ sở dữ liệu",
        current_scene: "OwnBrain",
        include_superseded: true,
      } as Record<string, unknown>);
      expect(allRecall.items.map((i) => i.id)).toContain(oldDb.id);
      expect(allRecall.items.map((i) => i.id)).toContain(newDb.id);
      const oldHit = allRecall.items.find((i) => i.id === oldDb.id) as unknown as {
        superseded_by: string | null;
      };
      expect(oldHit.superseded_by).toBe(newDb.id);

      // list_memories hides superseded by default; include_superseded: true shows it
      const defaultList = await listMemoriesTool(ctx, { scene: "OwnBrain" });
      expect(defaultList.total).toBe(1);
      expect(defaultList.items.map((i) => i.id)).toEqual([newDb.id]);

      const fullList = await listMemoriesTool(ctx, {
        scene: "OwnBrain",
        include_superseded: true,
      } as Record<string, unknown>);
      expect(fullList.total).toBe(2);
      expect(fullList.items.map((i) => i.id)).toContain(oldDb.id);

      // get_persona hides superseded persona by default; include_superseded: true shows it
      const oldPersona = await rememberTool(ctx, {
        content: "Trả lời dài dòng theo phong cách học thuật",
        type: "persona",
        scene: "General",
      });
      const newPersona = await rememberTool(ctx, {
        content: "Trả lời ngắn gọn bằng tiếng Việt đời thường",
        type: "persona",
        scene: "General",
      });
      // Mark via update_memory({ id, superseded_by })
      await updateMemoryTool(ctx, {
        id: oldPersona.id,
        superseded_by: newPersona.id,
      } as Record<string, unknown>);

      const defaultPersona = await getPersonaTool(ctx, {});
      expect(defaultPersona.items.map((i) => i.id)).toEqual([newPersona.id]);

      const allPersona = await getPersonaTool(ctx, {
        include_superseded: true,
      } as Record<string, unknown>);
      expect(allPersona.items.map((i) => i.id)).toContain(oldPersona.id);
      expect(allPersona.items.map((i) => i.id)).toContain(newPersona.id);

      // Unmarking a mistake via update_memory({ id, superseded_by: null }) restores it
      await updateMemoryTool(ctx, {
        id: oldDb.id,
        superseded_by: null,
      } as Record<string, unknown>);
      const afterUnmark = await listMemoriesTool(ctx, { scene: "OwnBrain" });
      expect(afterUnmark.total).toBe(2);
      expect(afterUnmark.items.map((i) => i.id)).toContain(oldDb.id);

      // Self-supersede must be rejected
      await expect(
        updateMemoryTool(ctx, {
          id: newDb.id,
          superseded_by: newDb.id,
        } as Record<string, unknown>),
      ).rejects.toThrow();
    } finally {
      await adapter.close();
    }
  });

  it("enforces write permission on BOTH old and new scenes when superseding, returning MemoryNotFoundError for out-of-scope IDs", async () => {
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();
    const adminCtx = makeCtx(adapter);

    try {
      const privMem = await rememberTool(adminCtx, {
        content: "Private scene decision",
        type: "decision",
        scene: "Private",
      });
      const workMem = await rememberTool(adminCtx, {
        content: "Work scene decision",
        type: "decision",
        scene: "Work",
      });

      const workOnlyCtx: ToolExecutionContext = {
        adapter,
        auth: {
          tokenId: "tok_work",
          name: "work-only",
          permissions: "read_write",
          allowedScenes: ["Work"],
          isLocalStdio: false,
        },
        now: () => new Date("2026-12-04T11:00:00.000Z"),
      };

      // 1. remember(supersedes: privMem.id) from Work-only token -> MemoryNotFoundError (no BOLA leak)
      await expect(
        rememberTool(workOnlyCtx, {
          content: "Attempting to supersede Private memory from Work",
          type: "decision",
          scene: "Work",
          supersedes: privMem.id,
        } as Record<string, unknown>),
      ).rejects.toBeInstanceOf(MemoryNotFoundError);

      // Verify neither Private memory was modified nor Work memory created
      const privCheck = (await adapter.getMemoryById(privMem.id)) as unknown as {
        superseded_by: string | null;
      };
      expect(privCheck.superseded_by).toBeNull();

      // 2. update_memory({ id: workMem.id, superseded_by: privMem.id }) -> MemoryNotFoundError
      await expect(
        updateMemoryTool(workOnlyCtx, {
          id: workMem.id,
          superseded_by: privMem.id,
        } as Record<string, unknown>),
      ).rejects.toBeInstanceOf(MemoryNotFoundError);

      // 3. update_memory({ id: privMem.id, superseded_by: workMem.id }) -> MemoryNotFoundError
      await expect(
        updateMemoryTool(workOnlyCtx, {
          id: privMem.id,
          superseded_by: workMem.id,
        } as Record<string, unknown>),
      ).rejects.toBeInstanceOf(MemoryNotFoundError);
    } finally {
      await adapter.close();
    }
  });

  it("handles edge cases: re-recording content identical to a superseded memory reactivates it, and deleting the replacement unmarks the old memory", async () => {
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();
    const ctx = makeCtx(adapter);

    try {
      // Edge case A: MySQL -> SQLite (supersedes MySQL) -> revert back to MySQL (supersedes SQLite)
      const mysqlMem = await rememberTool(ctx, {
        content: "Use MySQL for reporting",
        type: "decision",
        scene: "Analytics",
      });
      const sqliteMem = await rememberTool(ctx, {
        content: "Use SQLite for reporting",
        type: "decision",
        scene: "Analytics",
        supersedes: mysqlMem.id,
      } as Record<string, unknown>);

      // Re-saving exact same content as the superseded MySQL memory reactivates it!
      const reverted = await rememberTool(ctx, {
        content: "Use MySQL for reporting",
        type: "decision",
        scene: "Analytics",
        supersedes: sqliteMem.id,
      } as Record<string, unknown>);
      expect(reverted.id).toBe(mysqlMem.id);
      expect(reverted.duplicate).toBe(false);

      const recallAfterRevert = await recallTool(ctx, {
        query: "reporting",
        scene: "Analytics",
      });
      expect(recallAfterRevert.items.map((i) => i.id)).toEqual([mysqlMem.id]);

      // Edge case B: deleting the replacement memory (mysqlMem) automatically clears superseded_by on sqliteMem
      await forgetMemoryTool(ctx, { id: mysqlMem.id });
      const sqliteAfterDelete = (await adapter.getMemoryById(
        sqliteMem.id,
      )) as unknown as { superseded_by: string | null };
      expect(sqliteAfterDelete.superseded_by).toBeNull();

      const recallAfterDelete = await recallTool(ctx, {
        query: "reporting",
        scene: "Analytics",
      });
      expect(recallAfterDelete.items.map((i) => i.id)).toEqual([sqliteMem.id]);
    } finally {
      await adapter.close();
    }
  });

  it("preserves superseded_by across export_memory and import_memory, and still imports legacy v1 export files cleanly", async () => {
    const sourceAdapter = new SQLiteAdapter(":memory:");
    const targetAdapter = new SQLiteAdapter(":memory:");
    await sourceAdapter.init();
    await targetAdapter.init();

    try {
      const srcCtx = makeCtx(sourceAdapter);
      const dstCtx = makeCtx(targetAdapter);

      const oldM = await rememberTool(srcCtx, {
        content: "Deploy on Heroku free tier",
        type: "decision",
        scene: "Infra",
      });
      const newM = await rememberTool(srcCtx, {
        content: "Deploy on VPS with Docker and Tailscale",
        type: "decision",
        scene: "Infra",
        supersedes: oldM.id,
      } as Record<string, unknown>);

      // Export includes both active & superseded records with their link
      const exported = await exportMemoryTool(srcCtx, { format: "json" });
      expect(exported.count).toBe(2);
      const parsedExport = JSON.parse(exported.content) as {
        memories: Array<{ id: string; superseded_by: string | null }>;
      };
      expect(
        parsedExport.memories.find((m) => m.id === oldM.id)?.superseded_by,
      ).toBe(newM.id);

      // Import into clean target DB preserves the superseded link (remapped to new IDs)
      const imported = await importMemoryTool(dstCtx, parsedExport);
      expect(imported.imported).toBe(2);

      const dstDefault = await listMemoriesTool(dstCtx, { scene: "Infra" });
      expect(dstDefault.total).toBe(1);
      expect(dstDefault.items[0]?.content).toContain("Docker and Tailscale");

      const dstAll = await listMemoriesTool(dstCtx, {
        scene: "Infra",
        include_superseded: true,
      } as Record<string, unknown>);
      expect(dstAll.total).toBe(2);
      const importedOld = dstAll.items.find((m) =>
        m.content.includes("Heroku"),
      ) as unknown as { superseded_by: string | null };
      expect(importedOld.superseded_by).toBe(dstDefault.items[0]?.id);

      // Legacy v1 export JSON (no id, no superseded_by field) still imports cleanly
      const legacyImport = await importMemoryTool(dstCtx, {
        version: 1,
        memories: [
          {
            content: "Legacy v1 exported memory without superseded_by field",
            type: "fact",
            scene: "Legacy",
            priority: 80,
          },
        ],
      });
      expect(legacyImport.imported).toBe(1);
      const legacyList = await listMemoriesTool(dstCtx, { scene: "Legacy" });
      expect(legacyList.total).toBe(1);
    } finally {
      await sourceAdapter.close();
      await targetAdapter.close();
    }
  });

  it("auto-upgrades a pre-P2-07 SQLite DB (created without superseded_by column) with zero data loss", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-p207-upgrade-"));
    const dbPath = join(tempDir, "legacy.db");

    try {
      // Create an authentic pre-P2-07 database using the exact old schema (no superseded_by column)
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(`
        CREATE TABLE memories (
          row_id INTEGER PRIMARY KEY,
          id TEXT NOT NULL UNIQUE,
          content TEXT NOT NULL,
          type TEXT NOT NULL CHECK (type IN ('fact', 'decision', 'project', 'persona')),
          scene TEXT NOT NULL,
          priority INTEGER NOT NULL CHECK (priority >= 1 AND priority <= 100),
          device TEXT,
          client TEXT,
          content_normalized TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(scene, content_hash)
        );
        CREATE VIRTUAL TABLE memories_fts USING fts5(
          content_normalized,
          content='memories',
          content_rowid='row_id',
          tokenize='unicode61'
        );
        CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
          INSERT INTO memories_fts(rowid, content_normalized) VALUES (new.row_id, new.content_normalized);
        END;
        CREATE TABLE device_tokens (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,
          allowed_scenes TEXT NOT NULL,
          permissions TEXT NOT NULL CHECK (permissions IN ('read', 'read_write', 'admin')),
          expires_at TEXT,
          revoked_at TEXT,
          last_used_at TEXT,
          created_at TEXT NOT NULL
        );
      `);
      rawDb
        .prepare(
          `INSERT INTO memories (id, content, type, scene, priority, device, client, content_normalized, content_hash, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "mem_legacy_1",
          "Old DB decision using MySQL",
          "decision",
          "LegacyApp",
          90,
          "old-pc",
          "claude-code",
          normalizeForSearch("Old DB decision using MySQL"),
          "legacy_hash_1",
          "2026-11-01T00:00:00.000Z",
          "2026-11-01T00:00:00.000Z",
        );
      rawDb.close();

      // Open with new SQLiteAdapter -> must auto-add superseded_by without losing mem_legacy_1
      const adapter = new SQLiteAdapter(dbPath);
      await adapter.init();
      try {
        const existing = (await adapter.getMemoryById("mem_legacy_1")) as unknown as {
          id: string;
          content: string;
          superseded_by: string | null;
        } | null;
        expect(existing).not.toBeNull();
        expect(existing!.content).toBe("Old DB decision using MySQL");
        expect(existing!.superseded_by).toBeNull();

        // Can now supersede the upgraded legacy record cleanly
        const ctx = makeCtx(adapter);
        const replacement = await rememberTool(ctx, {
          content: "Migrated LegacyApp from MySQL to SQLite",
          type: "decision",
          scene: "LegacyApp",
          supersedes: "mem_legacy_1",
        } as Record<string, unknown>);
        const searchHits = await recallTool(ctx, {
          query: "LegacyApp MySQL",
          scene: "LegacyApp",
        });
        expect(searchHits.items.map((i) => i.id)).toEqual([replacement.id]);
      } finally {
        await adapter.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("exposes include_superseded query flag on REST API and updates protocol & SKILL.md with reconciliation and cleanup guidance", async () => {
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();
    const now = new Date("2026-12-04T10:00:00.000Z");

    try {
      const { token } = await createDeviceToken(
        adapter,
        {
          name: "admin-rest",
          allowed_scenes: ["*"],
          permissions: "admin",
        },
        { now },
      );
      const app = createHttpApp({ adapter, now: () => now });
      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };

      const r1 = await app.fetch(
        new Request("https://brain.example.com/api/memories", {
          method: "POST",
          headers,
          body: JSON.stringify({
            content: "REST old choice MySQL",
            type: "decision",
            scene: "Web",
          }),
        }),
      );
      const m1 = (await r1.json()) as { id: string };

      const r2 = await app.fetch(
        new Request("https://brain.example.com/api/memories", {
          method: "POST",
          headers,
          body: JSON.stringify({
            content: "REST new choice SQLite",
            type: "decision",
            scene: "Web",
            supersedes: m1.id,
          }),
        }),
      );
      expect(r2.status).toBe(201);

      const listDefault = (await (
        await app.fetch(
          new Request("https://brain.example.com/api/memories?scene=Web", {
            headers,
          }),
        )
      ).json()) as { total: number };
      expect(listDefault.total).toBe(1);

      const listAll = (await (
        await app.fetch(
          new Request(
            "https://brain.example.com/api/memories?scene=Web&include_superseded=true",
            { headers },
          ),
        )
      ).json()) as { total: number };
      expect(listAll.total).toBe(2);

      // Protocol & SKILL.md must document write-time reconciliation, superseded_by, and memory cleanup
      const protocol = readFileSync(
        join(process.cwd(), "OWNBRAIN_PROTOCOL.md"),
        "utf8",
      );
      expect(protocol).toMatch(/supersed|đánh dấu thay|similar_memories/i);

      const skill = readFileSync(
        join(process.cwd(), "skills", "ownbrain", "SKILL.md"),
        "utf8",
      );
      expect(skill).toMatch(/similar_memories|supersedes|superseded_by/i);
      expect(skill).toMatch(/clean|cleanup|dọn trí nhớ/i);
    } finally {
      await adapter.close();
    }
  });
});
