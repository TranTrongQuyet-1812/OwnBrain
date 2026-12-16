import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createLocalStdioAuthContext,
  DuplicateMemoryError,
  forgetMemoryTool,
  importMemoryTool,
  InvalidSupersedeError,
  listMemoriesTool,
  normalizeForSearch,
  recallTool,
  rememberTool,
  updateMemoryTool,
  type CreateDeviceTokenRecord,
  type CreateMemoryRecord,
  type StorageAdapter,
} from "../src/core/index.js";

function makeMemory(
  overrides: Partial<CreateMemoryRecord> & { id: string; content: string },
): CreateMemoryRecord {
  const { id, content, ...rest } = overrides;
  const now = rest.created_at ?? "2026-12-03T10:00:00.000Z";
  return {
    id,
    content,
    type: rest.type ?? "fact",
    scene: rest.scene ?? "General",
    priority: rest.priority ?? 85,
    device: rest.device ?? null,
    client: rest.client ?? null,
    content_normalized: rest.content_normalized ?? normalizeForSearch(content),
    content_hash: rest.content_hash ?? `hash_${id}`,
    superseded_by: rest.superseded_by ?? null,
    created_at: now,
    updated_at: rest.updated_at ?? now,
  };
}

function makeToken(
  overrides: Partial<CreateDeviceTokenRecord> & { id: string },
): CreateDeviceTokenRecord {
  const { id, ...rest } = overrides;
  return {
    id,
    name: rest.name ?? `device-${id}`,
    token_hash: rest.token_hash ?? `${id.padEnd(64, "a").slice(0, 64)}`,
    allowed_scenes: rest.allowed_scenes ?? ["Work"],
    permissions: rest.permissions ?? "read_write",
    expires_at:
      rest.expires_at !== undefined
        ? rest.expires_at
        : "2026-12-10T00:00:00.000Z",
    revoked_at: rest.revoked_at ?? null,
    last_used_at: rest.last_used_at ?? null,
    created_at: rest.created_at ?? "2026-12-03T10:00:00.000Z",
  };
}

/**
 * Reusable contract test suite for any `StorageAdapter` implementation
 * (SQLite in P1-04, Cloudflare D1 in P3-01).
 */
