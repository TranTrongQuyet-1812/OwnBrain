import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import {
  AuthorizationError,
  createLocalStdioAuthContext,
  DuplicateMemoryError,
  SecretDetectedError,
  type AuthContext,
} from "../src/core/index.js";
import {
  computeContentHash,
  forgetMemoryTool,
  listMemoriesTool,
  MemoryNotFoundError,
  recallTool,
  rememberTool,
  updateMemoryTool,
} from "../src/core/memory-tools.js";

describe("core memory tools (remember, recall, list, update, forget)", () => {
  let adapter: SQLiteAdapter;
  let adminAuth: AuthContext;
  let workReadAuth: AuthContext;
  let workWriteAuth: AuthContext;
  let multiWriteAuth: AuthContext;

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
    multiWriteAuth = {
      tokenId: "tok_multi_rw",
      name: "multi-writer",
      permissions: "read_write",
      allowedScenes: ["Work", "School"],
      isLocalStdio: false,
    };
  });

  afterEach(async () => {
    await adapter.close();
  });

  describe("rememberTool", () => {
    it("stores a new memory, deduplicates by accented lowercase NFC hash within same scene (even across types), and keeps 'bán' distinct from 'bàn'", async () => {
      const first = await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        {
          content: "  Quyết   định dùng Node 22  ".normalize("NFD"),
          type: "decision",
          scene: "OwnBrain",
          priority: 95,
          device: "home-pc",
          client: "claude-code",
        },
      );
      expect(first.duplicate).toBe(false);
      expect(first.id).toMatch(/^mem_/);
      expect(first.memory.scene).toBe("OwnBrain");
      expect(first.memory.type).toBe("decision");

      // Same scene, same accented text with different case/spacing/NFC and different type -> duplicate
      const dup = await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        {
          content: "quyết định dùng node 22".normalize("NFC"),
          type: "fact",
          scene: "OwnBrain",
        },
      );
      expect(dup.duplicate).toBe(true);
      expect(dup.id).toBe(first.id);

      // "bán" and "bàn" MUST NOT collide
      const hashBan1 = await computeContentHash("bán");
      const hashBan2 = await computeContentHash("bàn");
      expect(hashBan1).not.toBe(hashBan2);

      const m1 = await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        { content: "bán", scene: "Shop" },
      );
      const m2 = await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        { content: "bàn", scene: "Shop" },
      );
      expect(m1.duplicate).toBe(false);
      expect(m2.duplicate).toBe(false);
      expect(m1.id).not.toBe(m2.id);
    });

    it("defaults scene to General and lists allowed scenes when token lacks General access", async () => {
      let caught: unknown;
      try {
        await rememberTool(
          { adapter, auth: multiWriteAuth, now: fixedNow },
          { content: "Forgot to specify scene" },
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(AuthorizationError);
      if (caught instanceof AuthorizationError) {
        expect(caught.code).toBe("FORBIDDEN_SCENE");
        expect(caught.message).toContain("Work");
        expect(caught.message).toContain("School");
      }
    });

    it("enforces read_write permission and runs Secret Guard on content, scene, device, and client", async () => {
      await expect(
        rememberTool(
          { adapter, auth: workReadAuth, now: fixedNow },
          { content: "Cannot write with read token", scene: "Work" },
        ),
      ).rejects.toThrow(AuthorizationError);

      const fakeKey = ["sk", "fake0123456789abcdef0123456789"].join("-");
      const fakeGhp = ["ghp", "FakeToken0123456789abcdef0123456789A"].join("_");

      // Secret in an out-of-scope scene must hit Secret Guard FIRST and NEVER echo the secret in an auth error
      let secretSceneErr: unknown;
      try {
        await rememberTool(
          { adapter, auth: workWriteAuth, now: fixedNow },
          { content: "Normal content", scene: fakeGhp },
        );
      } catch (err) {
        secretSceneErr = err;
      }
      expect(secretSceneErr).toBeInstanceOf(SecretDetectedError);
      expect((secretSceneErr as Error).message).not.toContain(fakeGhp);

      await expect(
        rememberTool(
          { adapter, auth: adminAuth, now: fixedNow },
          { content: `Leaked key ${fakeKey}`, scene: "Work" },
        ),
      ).rejects.toThrow(SecretDetectedError);

      await expect(
        rememberTool(
          { adapter, auth: adminAuth, now: fixedNow },
          { content: "Normal content", scene: `scene-${fakeKey}` },
        ),
      ).rejects.toThrow(SecretDetectedError);

      await expect(
        rememberTool(
          { adapter, auth: adminAuth, now: fixedNow },
          {
            content: "Normal content",
            scene: "Work",
            device: `dev-${fakeKey}`,
          },
        ),
      ).rejects.toThrow(SecretDetectedError);

      await expect(
        rememberTool(
          { adapter, auth: adminAuth, now: fixedNow },
          {
            content: "Normal content",
            scene: "Work",
            client: `cli-${fakeKey}`,
          },
        ),
      ).rejects.toThrow(SecretDetectedError);
    });
  });

  describe("recallTool", () => {
    it("returns matching memories with id, respects strict scene and current_scene ranking, and isolates token scope", async () => {
      const mWork = await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        {
          content: "Đường dẫn cấu hình dự án Work",
          scene: "Work",
          priority: 70,
        },
      );
      const mGen = await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        {
          content: "Đường dẫn cấu hình chung General",
          scene: "General",
          priority: 90,
        },
      );
      const mOther = await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        {
          content: "Đường dẫn cấu hình dự án Private",
          scene: "Private",
          priority: 100,
        },
      );

      // Admin recall with current_scene=Work ranks Work -> General -> Private
      const ranked = await recallTool(
        { adapter, auth: adminAuth },
        { query: "duong dan cau hinh", current_scene: "Work", limit: 5 },
      );
      expect(ranked.items.map((i) => i.id)).toEqual([
        mWork.id,
        mGen.id,
        mOther.id,
      ]);

      // Strict scene filter returns only Work
      const strict = await recallTool(
        { adapter, auth: adminAuth },
        { query: "duong dan", scene: "Work", limit: 5 },
      );
      expect(strict.items.map((i) => i.id)).toEqual([mWork.id]);

      // Read-only Work token never sees General or Private
      const scoped = await recallTool(
        { adapter, auth: workReadAuth },
        { query: "duong dan", current_scene: "Private", limit: 5 },
      );
      expect(scoped.items.map((i) => i.id)).toEqual([mWork.id]);

      // Requesting forbidden strict scene throws AuthorizationError
      await expect(
        recallTool(
          { adapter, auth: workReadAuth },
          { query: "duong dan", scene: "Private" },
        ),
      ).rejects.toThrow(AuthorizationError);

      // Requesting a forbidden scene containing a secret must never echo it in the error message
      const fakeGhp = ["ghp", "FakeToken0123456789abcdef0123456789A"].join("_");
      let recallSecretErr: unknown;
      try {
        await recallTool(
          { adapter, auth: workReadAuth },
          { query: "duong dan", scene: fakeGhp },
        );
      } catch (err) {
        recallSecretErr = err;
      }
      expect(recallSecretErr).toBeInstanceOf(AuthorizationError);
      expect((recallSecretErr as Error).message).not.toContain(fakeGhp);
      expect((recallSecretErr as Error).message).toContain("Work");
    });
  });

  describe("listMemoriesTool", () => {
    it("paginates and filters memories within token scope and rejects forbidden scene filter", async () => {
      await rememberTool(
        { adapter, auth: adminAuth, now: () => new Date("2026-12-03T10:00:00.000Z") },
        { content: "Work item 1", scene: "Work", type: "fact", device: "lap" },
      );
      await rememberTool(
        { adapter, auth: adminAuth, now: () => new Date("2026-12-03T11:00:00.000Z") },
        { content: "Work item 2", scene: "Work", type: "decision", device: "lap" },
      );
      await rememberTool(
        { adapter, auth: adminAuth, now: () => new Date("2026-12-03T12:00:00.000Z") },
        { content: "Private item", scene: "Private", type: "fact", device: "pc" },
      );

      const page = await listMemoriesTool(
        { adapter, auth: workReadAuth },
        { limit: 1, offset: 0 },
      );
      expect(page.total).toBe(2);
      expect(page.items).toHaveLength(1);
      expect(page.items[0]?.scene).toBe("Work");

      const byType = await listMemoriesTool(
        { adapter, auth: workReadAuth },
        { type: "decision", device: "lap" },
      );
      expect(byType.total).toBe(1);
      expect(byType.items[0]?.content).toBe("Work item 2");

      await expect(
        listMemoriesTool(
          { adapter, auth: workReadAuth },
          { scene: "Private" },
        ),
      ).rejects.toThrow(AuthorizationError);

      // Requesting a forbidden scene containing a secret must never echo it in the error message
      const fakeGhp = ["ghp", "FakeToken0123456789abcdef0123456789A"].join("_");
      let listSecretErr: unknown;
      try {
        await listMemoriesTool(
          { adapter, auth: workReadAuth },
          { scene: fakeGhp },
        );
      } catch (err) {
        listSecretErr = err;
      }
      expect(listSecretErr).toBeInstanceOf(AuthorizationError);
      expect((listSecretErr as Error).message).not.toContain(fakeGhp);
      expect((listSecretErr as Error).message).toContain("Work");
    });
  });

  describe("updateMemoryTool", () => {
    it("updates content, recomputes normalized/hash, rejects duplicates and secrets, and checks both scenes on move", async () => {
      const m1 = await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        { content: "Đường dẫn cũ", scene: "Work", priority: 70 },
      );
      const m2 = await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        { content: "Nội dung khác", scene: "Work", priority: 80 },
      );
      const mPrivate = await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        { content: "Bí mật riêng tư", scene: "Private" },
      );

      // Update content and confirm FTS search reflects new content
      const updated = await updateMemoryTool(
        { adapter, auth: workWriteAuth, now: () => new Date("2026-12-03T11:00:00.000Z") },
        { id: m1.id, content: "Quyết định mới", priority: 95 },
      );
      expect(updated.memory.content).toBe("Quyết định mới");
      expect(updated.memory.priority).toBe(95);

      const hits = await recallTool(
        { adapter, auth: workReadAuth },
        { query: "quyet dinh moi" },
      );
      expect(hits.items[0]?.id).toBe(m1.id);

      // Updating into duplicate content in same scene must be rejected
      await expect(
        updateMemoryTool(
          { adapter, auth: workWriteAuth, now: fixedNow },
          { id: m2.id, content: "  quyết   định mới  " },
        ),
      ).rejects.toThrow(DuplicateMemoryError);

      // Secret Guard on updated content and updated scene
      const fakeKey = ["sk", "fake0123456789abcdef0123456789"].join("-");
      await expect(
        updateMemoryTool(
          { adapter, auth: workWriteAuth, now: fixedNow },
          { id: m1.id, content: `Use ${fakeKey}` },
        ),
      ).rejects.toThrow(SecretDetectedError);

      await expect(
        updateMemoryTool(
          { adapter, auth: adminAuth, now: fixedNow },
          { id: m1.id, scene: `scene-${fakeKey}` },
        ),
      ).rejects.toThrow(SecretDetectedError);

      // Moving to an out-of-scope scene containing a secret must hit Secret Guard first without echoing the secret
      const fakeGhp = ["ghp", "FakeToken0123456789abcdef0123456789A"].join("_");
      let moveSecretErr: unknown;
      try {
        await updateMemoryTool(
          { adapter, auth: workWriteAuth, now: fixedNow },
          { id: m1.id, scene: fakeGhp },
        );
      } catch (err) {
        moveSecretErr = err;
      }
      expect(moveSecretErr).toBeInstanceOf(SecretDetectedError);
      expect((moveSecretErr as Error).message).not.toContain(fakeGhp);

      // Moving to an unauthorized destination scene throws AuthorizationError
      await expect(
        updateMemoryTool(
          { adapter, auth: workWriteAuth, now: fixedNow },
          { id: m1.id, scene: "School" },
        ),
      ).rejects.toThrow(AuthorizationError);

      // Moving between two authorized scenes succeeds
      const moved = await updateMemoryTool(
        { adapter, auth: multiWriteAuth, now: fixedNow },
        { id: m1.id, scene: "School" },
      );
      expect(moved.memory.scene).toBe("School");

      // Out-of-scope ID must return the EXACT same error as a non-existent ID
      let missingErr: unknown;
      try {
        await updateMemoryTool(
          { adapter, auth: workWriteAuth, now: fixedNow },
          { id: "mem_does_not_exist", priority: 50 },
        );
      } catch (err) {
        missingErr = err;
      }

      let outOfScopeErr: unknown;
      try {
        await updateMemoryTool(
          { adapter, auth: workWriteAuth, now: fixedNow },
          { id: mPrivate.id, priority: 50 },
        );
      } catch (err) {
        outOfScopeErr = err;
      }

      expect(missingErr).toBeInstanceOf(MemoryNotFoundError);
      expect(outOfScopeErr).toBeInstanceOf(MemoryNotFoundError);
      expect((outOfScopeErr as MemoryNotFoundError).code).toBe(
        (missingErr as MemoryNotFoundError).code,
      );
      expect((outOfScopeErr as MemoryNotFoundError).message).toBe(
        (missingErr as MemoryNotFoundError).message,
      );

      // Read-only token cannot update
      await expect(
        updateMemoryTool(
          { adapter, auth: workReadAuth, now: fixedNow },
          { id: m2.id, priority: 60 },
        ),
      ).rejects.toThrow(AuthorizationError);
    });
  });

  describe("forgetMemoryTool", () => {
    it("only previews matches on accented case-insensitive keyword without deleting, and deletes strictly by in-scope id", async () => {
      const mSell = await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        { content: "Cửa hàng bán sách kỹ thuật", scene: "Work" },
      );
      const mTable = await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        { content: "Cái bàn làm việc mới", scene: "Work" },
      );
      const mPrivate = await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        { content: "Kế hoạch bán cổ phiếu cá nhân", scene: "Private" },
      );

      // Keyword mode: matches accented "bán" case-insensitively, excludes "bàn" and out-of-scope Private
      const preview = await forgetMemoryTool(
        { adapter, auth: workWriteAuth },
        { keyword: "BÁN" },
      );
      expect(preview.mode).toBe("preview");
      expect(preview.deleted).toBe(false);
      if (preview.mode === "preview") {
        expect(preview.matches.map((m) => m.id)).toEqual([mSell.id]);
        expect(preview.matches[0]?.excerpt).toContain("bán sách");
        expect(preview.has_more).toBe(false);
      }

      // Long memory with match near the end must center excerpt around the matched keyword
      const longPrefix = "Ghi chú nền tảng dài để kiểm thử cắt đoạn trích. ".repeat(8);
      const mLong = await rememberTool(
        { adapter, auth: adminAuth, now: fixedNow },
        {
          content: `${longPrefix}Cuối đoạn có nhắc tới từ khóa đặc biệt bán lẻ.`,
          scene: "Work",
        },
      );
      const longPreview = await forgetMemoryTool(
        { adapter, auth: workWriteAuth },
        { keyword: "bán lẻ" },
      );
      expect(longPreview.mode).toBe("preview");
      if (longPreview.mode === "preview") {
        expect(longPreview.matches.map((m) => m.id)).toEqual([mLong.id]);
        expect(longPreview.matches[0]?.excerpt).toContain("bán lẻ");
        expect(longPreview.has_more).toBe(false);
      }

      // When more matches exist than limit, has_more must be true (and false when exact fit)
      for (let i = 1; i <= 5; i++) {
        await rememberTool(
          { adapter, auth: adminAuth, now: fixedNow },
          { content: `Kế hoạch dự án alpha số ${i}`, scene: "Work" },
        );
      }
      const pagedMore = await forgetMemoryTool(
        { adapter, auth: workWriteAuth },
        { keyword: "alpha", limit: 3 },
      );
      expect(pagedMore.mode).toBe("preview");
      if (pagedMore.mode === "preview") {
        expect(pagedMore.matches).toHaveLength(3);
        expect(pagedMore.has_more).toBe(true);
      }

      const pagedExact = await forgetMemoryTool(
        { adapter, auth: workWriteAuth },
        { keyword: "alpha", limit: 5 },
      );
      expect(pagedExact.mode).toBe("preview");
      if (pagedExact.mode === "preview") {
        expect(pagedExact.matches).toHaveLength(5);
        expect(pagedExact.has_more).toBe(false);
      }

      // Nothing was deleted by keyword preview
      expect(await adapter.getMemoryById(mSell.id)).not.toBeNull();
      expect(await adapter.getMemoryById(mTable.id)).not.toBeNull();

      // Deleting out-of-scope ID must throw the EXACT same error as a non-existent ID
      let missingErr: unknown;
      try {
        await forgetMemoryTool(
          { adapter, auth: workWriteAuth },
          { id: "mem_nonexistent" },
        );
      } catch (err) {
        missingErr = err;
      }

      let outOfScopeErr: unknown;
      try {
        await forgetMemoryTool(
          { adapter, auth: workWriteAuth },
          { id: mPrivate.id },
        );
      } catch (err) {
        outOfScopeErr = err;
      }

      expect(missingErr).toBeInstanceOf(MemoryNotFoundError);
      expect(outOfScopeErr).toBeInstanceOf(MemoryNotFoundError);
      expect((outOfScopeErr as MemoryNotFoundError).code).toBe(
        (missingErr as MemoryNotFoundError).code,
      );
      expect((outOfScopeErr as MemoryNotFoundError).message).toBe(
        (missingErr as MemoryNotFoundError).message,
      );
      // Out-of-scope record must remain intact
      expect(await adapter.getMemoryById(mPrivate.id)).not.toBeNull();

      // Deleting an in-scope ID succeeds
      const deleted = await forgetMemoryTool(
        { adapter, auth: workWriteAuth },
        { id: mSell.id },
      );
      expect(deleted).toEqual({
        mode: "deleted",
        deleted: true,
        id: mSell.id,
      });
      expect(await adapter.getMemoryById(mSell.id)).toBeNull();

      // Read-only token cannot forget
      await expect(
        forgetMemoryTool(
          { adapter, auth: workReadAuth },
          { id: mTable.id },
        ),
      ).rejects.toThrow(AuthorizationError);
    });
  });
});
