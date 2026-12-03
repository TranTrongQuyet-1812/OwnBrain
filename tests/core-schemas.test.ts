import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  clearMemoryInputSchema,
  createTokenInputSchema,
  exportMemoryInputSchema,
  forgetMemoryInputSchema,
  getPersonaInputSchema,
  importMemoryInputSchema,
  listMemoriesInputSchema,
  memoryStatusInputSchema,
  recallInputSchema,
  rememberInputSchema,
  updateMemoryInputSchema,
} from "../src/core/schemas.js";
import { DuplicateMemoryError } from "../src/core/storage.js";
import {
  DEFAULT_PRIORITY,
  DEFAULT_SCENE,
  MEMORY_TYPES,
  TOKEN_PERMISSIONS,
  WILDCARD_SCENE,
} from "../src/core/types.js";
import type {
  AuthContext,
  DeviceToken,
  ListMemoriesQuery,
  Memory,
  StorageAdapter,
  UpdateMemoryRecord,
} from "../src/core/index.js";

function collectTsFiles(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(fullPath);
    }
  }

  return files;
}

describe("core domain constants, errors, and types", () => {
  it("exposes expected memory types, permissions, and defaults", () => {
    expect(MEMORY_TYPES).toEqual(["fact", "decision", "project", "persona"]);
    expect(TOKEN_PERMISSIONS).toEqual(["read", "read_write", "admin"]);
    expect(DEFAULT_SCENE).toBe("General");
    expect(DEFAULT_PRIORITY).toBe(85);
    expect(WILDCARD_SCENE).toBe("*");
  });

  it("defines DuplicateMemoryError with code, scene, and contentHash", () => {
    const error = new DuplicateMemoryError("OwnBrain", "hash123");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("DuplicateMemoryError");
    expect(error.code).toBe("DUPLICATE_MEMORY");
    expect(error.scene).toBe("OwnBrain");
    expect(error.contentHash).toBe("hash123");
  });

  it("defines runtime-agnostic Memory, DeviceToken, AuthContext, and async StorageAdapter contracts", () => {
    const sampleMemory: Memory = {
      id: "mem_1",
      content: "Use node:sqlite on Node 22.16+",
      type: "decision",
      scene: "OwnBrain",
      priority: 95,
      device: "home-pc",
      client: "claude-code",
      content_normalized: "use node:sqlite on node 22.16+",
      content_hash: "abc123",
      superseded_by: null,
      created_at: "2026-12-03T13:00:00.000Z",
      updated_at: "2026-12-03T13:00:00.000Z",
    };

    const sampleToken: DeviceToken = {
      id: "tok_1",
      name: "lab-pc",
      token_hash: "a".repeat(64),
      allowed_scenes: ["School"],
      permissions: "read_write",
      expires_at: "2026-12-04T13:00:00.000Z",
      revoked_at: null,
      last_used_at: null,
      created_at: "2026-12-03T13:00:00.000Z",
    };

    const sampleAuth: AuthContext = {
      tokenId: sampleToken.id,
      name: sampleToken.name,
      permissions: sampleToken.permissions,
      allowedScenes: sampleToken.allowed_scenes,
      isLocalStdio: false,
    };

    const listQuery: ListMemoriesQuery = {
      allowedScenes: ["School"],
      normalizedContains: "truong hoc",
      limit: 20,
      offset: 0,
    };

    const metadataOnlyPatch: UpdateMemoryRecord = {
      priority: 90,
      updated_at: "2026-12-03T13:00:00.000Z",
    };

    const contentPatch: UpdateMemoryRecord = {
      content: "Updated content",
      content_normalized: "updated content",
      content_hash: "new_hash",
      updated_at: "2026-12-03T13:00:00.000Z",
    };

    // @ts-expect-error content cannot be updated without content_normalized and content_hash
    const invalidContentPatch: UpdateMemoryRecord = {
      content: "Missing derived fields",
      updated_at: "2026-12-03T13:00:00.000Z",
    };

    // @ts-expect-error content_normalized cannot be provided without content and content_hash
    const invalidDerivedPatch: UpdateMemoryRecord = {
      content_normalized: "orphan normalized",
      updated_at: "2026-12-03T13:00:00.000Z",
    };

    const assertAdapterType = (adapter: StorageAdapter): StorageAdapter => adapter;

    expect(sampleMemory.type).toBe("decision");
    expect(sampleToken.permissions).toBe("read_write");
    expect(sampleAuth.allowedScenes).toEqual(["School"]);
    expect(listQuery.normalizedContains).toBe("truong hoc");
    expect(metadataOnlyPatch.priority).toBe(90);
    expect(contentPatch.content_hash).toBe("new_hash");
    expect(invalidContentPatch.updated_at).toBeDefined();
    expect(invalidDerivedPatch.updated_at).toBeDefined();
    expect(typeof assertAdapterType).toBe("function");
  });
});