export function runStorageAdapterContractTests(
  suiteName: string,
  createAdapter: () => Promise<StorageAdapter>,
): void {
  describe(suiteName, () => {
    let adapter: StorageAdapter;

    beforeEach(async () => {
      adapter = await createAdapter();
      await adapter.init();
    });

    afterEach(async () => {
      await adapter.close();
    });

    it("supports idempotent init and basic memory CRUD", async () => {
      await expect(adapter.init()).resolves.toBeUndefined();

      const record = makeMemory({
        id: "mem_1",
        content: "Use node:sqlite on Node 22.16+",
        type: "decision",
        scene: "OwnBrain",
        priority: 95,
        device: "home-pc",
        client: "claude-code",
      });

      const created = await adapter.createMemory(record);
      expect(created).toEqual(record);

      expect(await adapter.getMemoryById("mem_1")).toEqual(record);
      expect(await adapter.getMemoryById("missing")).toBeNull();
      expect(
        await adapter.findMemoryByHash("OwnBrain", record.content_hash),
      ).toEqual(record);
      expect(
        await adapter.findMemoryByHash("Other", record.content_hash),
      ).toBeNull();

      const updatedMeta = await adapter.updateMemory("mem_1", {
        priority: 99,
        updated_at: "2026-12-03T11:00:00.000Z",
      });
      expect(updatedMeta?.priority).toBe(99);
      expect(updatedMeta?.content).toBe(record.content);

      const updatedContent = await adapter.updateMemory("mem_1", {
        content: "Đường dẫn cơ sở dữ liệu mới",
        content_normalized: normalizeForSearch("Đường dẫn cơ sở dữ liệu mới"),
        content_hash: "hash_mem_1_v2",
        updated_at: "2026-12-03T12:00:00.000Z",
      });
      expect(updatedContent?.content_hash).toBe("hash_mem_1_v2");

      expect(
        await adapter.updateMemory("missing", {
          priority: 50,
          updated_at: "2026-12-03T12:00:00.000Z",
        }),
      ).toBeNull();

      expect(await adapter.deleteMemory("mem_1")).toBe(true);
      expect(await adapter.deleteMemory("mem_1")).toBe(false);
      expect(await adapter.getMemoryById("mem_1")).toBeNull();
    });

    it("enforces UNIQUE(scene, content_hash) with DuplicateMemoryError on create and update", async () => {
      await adapter.createMemory(
        makeMemory({
          id: "mem_a",
          content: "First note",
          scene: "Work",
          content_hash: "same_hash",
        }),
      );

      // Duplicate in same scene must throw DuplicateMemoryError
      await expect(
        adapter.createMemory(
          makeMemory({
            id: "mem_b",
            content: "First note",
            scene: "Work",
            content_hash: "same_hash",
          }),
        ),
      ).rejects.toBeInstanceOf(DuplicateMemoryError);

      // Same hash in a different scene is allowed
      await adapter.createMemory(
        makeMemory({
          id: "mem_c",
          content: "First note",
          scene: "Personal",
          content_hash: "same_hash",
        }),
      );

      // Updating scene into a conflicting (scene, content_hash) must throw DuplicateMemoryError
      await expect(
        adapter.updateMemory("mem_c", {
          scene: "Work",
          updated_at: "2026-12-03T11:00:00.000Z",
        }),
      ).rejects.toBeInstanceOf(DuplicateMemoryError);

      // Updating content_hash to conflict with another record in same scene must throw
      await adapter.createMemory(
        makeMemory({
          id: "mem_d",
          content: "Different note",
          scene: "Work",
          content_hash: "other_hash",
        }),
      );
      await expect(
        adapter.updateMemory("mem_d", {
          content: "First note",
          content_normalized: normalizeForSearch("First note"),
          content_hash: "same_hash",
          updated_at: "2026-12-03T11:05:00.000Z",
        }),
      ).rejects.toBeInstanceOf(DuplicateMemoryError);
    });

    it("supports createMemoriesBatch with duplicate skipping and FTS5 sync", async () => {
      await adapter.createMemory(
        makeMemory({
          id: "batch_existing",
          content: "Ký ức đã tồn tại sẵn trong dự án",
          scene: "BatchScene",
          content_hash: "batch_hash_dup",
        }),
      );

      const batchResult = await adapter.createMemoriesBatch([
        makeMemory({
          id: "batch_dup_db",
          content: "Ký ức đã tồn tại sẵn trong dự án",
          scene: "BatchScene",
          content_hash: "batch_hash_dup",
        }),
        makeMemory({
          id: "batch_new_1",
          content: "Quyết định dùng batch insert cho Cloudflare D1",
          scene: "BatchScene",
          content_hash: "batch_hash_1",
        }),
        makeMemory({
          id: "batch_dup_in_batch",
          content: "Quyết định dùng batch insert cho Cloudflare D1",
          scene: "BatchScene",
          content_hash: "batch_hash_1",
        }),
        makeMemory({
          id: "batch_new_2",
          content: "Cấu trúc migration tách riêng từng phiên bản",
          scene: "OtherBatch",
          content_hash: "batch_hash_2",
        }),
      ]);

      expect(batchResult).toEqual({ imported: 2, skipped: 2 });
      expect(await adapter.getMemoryById("batch_new_1")).not.toBeNull();
      expect(await adapter.getMemoryById("batch_new_2")).not.toBeNull();
      expect(await adapter.getMemoryById("batch_dup_db")).toBeNull();
      expect(await adapter.getMemoryById("batch_dup_in_batch")).toBeNull();

      // FTS5 triggers must index batch-inserted records cleanly.
      const ftsHits = await adapter.searchMemories({
        query: "batch insert Cloudflare",
        scene: "BatchScene",
        allowedScenes: ["*"],
        limit: 5,
      });
      expect(ftsHits.some((hit) => hit.memory.id === "batch_new_1")).toBe(true);
    });

    it("searches Vietnamese accented, unaccented, and đ/Đ via FTS5 and keeps index in sync", async () => {
      await adapter.createMemory(
        makeMemory({
          id: "mem_vn_1",
          content: "Đường dẫn lưu cấu hình máy chủ",
          scene: "OwnBrain",
        }),
      );
      await adapter.createMemory(
        makeMemory({
          id: "mem_vn_2",
          content: "Quyết định dùng node:sqlite cho bản local",
          scene: "OwnBrain",
        }),
      );

      const res1 = await adapter.searchMemories({
        query: normalizeForSearch("duong dan"),
        allowedScenes: ["*"],
        limit: 5,
      });
      expect(res1.map((r) => r.memory.id)).toEqual(["mem_vn_1"]);
      expect(res1[0]!.score).toBeGreaterThan(0);

      const res2 = await adapter.searchMemories({
        query: normalizeForSearch("quyet dinh"),
        allowedScenes: ["*"],
        limit: 5,
      });
      expect(res2.map((r) => r.memory.id)).toEqual(["mem_vn_2"]);

      // Update content and verify FTS index updates cleanly
      await adapter.updateMemory("mem_vn_1", {
        content: "Kế hoạch sao lưu định kỳ",
        content_normalized: normalizeForSearch("Kế hoạch sao lưu định kỳ"),
        content_hash: "hash_vn_1_v2",
        updated_at: "2026-12-03T11:00:00.000Z",
      });
      const oldTerm = await adapter.searchMemories({
        query: normalizeForSearch("duong dan"),
        allowedScenes: ["*"],
        limit: 5,
      });
      expect(oldTerm.map((r) => r.memory.id)).not.toContain("mem_vn_1");

      const newTerm = await adapter.searchMemories({
        query: normalizeForSearch("sao luu dinh ky"),
        allowedScenes: ["*"],
        limit: 5,
      });
      expect(newTerm[0]?.memory.id).toBe("mem_vn_1");

      // Delete and verify FTS index removes entry
      await adapter.deleteMemory("mem_vn_1");
      const afterDelete = await adapter.searchMemories({
        query: normalizeForSearch("sao luu"),
        allowedScenes: ["*"],
        limit: 5,
      });
      expect(afterDelete).toEqual([]);
    });

    it("matches natural-language multi-word queries using OR with BM25 ranking best hit first", async () => {
      await adapter.createMemory(
        makeMemory({
          id: "mem_db",
          content: "Dự án OwnBrain dùng SQLite làm cơ sở dữ liệu",
          scene: "OwnBrain",
        }),
      );
      await adapter.createMemory(
        makeMemory({
          id: "mem_vps",
          content: "Triển khai VPS bằng Docker Compose và Tailscale",
          scene: "OwnBrain",
        }),
      );
      await adapter.createMemory(
        makeMemory({
          id: "mem_noise",
          content: "Ghi chú dự án web khác dùng Redis",
          scene: "OwnBrain",
        }),
      );

      const q1 = await adapter.searchMemories({
        query: normalizeForSearch("dự án dùng database gì"),
        allowedScenes: ["*"],
        limit: 5,
      });
      expect(q1[0]?.memory.id).toBe("mem_db");

      const q2 = await adapter.searchMemories({
        query: normalizeForSearch("OwnBrain database SQLite"),
        allowedScenes: ["*"],
        limit: 5,
      });
      expect(q2[0]?.memory.id).toBe("mem_db");

      const q3 = await adapter.searchMemories({
        query: normalizeForSearch("deploy VPS thế nào"),
        allowedScenes: ["*"],
        limit: 5,
      });
      expect(q3[0]?.memory.id).toBe("mem_vps");

      const q4 = await adapter.searchMemories({
        query: normalizeForSearch("docker deployment"),
        allowedScenes: ["*"],
        limit: 5,
      });
      expect(q4[0]?.memory.id).toBe("mem_vps");
    });

    it("handles FTS5 special characters safely without throwing", async () => {
      await adapter.createMemory(
        makeMemory({
          id: "mem_special",
          content: "Discount 50% near (alpha) * beta",
          scene: "General",
        }),
      );

      const nastyQueries = [
        '" * ( ) OR NEAR %',
        '"""',
        "(( )) *** ^ : - + ~",
        "NOT OR AND NEAR/2",
        "50%",
      ];

      for (const raw of nastyQueries) {
        const results = await adapter.searchMemories({
          query: normalizeForSearch(raw),
          allowedScenes: ["*"],
          limit: 5,
        });
        expect(Array.isArray(results)).toBe(true);
      }

      // Fallback search should match literal "%" without matching unrelated records
      await adapter.createMemory(
        makeMemory({
          id: "mem_plain",
          content: "Discount 500 units",
          scene: "General",
        }),
      );
      const percentRes = await adapter.searchMemories({
        query: normalizeForSearch("%"),
        allowedScenes: ["*"],
        limit: 5,
      });
      expect(percentRes.map((r) => r.memory.id)).toEqual(["mem_special"]);
    });

    it("enforces allowedScenes in SQL before LIMIT and fails closed on empty scope", async () => {
      // Insert 5 high-priority records in Private that match the query
      for (let i = 1; i <= 5; i++) {
        await adapter.createMemory(
          makeMemory({
            id: `priv_${i}`,
            content: `Secret roadmap item ${i} about sqlite`,
            scene: "Private",
            priority: 100,
          }),
        );
      }
      // Insert 2 lower-priority records in Work that also match
      await adapter.createMemory(
        makeMemory({
          id: "work_1",
          content: "Work note 1 about sqlite",
          scene: "Work",
          priority: 70,
        }),
      );
      await adapter.createMemory(
        makeMemory({
          id: "work_2",
          content: "Work note 2 about sqlite",
          scene: "Work",
          priority: 60,
        }),
      );

      // If allowedScenes were applied after LIMIT 2, this would return 0 rows instead of 2
      const scoped = await adapter.searchMemories({
        query: normalizeForSearch("sqlite"),
        allowedScenes: ["Work"],
        limit: 2,
      });
      expect(scoped.map((r) => r.memory.id).sort()).toEqual([
        "work_1",
        "work_2",
      ]);

      // Strict scene outside allowedScenes must return empty
      const forbiddenScene = await adapter.searchMemories({
        query: normalizeForSearch("sqlite"),
        allowedScenes: ["Work"],
        scene: "Private",
        limit: 5,
      });
      expect(forbiddenScene).toEqual([]);

      // Empty allowedScenes must fail closed across search, list, and stats
      expect(
        await adapter.searchMemories({
          query: normalizeForSearch("sqlite"),
          allowedScenes: [],
          limit: 5,
        }),
      ).toEqual([]);
      expect(
        await adapter.listMemories({
          allowedScenes: [],
          limit: 10,
          offset: 0,
        }),
      ).toEqual({ items: [], total: 0 });
      expect(await adapter.getMemoryStats([])).toEqual({
        total: 0,
        byScene: {},
        byDevice: {},
      });
    });

    it("ranks currentScene > General > other scenes before LIMIT, with higher score and priority first", async () => {
      await adapter.createMemory(
        makeMemory({
          id: "other_high",
          content: "Architecture note about deployment",
          scene: "OtherProject",
          priority: 100,
        }),
      );
      await adapter.createMemory(
        makeMemory({
          id: "general_mid",
          content: "Architecture note about deployment",
          scene: "General",
          priority: 80,
        }),
      );
      await adapter.createMemory(
        makeMemory({
          id: "curr_low",
          content: "Architecture note about deployment",
          scene: "OwnBrain",
          priority: 50,
        }),
      );
      await adapter.createMemory(
        makeMemory({
          id: "curr_high",
          content: "Architecture note about deployment",
          scene: "OwnBrain",
          priority: 95,
        }),
      );

      const ranked = await adapter.searchMemories({
        query: normalizeForSearch("architecture deployment"),
        allowedScenes: ["*"],
        currentScene: "OwnBrain",
        limit: 4,
      });
      expect(ranked.map((r) => r.memory.id)).toEqual([
        "curr_high",
        "curr_low",
        "general_mid",
        "other_high",
      ]);
      // Within the same tier, higher priority yields higher score
      expect(ranked[0]!.score).toBeGreaterThan(ranked[1]!.score);

      // With LIMIT 2, only top tier records should appear
      const topTwo = await adapter.searchMemories({
        query: normalizeForSearch("architecture deployment"),
        allowedScenes: ["*"],
        currentScene: "OwnBrain",
        limit: 2,
      });
      expect(topTwo.map((r) => r.memory.id)).toEqual(["curr_high", "curr_low"]);
    });

    it("orders listMemories deterministically by created_at DESC, id ASC and escapes LIKE wildcards in normalizedContains", async () => {
      await adapter.createMemory(
        makeMemory({
          id: "mem_b",
          content: "Same time B with 50% discount",
          scene: "Work",
          type: "fact",
          device: "laptop",
          created_at: "2026-12-03T10:00:00.000Z",
        }),
      );
      await adapter.createMemory(
        makeMemory({
          id: "mem_a",
          content: "Same time A with 500 units",
          scene: "Work",
          type: "fact",
          device: "laptop",
          created_at: "2026-12-03T10:00:00.000Z",
        }),
      );
      await adapter.createMemory(
        makeMemory({
          id: "mem_c",
          content: "Newer entry with user_name field",
          scene: "Work",
          type: "decision",
          device: "pc",
          created_at: "2026-12-03T12:00:00.000Z",
        }),
      );
      await adapter.createMemory(
        makeMemory({
          id: "mem_d",
          content: "Older entry with userXname field",
          scene: "Work",
          type: "decision",
          device: "pc",
          created_at: "2026-12-03T08:00:00.000Z",
        }),
      );

      // Stable pagination across tie timestamps
      const page1 = await adapter.listMemories({
        allowedScenes: ["Work"],
        limit: 2,
        offset: 0,
      });
      const page2 = await adapter.listMemories({
        allowedScenes: ["Work"],
        limit: 2,
        offset: 2,
      });
      expect(page1.total).toBe(4);
      expect(page1.items.map((m) => m.id)).toEqual(["mem_c", "mem_a"]);
      expect(page2.items.map((m) => m.id)).toEqual(["mem_b", "mem_d"]);

      // Filter by type and device
      const filtered = await adapter.listMemories({
        allowedScenes: ["Work"],
        type: "decision",
        device: "pc",
        limit: 10,
        offset: 0,
      });
      expect(filtered.items.map((m) => m.id)).toEqual(["mem_c", "mem_d"]);

      // normalizedContains must escape % and _ literally
      const pctMatch = await adapter.listMemories({
        allowedScenes: ["Work"],
        normalizedContains: "50%",
        limit: 10,
        offset: 0,
      });
      expect(pctMatch.items.map((m) => m.id)).toEqual(["mem_b"]);
      expect(pctMatch.total).toBe(1);

      const underscoreMatch = await adapter.listMemories({
        allowedScenes: ["Work"],
        normalizedContains: "user_name",
        limit: 10,
        offset: 0,
      });
      expect(underscoreMatch.items.map((m) => m.id)).toEqual(["mem_c"]);
      expect(underscoreMatch.total).toBe(1);
    });

    it("computes scoped memory stats and clears memories without touching device tokens", async () => {
      await adapter.createMemory(
        makeMemory({
          id: "s1",
          content: "Work 1",
          scene: "Work",
          device: "laptop",
        }),
      );
      await adapter.createMemory(
        makeMemory({
          id: "s2",
          content: "Work 2",
          scene: "Work",
          device: null,
        }),
      );
      await adapter.createMemory(
        makeMemory({
          id: "s3",
          content: "Home 1",
          scene: "Home",
          device: "pc",
        }),
      );

      const token = makeToken({
        id: "tok_admin",
        name: "home-admin",
        allowed_scenes: ["*"],
        permissions: "admin",
        expires_at: null,
      });
      await adapter.createToken(token);

      expect(await adapter.getMemoryStats(["*"])).toEqual({
        total: 3,
        byScene: { Work: 2, Home: 1 },
        byDevice: { laptop: 1, pc: 1 },
      });

      expect(await adapter.getMemoryStats(["Work"])).toEqual({
        total: 2,
        byScene: { Work: 2 },
        byDevice: { laptop: 1 },
      });

      const deletedCount = await adapter.clearMemories();
      expect(deletedCount).toBe(3);
      expect(await adapter.getMemoryStats(["*"])).toEqual({
        total: 0,
        byScene: {},
        byDevice: {},
      });
      expect(
        await adapter.searchMemories({
          query: "work",
          allowedScenes: ["*"],
          limit: 5,
        }),
      ).toEqual([]);

      // Tokens must remain untouched after clearMemories
      expect(await adapter.getTokenByHash(token.token_hash)).toEqual(token);
    });

    it("manages device_tokens lifecycle (create, lookup by hash, list, touch, revoke)", async () => {
      const tok1 = makeToken({
        id: "tok_1",
        name: "lab-pc",
        allowed_scenes: ["School"],
        permissions: "read_write",
        created_at: "2026-12-03T10:00:00.000Z",
      });
      const tok2 = makeToken({
        id: "tok_2",
        name: "home-admin",
        allowed_scenes: ["*"],
        permissions: "admin",
        expires_at: null,
        created_at: "2026-12-03T11:00:00.000Z",
      });

      expect(await adapter.createToken(tok1)).toEqual(tok1);
      expect(await adapter.createToken(tok2)).toEqual(tok2);

      expect(await adapter.getTokenByHash(tok1.token_hash)).toEqual(tok1);
      expect(await adapter.getTokenByHash("missing_hash")).toBeNull();

      const listed = await adapter.listTokens();
      expect(listed.map((t) => t.id)).toEqual(["tok_2", "tok_1"]);

      await adapter.touchTokenLastUsed("tok_1", "2026-12-03T12:00:00.000Z");
      const touched = await adapter.getTokenByHash(tok1.token_hash);
      expect(touched?.last_used_at).toBe("2026-12-03T12:00:00.000Z");

      expect(
        await adapter.revokeToken("tok_1", "2026-12-03T13:00:00.000Z"),
      ).toBe(true);
      expect(
        await adapter.revokeToken("tok_1", "2026-12-03T14:00:00.000Z"),
      ).toBe(false);
      expect(
        await adapter.revokeToken("missing", "2026-12-03T14:00:00.000Z"),
      ).toBe(false);

      const revoked = await adapter.getTokenByHash(tok1.token_hash);
      expect(revoked?.revoked_at).toBe("2026-12-03T13:00:00.000Z");
    });

    it("supports tokens scoped to 100 allowedScenes without hitting D1's 100-bind-parameter limit", async () => {
      const hundredScenes = Array.from(
        { length: 100 },
        (_, idx) => `scene_${String(idx + 1).padStart(3, "0")}`,
      );

      await adapter.createMemory(
        makeMemory({
          id: "s100_match",
          content: "Đường dẫn cấu hình cho scene số 100",
          type: "decision",
          scene: "scene_100",
          priority: 90,
          device: "laptop",
        }),
      );
      await adapter.createMemory(
        makeMemory({
          id: "s100_hidden",
          content: "Đường dẫn cấu hình ngoài phạm vi 100 scene",
          type: "decision",
          scene: "scene_101_forbidden",
          priority: 100,
          device: "laptop",
        }),
      );

      // Combine 100 allowedScenes WITH type, device, currentScene, limit -> would be 106+ params if expanded as IN (?,?,...)
      const searchHits = await adapter.searchMemories({
        query: normalizeForSearch("duong dan cau hinh"),
        allowedScenes: hundredScenes,
        currentScene: "scene_001",
        type: "decision",
        device: "laptop",
        limit: 5,
      });
      expect(searchHits.map((h) => h.memory.id)).toEqual(["s100_match"]);

      const listRes = await adapter.listMemories({
        allowedScenes: hundredScenes,
        type: "decision",
        device: "laptop",
        normalizedContains: "duong dan",
        limit: 10,
        offset: 0,
      });
      expect(listRes.total).toBe(1);
      expect(listRes.items.map((m) => m.id)).toEqual(["s100_match"]);

      const stats = await adapter.getMemoryStats(hundredScenes);
      expect(stats).toEqual({
        total: 1,
        byScene: { scene_100: 1 },
        byDevice: { laptop: 1 },
      });
    });

    it("handles >50-byte substring queries in normalizedContains and fallback search without hitting D1's 50-byte LIKE limit", async () => {
      const longSegment =
        "long_configuration_marker_exceeding_fifty_bytes_threshold_1234567890";
      expect(Buffer.byteLength(longSegment, "utf8")).toBeGreaterThan(50);

      await adapter.createMemory(
        makeMemory({
          id: "long_needle_1",
          content: `Prefix ${longSegment} suffix`,
          scene: "OwnBrain",
        }),
      );

      const listHits = await adapter.listMemories({
        allowedScenes: ["OwnBrain"],
        normalizedContains: normalizeForSearch(longSegment),
        limit: 5,
        offset: 0,
      });
      expect(listHits.total).toBe(1);
      expect(listHits.items[0]?.id).toBe("long_needle_1");

      // Punctuation-only >50-byte query triggers non-FTS fallback path
      const longPunct = "%_".repeat(30); // 60 bytes
      await adapter.createMemory(
        makeMemory({
          id: "long_punct_1",
          content: `Marker ${longPunct} end`,
          scene: "OwnBrain",
        }),
      );
      const fallbackHits = await adapter.searchMemories({
        query: normalizeForSearch(longPunct),
        allowedScenes: ["OwnBrain"],
        limit: 5,
      });
      expect(fallbackHits.map((h) => h.memory.id)).toEqual(["long_punct_1"]);
    });

    it("manages web_sessions lifecycle and purges sessions when revoking the parent token", async () => {
      const tokenA = await adapter.createToken(makeToken({ id: "tok_sess_a" }));
      const tokenB = await adapter.createToken(makeToken({ id: "tok_sess_b" }));

      const s1 = await adapter.createWebSession({
        id: "ses_1",
        session_hash: "a".repeat(64),
        token_id: tokenA.id,
        expires_at: "2026-12-03T11:00:00.000Z",
        created_at: "2026-12-03T10:00:00.000Z",
      });
      const s2 = await adapter.createWebSession({
        id: "ses_2",
        session_hash: "b".repeat(64),
        token_id: tokenA.id,
        expires_at: "2026-12-03T12:00:00.000Z",
        created_at: "2026-12-03T10:00:00.000Z",
      });
      const s3 = await adapter.createWebSession({
        id: "ses_3",
        session_hash: "c".repeat(64),
        token_id: tokenB.id,
        expires_at: "2026-12-03T13:00:00.000Z",
        created_at: "2026-12-03T10:00:00.000Z",
      });

      expect(await adapter.getWebSessionByHash(s1.session_hash)).toEqual(s1);
      expect(await adapter.getWebSessionByHash("f".repeat(64))).toBeNull();

      // Sweep expired sessions (s1 expired at 11:00)
      expect(
        await adapter.deleteExpiredWebSessions("2026-12-03T11:30:00.000Z"),
      ).toBe(1);
      expect(await adapter.getWebSessionByHash(s1.session_hash)).toBeNull();
      expect(await adapter.getWebSessionByHash(s2.session_hash)).toEqual(s2);

      // Revoking tokenA must purge remaining web_sessions for tokenA without affecting tokenB
      expect(
        await adapter.revokeToken(tokenA.id, "2026-12-03T11:35:00.000Z"),
      ).toBe(true);
      expect(await adapter.getWebSessionByHash(s2.session_hash)).toBeNull();
      expect(await adapter.getWebSessionByHash(s3.session_hash)).toEqual(s3);

      // Server-side logout deletion by hash
      expect(await adapter.deleteWebSessionByHash(s3.session_hash)).toBe(true);
      expect(await adapter.deleteWebSessionByHash(s3.session_hash)).toBe(false);
      expect(await adapter.getWebSessionByHash(s3.session_hash)).toBeNull();
    });

    it("supports superseded_by filtering, unmarking, and automatic clearing when deleting the replacement", async () => {
      const oldRec = await adapter.createMemory(
        makeMemory({
          id: "sup_old",
          content: "Dùng MySQL cho dịch vụ báo cáo",
          scene: "SupScene",
          content_hash: "sup_hash_old",
        }),
      );
      const newRec = await adapter.createMemory(
        makeMemory({
          id: "sup_new",
          content: "Đổi sang SQLite thay MySQL cho dịch vụ báo cáo",
          scene: "SupScene",
          content_hash: "sup_hash_new",
        }),
      );

      expect(oldRec.superseded_by).toBeNull();
      const marked = await adapter.updateMemory(oldRec.id, {
        superseded_by: newRec.id,
        updated_at: "2026-12-04T11:00:00.000Z",
      });
      expect(marked?.superseded_by).toBe(newRec.id);

      // Hidden by default in both searchMemories and listMemories
      const defaultHits = await adapter.searchMemories({
        query: normalizeForSearch("MySQL báo cáo"),
        allowedScenes: ["SupScene"],
        limit: 10,
      });
      expect(defaultHits.map((h) => h.memory.id)).toEqual([newRec.id]);

      const defaultList = await adapter.listMemories({
        allowedScenes: ["SupScene"],
        limit: 10,
        offset: 0,
      });
      expect(defaultList.total).toBe(1);
      expect(defaultList.items.map((m) => m.id)).toEqual([newRec.id]);

      // Visible when includeSuperseded: true
      const allHits = await adapter.searchMemories({
        query: normalizeForSearch("MySQL báo cáo"),
        allowedScenes: ["SupScene"],
        includeSuperseded: true,
        limit: 10,
      });
      expect(allHits.map((h) => h.memory.id)).toContain(oldRec.id);
      expect(allHits.map((h) => h.memory.id)).toContain(newRec.id);

      const allList = await adapter.listMemories({
        allowedScenes: ["SupScene"],
        includeSuperseded: true,
        limit: 10,
        offset: 0,
      });
      expect(allList.total).toBe(2);

      // Deleting the replacement automatically clears superseded_by on oldRec
      expect(await adapter.deleteMemory(newRec.id)).toBe(true);
      const restored = await adapter.getMemoryById(oldRec.id);
      expect(restored?.superseded_by).toBeNull();
      const afterDeleteList = await adapter.listMemories({
        allowedScenes: ["SupScene"],
        limit: 10,
        offset: 0,
      });
      expect(afterDeleteList.total).toBe(1);
      expect(afterDeleteList.items.map((m) => m.id)).toEqual([oldRec.id]);
    });

    it("relinks superseded_by chain when deleting a middle memory (MySQL -> SQLite -> Postgres)", async () => {
      const ctx = {
        adapter,
        auth: createLocalStdioAuthContext(),
        now: () => new Date("2026-12-04T10:00:00.000Z"),
      };
      const mysql = await rememberTool(ctx, {
        content: "Database choice: MySQL 8",
        type: "decision",
        scene: "ChainScene",
      });
      const sqlite = await rememberTool(ctx, {
        content: "Database choice: SQLite WAL",
        type: "decision",
        scene: "ChainScene",
        supersedes: mysql.id,
      });
      const postgres = await rememberTool(ctx, {
        content: "Database choice: Postgres 17",
        type: "decision",
        scene: "ChainScene",
        supersedes: sqlite.id,
      });

      // Delete the middle node (SQLite): MySQL must relink to Postgres, NOT revive alongside Postgres!
      await forgetMemoryTool(ctx, { id: sqlite.id });

      const mysqlAfter = await adapter.getMemoryById(mysql.id);
      expect(mysqlAfter?.superseded_by).toBe(postgres.id);

      const activeList = await listMemoriesTool(ctx, { scene: "ChainScene" });
      expect(activeList.total).toBe(1);
      expect(activeList.items.map((i) => i.id)).toEqual([postgres.id]);

      const activeRecall = await recallTool(ctx, {
        query: "Database choice",
        scene: "ChainScene",
      });
      expect(activeRecall.items.map((i) => i.id)).toEqual([postgres.id]);

      // Deleting the final node (Postgres) now restores MySQL to active
      await forgetMemoryTool(ctx, { id: postgres.id });
      const mysqlRestored = await adapter.getMemoryById(mysql.id);
      expect(mysqlRestored?.superseded_by).toBeNull();
    });

    it("rejects circular or inactive-target superseding so active memories never vanish", async () => {
      const ctx = {
        adapter,
        auth: createLocalStdioAuthContext(),
        now: () => new Date("2026-12-04T10:00:00.000Z"),
      };
      const a = await rememberTool(ctx, {
        content: "Option A for job queue",
        type: "decision",
        scene: "CycleScene",
      });
      const b = await rememberTool(ctx, {
        content: "Option B for job queue",
        type: "decision",
        scene: "CycleScene",
        supersedes: a.id,
      });
      const c = await rememberTool(ctx, {
        content: "Option C for job queue",
        type: "decision",
        scene: "CycleScene",
        supersedes: b.id,
      });

      // Direct 2-node cycle (B -> A when A is already superseded) MUST be rejected
      await expect(
        updateMemoryTool(ctx, { id: b.id, superseded_by: a.id }),
      ).rejects.toMatchObject({ code: "INVALID_SUPERSEDE" });

      // 3-node cycle (C -> A when A is already superseded) MUST be rejected
      await expect(
        updateMemoryTool(ctx, { id: c.id, superseded_by: a.id }),
      ).rejects.toMatchObject({ code: "INVALID_SUPERSEDE" });

      // Pointing C to inactive B MUST also be rejected
      await expect(
        updateMemoryTool(ctx, { id: c.id, superseded_by: b.id }),
      ).rejects.toMatchObject({ code: "INVALID_SUPERSEDE" });

      // C remains active and visible
      const activeList = await listMemoriesTool(ctx, { scene: "CycleScene" });
      expect(activeList.total).toBe(1);
      expect(activeList.items.map((i) => i.id)).toEqual([c.id]);
    });

    it("resolves import superseded_by safely when replacement is missing, blocked by Secret Guard, or skipped as duplicate", async () => {
      const ctx = {
        adapter,
        auth: createLocalStdioAuthContext(),
        now: () => new Date("2026-12-04T10:00:00.000Z"),
      };

      // Pre-existing active record in DB that will cause a duplicate skip during import
      const existingReplacement = await rememberTool(ctx, {
        content: "Production DB is SQLite with WAL",
        type: "decision",
        scene: "ImportSup",
      });

      const importRes = await importMemoryTool(ctx, {
        version: 1,
        memories: [
          // 1. Q10.4: Replacement missing from file & DB (e.g. filtered by scene export) -> flagged missing_superseded_target and skipped (NEVER imported as active!)
          {
            id: "src_missing_old",
            content: "Old staging config pointing to filtered scene",
            type: "decision",
            scene: "ImportSup",
            superseded_by: "src_not_in_file_or_db",
          },
          // 2. Q10.4: Replacement blocked by Secret Guard in the same batch -> flagged missing_superseded_target and skipped (NEVER imported as active!)
          {
            id: "src_secret_old",
            content: "Old webhook setup before secret rotation",
            type: "decision",
            scene: "ImportSup",
            superseded_by: "src_secret_new",
          },
          {
            id: "src_secret_new",
            content: "New webhook with token ghp_abcdefghijklmnopqrstuvwxyz1234567890",
            type: "decision",
            scene: "ImportSup",
          },
          // 3. Replacement already exists in DB (duplicate skipped) -> old must point to existingReplacement.id!
          {
            id: "src_dup_old",
            content: "Production DB was MySQL 5.7",
            type: "decision",
            scene: "ImportSup",
            superseded_by: "src_dup_new",
          },
          {
            id: "src_dup_new",
            content: "Production DB is SQLite with WAL",
            type: "decision",
            scene: "ImportSup",
          },
        ],
      });

      expect(importRes.imported).toBe(1);
      expect(importRes.skipped).toBe(1);
      expect(importRes.blocked).toBe(1);
      expect(importRes.conflicted).toBe(2);
      expect(importRes.conflict_groups).toHaveLength(2);
      expect(
        importRes.conflict_groups.every(
          (g) =>
            g.conflicting_items[0]?.reason === "missing_superseded_target",
        ),
      ).toBe(true);
      expect(
        new Set(
          importRes.conflict_groups.map(
            (g) => g.conflicting_items[0]?.missing_target_id,
          ),
        ),
      ).toEqual(new Set(["src_not_in_file_or_db", "src_secret_new"]));

      // Active memories in ImportSup must be ONLY existingReplacement (1 total; 0 resurrected old memories)
      const activeList = await listMemoriesTool(ctx, { scene: "ImportSup" });
      expect(activeList.total).toBe(1);
      expect(
        activeList.items.some((m) => m.content.includes("filtered scene")),
      ).toBe(false);
      expect(
        activeList.items.some((m) => m.content.includes("Old webhook setup")),
      ).toBe(false);
      expect(
        activeList.items.some((m) => m.content.includes("MySQL 5.7")),
      ).toBe(false);

      // Verify src_dup_old actually points to the real existingReplacement.id in DB
      const allList = await listMemoriesTool(ctx, {
        scene: "ImportSup",
        include_superseded: true,
      });
      const dupOld = allList.items.find((m) => m.content.includes("MySQL 5.7"));
      expect(dupOld?.superseded_by).toBe(existingReplacement.id);
    });

    it("suggests all 6 replacement pairs within same scene/General, ignores generic filler overlap and other scenes, and truncates long suggestions to <= 300 chars", async () => {
      const ctx = {
        adapter,
        auth: createLocalStdioAuthContext(),
        now: () => new Date("2026-12-04T10:00:00.000Z"),
      };

      // 1. All 6 required replacement pairs MUST surface the earlier memory in similar_memories
      const requiredPairs: ReadonlyArray<readonly [string, string, string]> = [
        ["Pair1", "database is MySQL", "database is SQLite"],
        ["Pair2", "Chốt database: MySQL", "Đổi database sang SQLite"],
        [
          "Pair3",
          "Deploy lên Dokploy",
          "Bỏ Dokploy, chuyển sang Cloudflare Workers",
        ],
        ["Pair4", "Server chạy cổng 3000", "Server đổi sang cổng 3777"],
        ["Pair5", "Dùng npm để cài gói", "Chuyển sang pnpm để cài gói"],
        ["Pair6", "Tôi thích giao diện sáng", "Tôi thích giao diện tối"],
      ];

      for (const [scene, oldText, newText] of requiredPairs) {
        const oldSaved = await rememberTool(ctx, {
          content: oldText,
          type: "decision",
          scene,
        });
        const newSaved = await rememberTool(ctx, {
          content: newText,
          type: "decision",
          scene,
        });
        expect(
          newSaved.similar_memories?.some((m) => m.id === oldSaved.id),
          `Expected "${oldText}" -> "${newText}" to suggest old memory`,
        ).toBe(true);
      }

      // 2. Unrelated notes sharing ONLY generic words ("dùng", "dự án", "sửa lỗi") MUST NOT suggest
      await rememberTool(ctx, {
        content: "Tôi dùng bàn phím cơ Keychron gõ code hàng ngày",
        type: "persona",
        scene: "NoiseCheck",
      });
      const onlyDung = await rememberTool(ctx, {
        content: "Server production dùng Nginx làm reverse proxy",
        type: "project",
        scene: "NoiseCheck",
      });
      expect(onlyDung.similar_memories).toBeUndefined();

      await rememberTool(ctx, {
        content: "Dự án thêm chức năng xuất hóa đơn PDF",
        type: "project",
        scene: "GenericPhraseCheck",
      });
      const onlyDuAn = await rememberTool(ctx, {
        content: "Dự án tích hợp màn hình đăng nhập",
        type: "project",
        scene: "GenericPhraseCheck",
      });
      expect(onlyDuAn.similar_memories).toBeUndefined();

      await rememberTool(ctx, {
        content: "Sửa lỗi hiển thị biểu đồ cột",
        type: "fact",
        scene: "BugPhraseCheck",
      });
      const onlySuaLoi = await rememberTool(ctx, {
        content: "Sửa lỗi kết nối Bluetooth tai nghe",
        type: "fact",
        scene: "BugPhraseCheck",
      });
      expect(onlySuaLoi.similar_memories).toBeUndefined();

      // 3. Same-scene and General ONLY: unrelated other scene MUST NOT be suggested, while General IS suggested
      await rememberTool(ctx, {
        content: "Redis cluster uses sentinel mode in OtherApp",
        type: "decision",
        scene: "OtherApp",
      });
      const diffScene = await rememberTool(ctx, {
        content: "Redis cluster uses single node in MyApp",
        type: "decision",
        scene: "MyApp",
      });
      expect(diffScene.similar_memories).toBeUndefined();

      const generalMem = await rememberTool(ctx, {
        content: "Prefer concise Vietnamese answers in General",
        type: "persona",
        scene: "General",
      });
      const fromGeneral = await rememberTool(ctx, {
        content: "Prefer English answers for MyApp documentation",
        type: "persona",
        scene: "MyApp",
      });
      expect(
        fromGeneral.similar_memories?.some((m) => m.id === generalMem.id),
      ).toBe(true);

      // 4. Very long (>9,000 chars) related memory -> MUST suggest AND truncate content cleanly (<= 300 chars)
      const longBody =
        "PostgreSQL connection pool tuning PgBouncer transaction mode notes: " +
        "detail ".repeat(1300);
      expect(longBody.length).toBeGreaterThan(9000);
      await rememberTool(ctx, {
        content: longBody,
        type: "decision",
        scene: "DbOps",
      });

      const relatedRes = await rememberTool(ctx, {
        content:
          "Switched PostgreSQL connection pool tuning PgBouncer from transaction mode to session mode",
        type: "decision",
        scene: "DbOps",
      });
      expect(relatedRes.similar_memories).toBeDefined();
      expect(relatedRes.similar_memories!.length).toBe(1);
      expect(relatedRes.similar_memories![0]!.content.length).toBeLessThanOrEqual(
        300,
      );
      expect(relatedRes.similar_memories![0]!.content.endsWith("...")).toBe(true);
    });

    it("OB-01: prevents concurrent supersede cycles atomically while preserving sequential chains and unmarking", async () => {
      const auth = createLocalStdioAuthContext();

      // Barrier proxy forces both concurrent updateMemoryTool calls to finish their pre-write
      // reads (getMemoryById/findMemoryByHash) BEFORE either reaches adapter.updateMemory().
      const makeBarrierAdapter = (arrivalsNeeded: number): StorageAdapter => {
        let arrived = 0;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        return new Proxy(adapter, {
          get(target, prop, receiver) {
            if (prop === "updateMemory") {
              return async (...args: Parameters<StorageAdapter["updateMemory"]>) => {
                arrived++;
                if (arrived >= arrivalsNeeded) {
                  release();
                } else {
                  await gate;
                }
                return target.updateMemory(...args);
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      };

      // 1. Deterministic 2-way concurrent cycle attempt (A -> B vs B -> A)
      const memA = await rememberTool(
        { adapter, auth },
        { content: "OB-01 decision alpha", type: "decision", scene: "Concurrency" },
      );
      const memB = await rememberTool(
        { adapter, auth },
        { content: "OB-01 decision beta", type: "decision", scene: "Concurrency" },
      );

      const barrier2 = makeBarrierAdapter(2);
      const [resAB, resBA] = await Promise.allSettled([
        updateMemoryTool(
          { adapter: barrier2, auth },
          { id: memA.id, superseded_by: memB.id },
        ),
        updateMemoryTool(
          { adapter: barrier2, auth },
          { id: memB.id, superseded_by: memA.id },
        ),
      ]);

      const fulfilled2 = [resAB, resBA].filter((r) => r.status === "fulfilled");
      const rejected2 = [resAB, resBA].filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      expect(fulfilled2).toHaveLength(1);
      expect(rejected2).toHaveLength(1);
      expect(rejected2[0]!.reason).toBeInstanceOf(InvalidSupersedeError);
      expect((rejected2[0]!.reason as InvalidSupersedeError).code).toBe(
        "INVALID_SUPERSEDE",
      );

      const active2 = await listMemoriesTool(
        { adapter, auth },
        { scene: "Concurrency" },
      );
      expect(active2.items).toHaveLength(1);
      const all2 = await listMemoriesTool(
        { adapter, auth },
        { scene: "Concurrency", include_superseded: true },
      );
      expect(all2.items).toHaveLength(2);
      const winnerId = active2.items[0]!.id;
      const loser = all2.items.find((m) => m.id !== winnerId)!;
      expect(loser.superseded_by).toBe(winnerId);

      // Unmarking restores both active records
      await updateMemoryTool(
        { adapter, auth },
        { id: loser.id, superseded_by: null },
      );
      const restored = await listMemoriesTool(
        { adapter, auth },
        { scene: "Concurrency" },
      );
      expect(restored.items).toHaveLength(2);

      // 2. Direct unbarriered Promise.allSettled rounds (matches real concurrent API traffic)
      for (let round = 0; round < 5; round++) {
        const scene = `RaceRound${round}`;
        const rA = await rememberTool(
          { adapter, auth },
          { content: `Race A round ${round}`, type: "decision", scene },
        );
        const rB = await rememberTool(
          { adapter, auth },
          { content: `Race B round ${round}`, type: "decision", scene },
        );
        const results = await Promise.allSettled([
          updateMemoryTool({ adapter, auth }, { id: rA.id, superseded_by: rB.id }),
          updateMemoryTool({ adapter, auth }, { id: rB.id, superseded_by: rA.id }),
        ]);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
        const activeRound = await listMemoriesTool({ adapter, auth }, { scene });
        expect(activeRound.items).toHaveLength(1);
      }

      // 3. Deterministic 3-way concurrent cycle (X -> Y, Y -> Z, Z -> X) & valid sequential chain
      const memX = await rememberTool(
        { adapter, auth },
        { content: "OB-01 tri X", type: "decision", scene: "TriRace" },
      );
      const memY = await rememberTool(
        { adapter, auth },
        { content: "OB-01 tri Y", type: "decision", scene: "TriRace" },
      );
      const memZ = await rememberTool(
        { adapter, auth },
        { content: "OB-01 tri Z", type: "decision", scene: "TriRace" },
      );
      const barrier3 = makeBarrierAdapter(3);
      const triResults = await Promise.allSettled([
        updateMemoryTool({ adapter: barrier3, auth }, { id: memX.id, superseded_by: memY.id }),
        updateMemoryTool({ adapter: barrier3, auth }, { id: memY.id, superseded_by: memZ.id }),
        updateMemoryTool({ adapter: barrier3, auth }, { id: memZ.id, superseded_by: memX.id }),
      ]);
      expect(triResults.filter((r) => r.status === "rejected").length).toBeGreaterThanOrEqual(1);
      const triActive = await listMemoriesTool({ adapter, auth }, { scene: "TriRace" });
      expect(triActive.items.length).toBeGreaterThanOrEqual(1);

      // 4. Valid sequential multi-step chain A -> B -> C still succeeds
      const sA = await rememberTool(
        { adapter, auth },
        { content: "Seq A", type: "decision", scene: "SeqChain" },
      );
      const sB = await rememberTool(
        { adapter, auth },
        { content: "Seq B", type: "decision", scene: "SeqChain" },
      );
      const sC = await rememberTool(
        { adapter, auth },
        { content: "Seq C", type: "decision", scene: "SeqChain" },
      );
      await updateMemoryTool({ adapter, auth }, { id: sA.id, superseded_by: sB.id });
      await updateMemoryTool({ adapter, auth }, { id: sB.id, superseded_by: sC.id });
      const seqActive = await listMemoriesTool({ adapter, auth }, { scene: "SeqChain" });
      expect(seqActive.items.map((m) => m.id)).toEqual([sC.id]);
    });

    it("OB-04: ranks full multi-token matches first at every limit (5, 6, 7, 10) and on large datasets without candidate cutoff drops", async () => {
      const auth = createLocalStdioAuthContext();

      // 1. Exact OB-04 repro: 60 high-priority 2/3 matches + 1 lower-priority 3/3 match
      const batch60: CreateMemoryRecord[] = [];
      const pairs = ["cache redis", "cache ttl", "redis ttl"] as const;
      for (let i = 0; i < 60; i++) {
        const pair = pairs[i % 3]!;
        const content = `${pair} entry ${i}`;
        batch60.push(
          makeMemory({
            id: `mem_ob04_p_${String(i).padStart(3, "0")}`,
            content,
            scene: "PerfCache",
            priority: 90,
            content_hash: `ob04_p_${i}`,
            created_at: `2026-12-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
          }),
        );
      }
      const fullMatch60 = makeMemory({
        id: "mem_ob04_full_60",
        content: "cache redis ttl full match",
        scene: "PerfCache",
        priority: 85,
        content_hash: "ob04_full_60",
        created_at: "2026-12-01T00:00:00.000Z",
      });
      await adapter.createMemoriesBatch([...batch60, fullMatch60]);

      const top10 = await recallTool(
        { adapter, auth },
        { query: "cache redis ttl", scene: "PerfCache", limit: 10 },
      );
      expect(top10.items[0]?.id).toBe(fullMatch60.id);

      for (const limit of [5, 6, 7]) {
        const res = await recallTool(
          { adapter, auth },
          { query: "cache redis ttl", scene: "PerfCache", limit },
        );
        expect(res.items[0]?.id).toBe(fullMatch60.id);
        expect(res.items.map((m) => m.id)).toEqual(
          top10.items.slice(0, limit).map((m) => m.id),
        );
      }

      // 2. Larger dataset (300 high-priority 2/3 matches + 1 low-priority 3/3 match)
      // rules out any fixed candidate-cutoff constant workaround.
      const batch300: CreateMemoryRecord[] = [];
      const largePairs = ["alpha beta", "alpha gamma", "beta gamma"] as const;
      for (let i = 0; i < 300; i++) {
        const pair = largePairs[i % 3]!;
        const content = `${pair} item ${i}`;
        batch300.push(
          makeMemory({
            id: `mem_ob04_l_${String(i).padStart(3, "0")}`,
            content,
            scene: "LargeCache",
            priority: 95,
            content_hash: `ob04_l_${i}`,
            created_at: `2026-12-02T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
          }),
        );
      }
      const fullMatch300 = makeMemory({
        id: "mem_ob04_full_300",
        content: "alpha beta gamma exact three token hit",
        scene: "LargeCache",
        priority: 50,
        content_hash: "ob04_full_300",
        created_at: "2026-12-02T00:00:00.000Z",
      });
      await adapter.createMemoriesBatch([...batch300, fullMatch300]);

      const largeTop5 = await recallTool(
        { adapter, auth },
        { query: "alpha beta gamma", scene: "LargeCache", limit: 5 },
      );
      const largeTop10 = await recallTool(
        { adapter, auth },
        { query: "alpha beta gamma", scene: "LargeCache", limit: 10 },
      );
      expect(largeTop5.items[0]?.id).toBe(fullMatch300.id);
      expect(largeTop10.items[0]?.id).toBe(fullMatch300.id);
      expect(largeTop5.items.map((m) => m.id)).toEqual(
        largeTop10.items.slice(0, 5).map((m) => m.id),
      );

      // 3. Review 9c047a7 OB-04: queries with 64, 65, and 130 distinct tokens must rank
      //    identically across limit=1, limit=2, and limit=5 (no 64-token SQL truncation).
      const words65 = Array.from({ length: 65 }, (_, i) => `w${i}`);
      const doc64 = makeMemory({
        id: "mem_ob04_64of65",
        content: words65.slice(0, 64).join(" "),
        scene: "ManyTokens",
        priority: 95,
        content_hash: "ob04_64of65",
        created_at: "2026-12-03T00:00:01.000Z",
      });
      const doc65 = makeMemory({
        id: "mem_ob04_65of65",
        content: words65.join(" "),
        scene: "ManyTokens",
        priority: 60,
        content_hash: "ob04_65of65",
        created_at: "2026-12-03T00:00:00.000Z",
      });
      await adapter.createMemoriesBatch([doc64, doc65]);

      // 64-token query: both match 64/64 -> higher priority doc64 wins at both limit=1 and limit=5
      const q64 = words65.slice(0, 64).join(" ");
      const r64Lim1 = await recallTool(
        { adapter, auth },
        { query: q64, scene: "ManyTokens", limit: 1 },
      );
      const r64Lim5 = await recallTool(
        { adapter, auth },
        { query: q64, scene: "ManyTokens", limit: 5 },
      );
      expect(r64Lim1.items[0]?.id).toBe(doc64.id);
      expect(r64Lim5.items[0]?.id).toBe(doc64.id);

      // 65-token query: doc65 (65/65) MUST beat doc64 (64/65) at limit=1, limit=2, and limit=5
      const q65 = words65.join(" ");
      const r65Lim1 = await recallTool(
        { adapter, auth },
        { query: q65, scene: "ManyTokens", limit: 1 },
      );
      const r65Lim2 = await recallTool(
        { adapter, auth },
        { query: q65, scene: "ManyTokens", limit: 2 },
      );
      const r65Lim5 = await recallTool(
        { adapter, auth },
        { query: q65, scene: "ManyTokens", limit: 5 },
      );
      expect(r65Lim1.items[0]?.id).toBe(doc65.id);
      expect(r65Lim2.items.map((m) => m.id)).toEqual([doc65.id, doc64.id]);
      expect(r65Lim5.items.map((m) => m.id)).toEqual([doc65.id, doc64.id]);

      // 130-token query (spans 3 chunks of 64; 2-char alphanumeric tokens -> 389 chars <= 500 recall cap)
      const words130 = Array.from({ length: 130 }, (_, i) =>
        (i + 36).toString(36),
      );
      const doc129 = makeMemory({
        id: "mem_ob04_129of130",
        content: words130.slice(0, 129).join(" "),
        scene: "ManyTokens130",
        priority: 95,
        content_hash: "ob04_129of130",
      });
      const doc130 = makeMemory({
        id: "mem_ob04_130of130",
        content: words130.join(" "),
        scene: "ManyTokens130",
        priority: 50,
        content_hash: "ob04_130of130",
      });
      await adapter.createMemoriesBatch([doc129, doc130]);

      const q130 = words130.join(" ");
      expect(q130.length).toBeLessThanOrEqual(500);
      const r130Lim1 = await recallTool(
        { adapter, auth },
        { query: q130, scene: "ManyTokens130", limit: 1 },
      );
      const r130Lim5 = await recallTool(
        { adapter, auth },
        { query: q130, scene: "ManyTokens130", limit: 5 },
      );
      expect(r130Lim1.items[0]?.id).toBe(doc130.id);
      expect(r130Lim5.items.map((m) => m.id)).toEqual([doc130.id, doc129.id]);
    });

    it("OB-05: relinks supersede chains across cleared scenes (single node, multi-node, terminal, cross-scene) while preserving tokens", async () => {
      const auth = createLocalStdioAuthContext();

      // Seed a device token to verify clearMemories never touches tokens
      const token = makeToken({ id: "tok_ob05_keep" });
      await adapter.createToken(token);

      // Case 1: Single intermediate node in cleared scene: A(Demo) -> B(Plan) -> C(Demo)
      const a1 = await rememberTool(
        { adapter, auth },
        { content: "OB-05 Case 1: Use MySQL", type: "decision", scene: "Demo" },
      );
      const b1 = await rememberTool(
        { adapter, auth },
        { content: "OB-05 Case 1: Switch to SQLite", type: "decision", scene: "Plan" },
      );
      const c1 = await rememberTool(
        { adapter, auth },
        { content: "OB-05 Case 1: Final PostgreSQL", type: "decision", scene: "Demo" },
      );
      await updateMemoryTool({ adapter, auth }, { id: a1.id, superseded_by: b1.id });
      await updateMemoryTool({ adapter, auth }, { id: b1.id, superseded_by: c1.id });

      // Case 2: Multiple consecutive nodes in cleared scene: A2(Demo2) -> P1(Plan) -> P2(Plan) -> P3(Plan) -> C2(Demo2)
      const a2 = await rememberTool(
        { adapter, auth },
        { content: "OB-05 Case 2: v1", type: "decision", scene: "Demo2" },
      );
      const p1 = await rememberTool(
        { adapter, auth },
        { content: "OB-05 Case 2: v2", type: "decision", scene: "Plan" },
      );
      const p2 = await rememberTool(
        { adapter, auth },
        { content: "OB-05 Case 2: v3", type: "decision", scene: "Plan" },
      );
      const p3 = await rememberTool(
        { adapter, auth },
        { content: "OB-05 Case 2: v4", type: "decision", scene: "Plan" },
      );
      const c2 = await rememberTool(
        { adapter, auth },
        { content: "OB-05 Case 2: v5 final", type: "decision", scene: "Demo2" },
      );
      await updateMemoryTool({ adapter, auth }, { id: a2.id, superseded_by: p1.id });
      await updateMemoryTool({ adapter, auth }, { id: p1.id, superseded_by: p2.id });
      await updateMemoryTool({ adapter, auth }, { id: p2.id, superseded_by: p3.id });
      await updateMemoryTool({ adapter, auth }, { id: p3.id, superseded_by: c2.id });

      // Case 3: Terminal chain ending inside cleared scene: D3(Demo3) -> E1(Plan) -> E2(Plan)
      const d3 = await rememberTool(
        { adapter, auth },
        { content: "OB-05 Case 3: surviving fallback", type: "decision", scene: "Demo3" },
      );
      const e1 = await rememberTool(
        { adapter, auth },
        { content: "OB-05 Case 3: temp replacement 1", type: "decision", scene: "Plan" },
      );
      const e2 = await rememberTool(
        { adapter, auth },
        { content: "OB-05 Case 3: temp replacement 2", type: "decision", scene: "Plan" },
      );
      await updateMemoryTool({ adapter, auth }, { id: d3.id, superseded_by: e1.id });
      await updateMemoryTool({ adapter, auth }, { id: e1.id, superseded_by: e2.id });

      // Case 4: Cross-scene interleaved hops: X(Demo4) -> Q1(Plan) -> Y(Other) -> Q2(Plan) -> Z(Demo4)
      const x4 = await rememberTool(
        { adapter, auth },
        { content: "OB-05 Case 4: X", type: "decision", scene: "Demo4" },
      );
      const q1 = await rememberTool(
        { adapter, auth },
        { content: "OB-05 Case 4: Q1", type: "decision", scene: "Plan" },
      );
      const y4 = await rememberTool(
        { adapter, auth },
        { content: "OB-05 Case 4: Y", type: "decision", scene: "Other" },
      );
      const q2 = await rememberTool(
        { adapter, auth },
        { content: "OB-05 Case 4: Q2", type: "decision", scene: "Plan" },
      );
      const z4 = await rememberTool(
        { adapter, auth },
        { content: "OB-05 Case 4: Z", type: "decision", scene: "Demo4" },
      );
      await updateMemoryTool({ adapter, auth }, { id: x4.id, superseded_by: q1.id });
      await updateMemoryTool({ adapter, auth }, { id: q1.id, superseded_by: y4.id });
      await updateMemoryTool({ adapter, auth }, { id: y4.id, superseded_by: q2.id });
      await updateMemoryTool({ adapter, auth }, { id: q2.id, superseded_by: z4.id });

      // Clear scene "plan" (case-insensitive match for "Plan": 1 + 3 + 2 + 2 = 8 records)
      const deletedPlan = await adapter.clearMemories("plan");
      expect(deletedPlan).toBe(8);

      // Verify Case 1: A -> C, default read shows ONLY C
      expect((await adapter.getMemoryById(a1.id))?.superseded_by).toBe(c1.id);
      const demoActive = await listMemoriesTool({ adapter, auth }, { scene: "Demo" });
      expect(demoActive.items.map((m) => m.id)).toEqual([c1.id]);
      const demoAll = await listMemoriesTool(
        { adapter, auth },
        { scene: "Demo", include_superseded: true },
      );
      expect(demoAll.items).toHaveLength(2);

      // Verify Case 2: A2 -> C2 across 3 consecutive deleted nodes
      expect((await adapter.getMemoryById(a2.id))?.superseded_by).toBe(c2.id);
      const demo2Active = await listMemoriesTool({ adapter, auth }, { scene: "Demo2" });
      expect(demo2Active.items.map((m) => m.id)).toEqual([c2.id]);

      // Verify Case 3: D3 restored to active because no surviving replacement exists
      expect((await adapter.getMemoryById(d3.id))?.superseded_by).toBeNull();
      const demo3Active = await listMemoriesTool({ adapter, auth }, { scene: "Demo3" });
      expect(demo3Active.items.map((m) => m.id)).toEqual([d3.id]);

      // Verify Case 4: X -> Y -> Z intact
      expect((await adapter.getMemoryById(x4.id))?.superseded_by).toBe(y4.id);
      expect((await adapter.getMemoryById(y4.id))?.superseded_by).toBe(z4.id);
      expect((await adapter.getMemoryById(z4.id))?.superseded_by).toBeNull();

      // Verify tokens untouched
      const tokensAfterSceneClear = await adapter.listTokens();
      expect(tokensAfterSceneClear.map((t) => t.id)).toContain(token.id);

      // Verify full clear deletes all remaining memories and preserves tokens
      const deletedRest = await adapter.clearMemories();
      expect(deletedRest).toBe(8);
      expect((await adapter.listMemories({ allowedScenes: ["*"], includeSuperseded: true, limit: 10, offset: 0 })).total).toBe(0);
      expect((await adapter.listTokens()).map((t) => t.id)).toContain(token.id);
    });
  });
}
