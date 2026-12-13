import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import {
  authenticateToken,
  AuthorizationError,
  createDeviceToken,
  createLocalStdioAuthContext,
  rememberTool,
  SecretDetectedError,
  type AuthContext,
} from "../src/core/index.js";
import {
  clearMemoryTool,
  EXPORT_FORMAT_VERSION,
  exportMemoryTool,
  getPersonaTool,
  importMemoryTool,
  memoryStatusTool,
} from "../src/core/admin-tools.js";

describe("core admin tools (get_persona, memory_status, export, import, clear)", () => {
  let adapter: SQLiteAdapter;
  let adminAuth: AuthContext;
  let workReadAuth: AuthContext;
  let workWriteAuth: AuthContext;
  let multiReadAuth: AuthContext;

  const fixedNow = () => new Date("2026-12-03T10:00:00.000Z");

  beforeEach(async () => {
    adapter = new SQLiteAdapter(":memory:");
    await adapter.init();

    adminAuth = createLocalStdioAuthContext();
    workReadAuth = {
      tokenId: "tok_work_r",
      name: "work-reader",
      permissions: "read",
      allowedScenes: ["Work"],
      isLocalStdio: false,
    };
    workWriteAuth = {
      tokenId: "tok_work_rw",
      name: "work-writer",
      permissions: "read_write",
      allowedScenes: ["Work"],
      isLocalStdio: false,
    };
    multiReadAuth = {
      tokenId: "tok_multi_r",
      name: "multi-reader",
      permissions: "read",
      allowedScenes: ["Work", "General"],
      isLocalStdio: false,
    };
  });

  afterEach(async () => {
    await adapter.close();
  });

  describe("getPersonaTool", () => {
    it("returns deduplicated persona memories strictly within allowed scenes", async () => {
      await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        {
          content: "Prefers concise Vietnamese answers",
          type: "persona",
          scene: "General",
          priority: 80,
        },
      );
      await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        {
          content: "prefers concise vietnamese answers",
          type: "persona",
          scene: "Work",
          priority: 95,
        },
      );
      await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        {
          content: "Uses TypeScript strict mode at work",
          type: "persona",
          scene: "Work",
          priority: 85,
        },
      );
      await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        {
          content: "Work fact that is not persona",
          type: "fact",
          scene: "Work",
        },
      );
      await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        {
          content: "Private personal preference",
          type: "persona",
          scene: "Private",
          priority: 90,
        },
      );

      // Multi-scene token deduplicates identical persona across General & Work, keeping higher priority
      const multi = await getPersonaTool({ adapter, auth: multiReadAuth }, {});
      expect(multi.total).toBe(2);
      expect(multi.items.map((i) => i.scene)).toEqual(["Work", "Work"]);
      expect(multi.items[0]?.priority).toBe(95);
      expect(multi.items.some((i) => i.scene === "Private")).toBe(false);

      // Work-only token never sees General or Private
      const workOnly = await getPersonaTool({ adapter, auth: workReadAuth }, {});
      expect(workOnly.total).toBe(2);
      expect(workOnly.items.every((i) => i.scene === "Work")).toBe(true);

      // Requesting forbidden scene throws AuthorizationError
      await expect(
        getPersonaTool({ adapter, auth: workReadAuth }, { scene: "Private" }),
      ).rejects.toThrow(AuthorizationError);

      // Accented Vietnamese personas with different diacritics must NOT deduplicate
      await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        { content: "Thích bán hàng", type: "persona", scene: "Work" },
      );
      await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        { content: "Thích bàn hàng", type: "persona", scene: "Work" },
      );
      const accentedPersona = await getPersonaTool(
        { adapter, auth: workReadAuth },
        { scene: "Work" },
      );
      expect(accentedPersona.items.map((i) => i.content)).toEqual(
        expect.arrayContaining(["Thích bán hàng", "Thích bàn hàng"]),
      );

      // Secret in scene hits Secret Guard first without echoing the secret
      const fakeGhp = ["ghp", "FakeToken0123456789abcdef0123456789A"].join("_");
      let errCaught: unknown;
      try {
        await getPersonaTool({ adapter, auth: workReadAuth }, { scene: fakeGhp });
      } catch (err) {
        errCaught = err;
      }
      expect(errCaught).toBeInstanceOf(SecretDetectedError);
      expect((errCaught as Error).message).not.toContain(fakeGhp);
    });
  });

  describe("memoryStatusTool", () => {
    it("reports driver health and counts scoped strictly to the token", async () => {
      await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        { content: "Work A", scene: "Work", device: "work-laptop" },
      );
      await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        { content: "Work B", scene: "Work", device: "work-laptop" },
      );
      await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        { content: "Private A", scene: "Private", device: "home-pc" },
      );

      const adminStatus = await memoryStatusTool(
        { adapter, auth: adminAuth },
        {},
      );
      expect(adminStatus).toEqual({
        healthy: true,
        driver: "sqlite",
        total: 3,
        by_scene: { Work: 2, Private: 1 },
        by_device: { "work-laptop": 2, "home-pc": 1 },
      });

      const workStatus = await memoryStatusTool(
        { adapter, auth: workReadAuth },
        {},
      );
      expect(workStatus).toEqual({
        healthy: true,
        driver: "sqlite",
        total: 2,
        by_scene: { Work: 2 },
        by_device: { "work-laptop": 2 },
      });
    });
  });

  describe("exportMemoryTool and importMemoryTool", () => {
    it("exports scoped JSON/Markdown without tokens or hashes, and round-trips cleanly into an empty DB", async () => {
      const { token: rawDeviceToken } = await createDeviceToken(
        adapter,
        {
          name: "home-admin",
          allowed_scenes: ["*"],
          permissions: "admin",
        },
        { now: fixedNow() },
      );

      await rememberTool(
        {
          adapter,
          auth: adminAuth,
          now: () => new Date("2026-12-03T10:00:00.000Z"),
        },
        {
          content: "Đường dẫn dự án Work",
          type: "project",
          scene: "Work",
          priority: 90,
          device: "work-laptop",
          client: "claude-code",
        },
      );
      await rememberTool(
        {
          adapter,
          auth: adminAuth,
          now: () => new Date("2026-12-03T11:00:00.000Z"),
        },
        {
          content: "Quyết định riêng tư",
          type: "decision",
          scene: "Private",
          priority: 95,
          device: "home-pc",
          client: "antigravity",
        },
      );

      // Work-scoped export must only contain Work memories, never Private, tokens, or hashes
      const workJson = await exportMemoryTool(
        { adapter, auth: workReadAuth, now: fixedNow },
        { format: "json" },
      );
      expect(workJson.format).toBe("json");
      expect(workJson.count).toBe(1);
      expect(workJson.content).not.toContain("Quyết định riêng tư");
      expect(workJson.content).not.toContain(rawDeviceToken);
      expect(workJson.content).not.toContain("token_hash");
      expect(workJson.content).not.toContain("content_hash");
      expect(workJson.content).not.toContain("content_normalized");

      const workMd = await exportMemoryTool(
        { adapter, auth: workReadAuth, now: fixedNow },
        { format: "markdown" },
      );
      expect(workMd.format).toBe("markdown");
      expect(workMd.count).toBe(1);
      expect(workMd.content).toContain("Đường dẫn dự án Work");
      expect(workMd.content).not.toContain("Quyết định riêng tư");
      expect(workMd.content).not.toContain(rawDeviceToken);

      // Export must reject filesystem path fields, forbidden scenes, and secrets in scene without echoing
      await expect(
        exportMemoryTool(
          { adapter, auth: adminAuth },
          { format: "json", outputPath: "/tmp/leak.json" },
        ),
      ).rejects.toThrow(ZodError);
      await expect(
        exportMemoryTool(
          { adapter, auth: workReadAuth },
          { format: "json", scene: "Private" },
        ),
      ).rejects.toThrow(AuthorizationError);

      const fakeGhp = ["ghp", "FakeToken0123456789abcdef0123456789A"].join("_");
      let exportSecretErr: unknown;
      try {
        await exportMemoryTool(
          { adapter, auth: workReadAuth },
          { format: "json", scene: fakeGhp },
        );
      } catch (err) {
        exportSecretErr = err;
      }
      expect(exportSecretErr).toBeInstanceOf(SecretDetectedError);
      expect((exportSecretErr as Error).message).not.toContain(fakeGhp);

      // Fail-closed token with allowedScenes: [] is rejected across status, persona, and export
      const emptyScopeAuth: AuthContext = {
        tokenId: "tok_empty",
        name: "empty-reader",
        permissions: "read",
        allowedScenes: [],
        isLocalStdio: false,
      };
      await expect(
        memoryStatusTool({ adapter, auth: emptyScopeAuth }, {}),
      ).rejects.toThrow(AuthorizationError);
      await expect(
        getPersonaTool({ adapter, auth: emptyScopeAuth }, {}),
      ).rejects.toThrow(AuthorizationError);
      await expect(
        exportMemoryTool({ adapter, auth: emptyScopeAuth }, {}),
      ).rejects.toThrow(AuthorizationError);

      // Full admin export -> import into a brand-new empty DB must match identically
      const fullExport = await exportMemoryTool(
        { adapter, auth: adminAuth, now: fixedNow },
        { format: "json" },
      );
      const parsedExport = JSON.parse(fullExport.content) as {
        version: number;
        exported_at: string;
        memories: Array<Record<string, unknown>>;
      };
      expect(parsedExport.version).toBe(EXPORT_FORMAT_VERSION);
      expect(parsedExport.memories).toHaveLength(2);

      const targetDb = new SQLiteAdapter(":memory:");
      await targetDb.init();
      try {
        const firstImport = await importMemoryTool(
          { adapter: targetDb, auth: adminAuth, now: fixedNow },
          parsedExport,
        );
        expect(firstImport).toEqual({
          total: 2,
          imported: 2,
          skipped: 0,
          conflicted: 0,
          blocked: 0,
          blocked_items: [],
          conflict_groups: [],
        });

        // Re-exporting from target DB yields identical memory fields (ignoring newly generated IDs)
        const reExport = await exportMemoryTool(
          { adapter: targetDb, auth: adminAuth, now: fixedNow },
          { format: "json" },
        );
        const stripId = (raw: string) =>
          (
            JSON.parse(raw) as { memories: Array<Record<string, unknown>> }
          ).memories.map(({ id: _id, ...rest }) => rest);
        expect(stripId(reExport.content)).toEqual(stripId(fullExport.content));

        // Importing the same payload a second time skips all duplicates
        const secondImport = await importMemoryTool(
          { adapter: targetDb, auth: adminAuth, now: fixedNow },
          parsedExport,
        );
        expect(secondImport).toEqual({
          total: 2,
          imported: 0,
          skipped: 2,
          conflicted: 0,
          blocked: 0,
          blocked_items: [],
          conflict_groups: [],
        });
      } finally {
        await targetDb.close();
      }
    });

    it("enforces admin permission, blocks secrets without echoing them, deduplicates, and rejects file paths on import", async () => {
      const fakeKey = ["sk", "fake0123456789abcdef0123456789"].join("-");

      // Non-admin tokens cannot import
      await expect(
        importMemoryTool(
          { adapter, auth: workReadAuth, now: fixedNow },
          { memories: [{ content: "Valid note", scene: "Work" }] },
        ),
      ).rejects.toThrow(AuthorizationError);
      await expect(
        importMemoryTool(
          { adapter, auth: workWriteAuth, now: fixedNow },
          { memories: [{ content: "Valid note", scene: "Work" }] },
        ),
      ).rejects.toThrow(AuthorizationError);

      // File path fields are rejected by strict Zod schema
      await expect(
        importMemoryTool(
          { adapter, auth: adminAuth, now: fixedNow },
          { memories: [{ content: "Valid" }], filePath: "vectors.db" },
        ),
      ).rejects.toThrow(ZodError);

      // Mixed batch: 1 valid, 1 duplicate within batch, 4 secret-blocked (content, device, scene, client)
      const result = await importMemoryTool(
        { adapter, auth: adminAuth, now: fixedNow },
        {
          memories: [
            { content: "Valid architecture note", scene: "OwnBrain" },
            { content: "  valid   architecture note ", scene: "OwnBrain" },
            { content: `Leaked key ${fakeKey}`, scene: "OwnBrain" },
            {
              content: "Safe content",
              scene: "OwnBrain",
              device: `dev-${fakeKey}`,
            },
            {
              content: "Safe content 2",
              scene: `scene-${fakeKey}`,
            },
            {
              content: "Safe content 3",
              scene: "OwnBrain",
              client: `cli-${fakeKey}`,
            },
          ],
        },
      );

      expect(result.total).toBe(6);
      expect(result.imported).toBe(1);
      expect(result.skipped).toBe(1);
      expect(result.blocked).toBe(4);
      expect(result.imported + result.skipped + result.blocked).toBe(
        result.total,
      );
      expect(result.blocked_items.map((b) => b.index)).toEqual([2, 3, 4, 5]);
      for (const item of result.blocked_items) {
        expect(item.reason).not.toContain(fakeKey);
      }
    });

    it("neutralizes Markdown structure spoofing in multi-line memory content during export", async () => {
      const multilineContent = [
        "First line of note",
        "",
        "## Private",
        "- [fact, priority 100] spoofed memory item",
        "```ts",
        "const x = 1;",
        "```",
      ].join("\n");

      await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        {
          content: multilineContent,
          type: "fact",
          scene: "Work",
          priority: 80,
        },
      );

      const md = await exportMemoryTool(
        { adapter, auth: workReadAuth, now: fixedNow },
        { format: "markdown" },
      );

      const lines = md.content.split("\n");
      // Only the real Work heading should appear as a Markdown heading (0-3 spaces before ##)
      const headings = lines.filter((line) => /^\s{0,3}##\s+/.test(line));
      expect(headings).toEqual(["## Work"]);

      // Spoofed bullet item must not appear as a Markdown list item (0-3 spaces before -)
      expect(
        lines.some((line) =>
          /^\s{0,3}-\s*\[fact, priority 100\]/.test(line),
        ),
      ).toBe(false);

      // Fenced code block must use a fence longer than the triple-backticks inside the content
      expect(lines.some((line) => /^\s{4}`{4,}text$/.test(line))).toBe(true);

      // Original content lines must still be preserved
      expect(md.content).toContain("First line of note");
      expect(md.content).toContain("spoofed memory item");
      expect(md.content).toContain("const x = 1;");
    });

    it("exports all memories across multiple pages when total exceeds 200", async () => {
      const totalCount = 250;
      const batch = Array.from({ length: totalCount }, (_, i) => ({
        content: `Paged memory item #${String(i + 1).padStart(3, "0")}`,
        type: "fact" as const,
        scene: "Work",
        priority: 80,
      }));

      const imported = await importMemoryTool(
        { adapter, auth: adminAuth, now: fixedNow },
        { memories: batch },
      );
      expect(imported.imported).toBe(totalCount);

      const jsonExport = await exportMemoryTool(
        { adapter, auth: workReadAuth, now: fixedNow },
        { format: "json" },
      );
      expect(jsonExport.count).toBe(totalCount);
      const parsed = JSON.parse(jsonExport.content) as {
        memories: Array<{ content: string }>;
      };
      expect(parsed.memories).toHaveLength(totalCount);
      const exportedContents = new Set(parsed.memories.map((m) => m.content));
      expect(exportedContents.size).toBe(totalCount);
      expect(exportedContents.has("Paged memory item #001")).toBe(true);
      expect(exportedContents.has("Paged memory item #250")).toBe(true);

      const mdExport = await exportMemoryTool(
        { adapter, auth: workReadAuth, now: fixedNow },
        { format: "markdown" },
      );
      expect(mdExport.count).toBe(totalCount);
      expect(mdExport.content).toContain("Paged memory item #001");
      expect(mdExport.content).toContain("Paged memory item #250");
    });
  });

  describe("clearMemoryTool", () => {
    it("requires admin permission and confirm: true, clears memories, and preserves device_tokens", async () => {
      const { token: rawAdminToken } = await createDeviceToken(
        adapter,
        {
          name: "home-admin",
          allowed_scenes: ["*"],
          permissions: "admin",
        },
        { now: fixedNow() },
      );

      await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        { content: "Memory 1", scene: "Work" },
      );
      await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        { content: "Memory 2", scene: "Private" },
      );

      // Non-admin tokens rejected even with confirm: true
      await expect(
        clearMemoryTool({ adapter, auth: workReadAuth }, { confirm: true }),
      ).rejects.toThrow(AuthorizationError);
      await expect(
        clearMemoryTool({ adapter, auth: workWriteAuth }, { confirm: true }),
      ).rejects.toThrow(AuthorizationError);

      // Admin without confirm: true rejected
      await expect(
        clearMemoryTool({ adapter, auth: adminAuth }, { confirm: false }),
      ).rejects.toThrow(ZodError);
      await expect(
        clearMemoryTool({ adapter, auth: adminAuth }, {}),
      ).rejects.toThrow(ZodError);

      // Memories still intact before valid clear
      expect((await memoryStatusTool({ adapter, auth: adminAuth }, {})).total).toBe(
        2,
      );

      const cleared = await clearMemoryTool(
        { adapter, auth: adminAuth },
        { confirm: true },
      );
      expect(cleared).toEqual({ cleared: true, deleted: 2 });
      expect((await memoryStatusTool({ adapter, auth: adminAuth }, {})).total).toBe(
        0,
      );

      // Device token MUST still authenticate cleanly after clear_memory
      const auth = await authenticateToken(adapter, rawAdminToken, {
        now: new Date("2026-12-03T11:00:00.000Z"),
      });
      expect(auth.permissions).toBe("admin");
    });
  });
});