describe("core Zod input schemas", () => {
  it("applies defaults, normalizes NFC, and validates rememberInputSchema", () => {
    const nfdScene = "Trường".normalize("NFD");
    const nfcScene = "Trường".normalize("NFC");
    const nfdContent = "  Quyết định dùng SQLite  ".normalize("NFD");

    const parsed = rememberInputSchema.parse({
      content: nfdContent,
      scene: nfdScene,
      device: "Máy-Nhà".normalize("NFD"),
      client: "claude-code",
    });

    expect(parsed).toEqual({
      content: "Quyết định dùng SQLite".normalize("NFC"),
      type: "fact",
      scene: nfcScene,
      priority: 85,
      device: "Máy-Nhà".normalize("NFC"),
      client: "claude-code",
    });

    expect(rememberInputSchema.safeParse({ content: "   " }).success).toBe(false);
    expect(
      rememberInputSchema.safeParse({ content: "ok", priority: 0 }).success,
    ).toBe(false);
    expect(
      rememberInputSchema.safeParse({ content: "ok", priority: 101 }).success,
    ).toBe(false);
    expect(
      rememberInputSchema.safeParse({ content: "ok", priority: 50.5 }).success,
    ).toBe(false);
    expect(
      rememberInputSchema.safeParse({ content: "ok", scene: "*" }).success,
    ).toBe(false);
    expect(
      rememberInputSchema.safeParse({ content: "ok", scene: "Work\nLine2" })
        .success,
    ).toBe(false);
    expect(
      rememberInputSchema.safeParse({ content: "ok", scene: "Work\n" }).success,
    ).toBe(false);
    expect(
      rememberInputSchema.safeParse({ content: "ok", device: "pc\t1" }).success,
    ).toBe(false);
    expect(
      rememberInputSchema.safeParse({ content: "ok", scene: "a\u0000b" })
        .success,
    ).toBe(false);
  });

  it("supports strict scene filter, current_scene boost, and NFC query in recallInputSchema", () => {
    const parsed = recallInputSchema.parse({
      query: "Đường dẫn".normalize("NFD"),
      scene: "Trường".normalize("NFD"),
      current_scene: "Trường".normalize("NFD"),
    });

    expect(parsed).toEqual({
      query: "Đường dẫn".normalize("NFC"),
      limit: 5,
      scene: "Trường".normalize("NFC"),
      current_scene: "Trường".normalize("NFC"),
      include_superseded: false,
    });

    expect(recallInputSchema.safeParse({ query: "" }).success).toBe(false);
    expect(recallInputSchema.safeParse({ query: "x", limit: 0 }).success).toBe(
      false,
    );
    expect(recallInputSchema.safeParse({ query: "x", limit: 51 }).success).toBe(
      false,
    );
  });

  it("validates listMemoriesInputSchema defaults and bounds", () => {
    expect(listMemoriesInputSchema.parse({})).toEqual({
      limit: 20,
      offset: 0,
      include_superseded: false,
    });
    expect(listMemoriesInputSchema.safeParse({ offset: -1 }).success).toBe(
      false,
    );
    expect(listMemoriesInputSchema.safeParse({ limit: 101 }).success).toBe(
      false,
    );
  });

  it("requires at least one patch field in updateMemoryInputSchema", () => {
    expect(updateMemoryInputSchema.safeParse({ id: "mem_1" }).success).toBe(
      false,
    );
    expect(
      updateMemoryInputSchema.safeParse({ id: "mem_1", priority: 90 }).success,
    ).toBe(true);
    expect(
      updateMemoryInputSchema.safeParse({ id: "mem_1", scene: "*" }).success,
    ).toBe(false);
  });

  it("enforces exclusive id or keyword with NFC normalization in forgetMemoryInputSchema", () => {
    expect(forgetMemoryInputSchema.safeParse({}).success).toBe(false);
    expect(
      forgetMemoryInputSchema.safeParse({ id: "mem_1", keyword: "test" })
        .success,
    ).toBe(false);
    expect(forgetMemoryInputSchema.safeParse({ id: "mem_1" }).success).toBe(
      true,
    );
    expect(
      forgetMemoryInputSchema.parse({ keyword: "Quyết định".normalize("NFD") }),
    ).toEqual({
      keyword: "Quyết định".normalize("NFC"),
      limit: 20,
    });
  });

  it("validates getPersonaInputSchema and memoryStatusInputSchema", () => {
    expect(getPersonaInputSchema.parse({})).toEqual({
      include_superseded: false,
    });
    expect(getPersonaInputSchema.parse({ scene: "Work" })).toEqual({
      scene: "Work",
      include_superseded: false,
    });
    expect(memoryStatusInputSchema.parse({})).toEqual({});
  });

  it("normalizes timestamps to UTC and rejects file path fields in export/import schemas", () => {
    expect(exportMemoryInputSchema.parse({})).toEqual({ format: "json" });
    expect(exportMemoryInputSchema.parse({ format: "markdown" })).toEqual({
      format: "markdown",
    });
    expect(
      exportMemoryInputSchema.safeParse({
        format: "json",
        outputPath: "/tmp/out.json",
      }).success,
    ).toBe(false);

    expect(importMemoryInputSchema.safeParse({ memories: [] }).success).toBe(
      false,
    );
    expect(
      importMemoryInputSchema.safeParse({
        memories: [{ content: "valid" }],
        filePath: "vectors.db",
      }).success,
    ).toBe(false);

    const imported = importMemoryInputSchema.parse({
      memories: [
        {
          id: "exported_old_id",
          content: "Imported fact",
          type: "fact",
          scene: "OwnBrain",
          priority: 80,
          device: null,
          client: null,
          created_at: "2026-12-03T20:00:00+07:00",
          content_hash: "ignored_hash",
        },
      ],
    });
    expect(imported.memories[0]).toEqual({
      id: "exported_old_id",
      content: "Imported fact",
      type: "fact",
      scene: "OwnBrain",
      priority: 80,
      device: null,
      client: null,
      created_at: "2026-12-03T13:00:00.000Z",
    });
  });

  it("requires confirm: true in clearMemoryInputSchema", () => {
    expect(clearMemoryInputSchema.safeParse({}).success).toBe(false);
    expect(clearMemoryInputSchema.safeParse({ confirm: false }).success).toBe(
      false,
    );
    expect(clearMemoryInputSchema.parse({ confirm: true })).toEqual({
      confirm: true,
    });
  });

  it("enforces admin wildcard scope, non-admin expires_at, UTC normalization, and NFC scenes in createTokenInputSchema", () => {
    expect(
      createTokenInputSchema.safeParse({
        name: "work-laptop",
        allowed_scenes: ["Work"],
        permissions: "read",
      }).success,
    ).toBe(false);

    expect(
      createTokenInputSchema.safeParse({
        name: "lab-pc",
        allowed_scenes: ["School"],
        permissions: "read_write",
        expires_at: null,
      }).success,
    ).toBe(false);

    // Admin tokens must use exact ["*"] scope
    expect(
      createTokenInputSchema.safeParse({
        name: "restricted-admin",
        allowed_scenes: ["Work"],
        permissions: "admin",
      }).success,
    ).toBe(false);

    expect(
      createTokenInputSchema.safeParse({
        name: "mixed-admin",
        allowed_scenes: ["*", "Work"],
        permissions: "admin",
      }).success,
    ).toBe(false);

    const parsedScoped = createTokenInputSchema.parse({
      name: "Lab-PC".normalize("NFD"),
      allowed_scenes: ["Trường".normalize("NFD")],
      permissions: "read_write",
      expires_at: "2026-12-04T20:00:00+07:00",
    });
    expect(parsedScoped).toEqual({
      name: "Lab-PC".normalize("NFC"),
      allowed_scenes: ["Trường".normalize("NFC")],
      permissions: "read_write",
      expires_at: "2026-12-04T13:00:00.000Z",
    });

    expect(
      createTokenInputSchema.safeParse({
        name: "home-admin",
        allowed_scenes: ["*"],
        permissions: "admin",
      }).success,
    ).toBe(true);

    expect(
      createTokenInputSchema.safeParse({
        name: "bad-date",
        allowed_scenes: ["School"],
        permissions: "read",
        expires_at: "2026-12-04T13:00:00",
      }).success,
    ).toBe(false);

    expect(
      createTokenInputSchema.safeParse({
        name: "empty-scenes",
        allowed_scenes: [],
        permissions: "admin",
      }).success,
    ).toBe(false);
  });
});

describe("src/core runtime isolation", () => {
  it("recursively verifies src/core has no Node or Cloudflare runtime imports and tsconfig.core.json exists", () => {
    const coreDir = join(process.cwd(), "src", "core");
    const tsFiles = collectTsFiles(coreDir);
    expect(tsFiles.length).toBeGreaterThan(0);

    for (const file of tsFiles) {
      const source = readFileSync(file, "utf8");
      expect(source).not.toMatch(/\b(?:from|import)\s*\(?\s*["']node:/);
      expect(source).not.toMatch(/\b(?:from|import)\s*\(?\s*["']@cloudflare\//);
    }

    const coreTsconfig = JSON.parse(
      readFileSync(join(process.cwd(), "tsconfig.core.json"), "utf8"),
    ) as { compilerOptions?: { types?: string[] }; include?: string[] };
    expect(coreTsconfig.compilerOptions?.types).toEqual([]);
    expect(coreTsconfig.include).toEqual(["src/core/**/*.ts"]);
  });
});
