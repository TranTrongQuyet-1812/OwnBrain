import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { runCli } from "../src/cli/index.js";
import {
  createLocalStdioAuthContext,
  importMemoryTool,
  recallTool,
} from "../src/core/index.js";

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function createSyntheticTencentDb(dbPath: string): { secretId: string; secretToken: string } {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE l1_records (
      record_id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      type TEXT DEFAULT '',
      priority INTEGER DEFAULT 50,
      scene_name TEXT DEFAULT '',
      session_key TEXT DEFAULT '',
      session_id TEXT DEFAULT '',
      timestamp_str TEXT DEFAULT '',
      timestamp_start TEXT DEFAULT '',
      timestamp_end TEXT DEFAULT '',
      created_time TEXT DEFAULT '',
      updated_time TEXT DEFAULT '',
      metadata_json TEXT DEFAULT '{}'
    );
  `);

  const secretToken = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
  const secretId = "l1_1700000007_sec01";

  const insert = db.prepare(`
    INSERT INTO l1_records (
      record_id, content, type, priority, scene_name,
      timestamp_str, timestamp_start, timestamp_end, created_time, updated_time
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const rows: Array<Array<string | number | null>> = [
    // 1. Standard accented + đ Vietnamese decision in OwnBrain
    [
      "l1_1700000001_a0001",
      "Chốt dùng đường dẫn tuyệt đối cho cấu hình SQLite WAL của OwnBrain.",
      "decision",
      95,
      "OwnBrain",
      "2026-09-20T10:00:00.000Z",
      "2026-09-20T10:00:00.000Z",
      "2026-09-20T10:00:00.000Z",
      "2026-09-20T10:00:00.000Z",
      "2026-09-20T10:05:00.000Z",
    ],
    // 2. Duplicate of #1 (same scene, extra spaces & different case per Q3)
    [
      "l1_1700000002_dup01",
      "  chốt   dùng đường dẫn tuyệt đối cho cấu hình sqlite wal của ownbrain. ",
      "fact",
      80,
      "OwnBrain",
      "2026-09-20T10:10:00.000Z",
      "2026-09-20T10:10:00.000Z",
      "2026-09-20T10:10:00.000Z",
      "2026-09-20T10:10:00.000Z",
      "2026-09-20T10:10:00.000Z",
    ],
    // 3. Same content as #1 in a DIFFERENT scene -> must NOT be treated as duplicate
    [
      "l1_1700000003_diff1",
      "Chốt dùng đường dẫn tuyệt đối cho cấu hình SQLite WAL của OwnBrain.",
      "fact",
      85,
      "Work",
      "2026-09-20T10:15:00.000Z",
      "2026-09-20T10:15:00.000Z",
      "2026-09-20T10:15:00.000Z",
      "2026-09-20T10:15:00.000Z",
      "2026-09-20T10:15:00.000Z",
    ],
    // 4. Legacy type "milestone" -> mapped to "project", priority clamped 150 -> 100
    [
      "l1_1700000004_mile1",
      "Hoàn thành mốc kiểm thử bảo mật Phase 1.",
      "milestone",
      150,
      "OwnBrain",
      "2026-09-21T08:00:00.000Z",
      "2026-09-21T08:00:00.000Z",
      "2026-09-21T08:00:00.000Z",
      "",
      "",
    ],
    // 5. Legacy type "convention" -> mapped to "decision", empty scene -> "General", priority 0 -> 1
    [
      "l1_1700000005_conv1",
      "Luôn viết commit message bằng tiếng Anh ngắn gọn.",
      "convention",
      0,
      "",
      "",
      "2026-09-22T09:30:00.000Z",
      "",
      "",
      "",
    ],
    // 6. Persona entry in General
    [
      "l1_1700000006_pers1",
      "Thích trả lời ngắn gọn bằng tiếng Việt đời thường.",
      "persona",
      90,
      "General",
      "2026-09-23T07:00:00.000Z",
      "2026-09-23T07:00:00.000Z",
      "2026-09-23T07:00:00.000Z",
      "2026-09-23T07:00:00.000Z",
      "2026-09-23T07:00:00.000Z",
    ],
    // 7. Secret Guard blocked entry (contains synthetic GitHub token)
    [
      secretId,
      `Legacy leaked token ${secretToken} in note`,
      "fact",
      85,
      "Work",
      "2026-09-24T12:00:00.000Z",
      "2026-09-24T12:00:00.000Z",
      "2026-09-24T12:00:00.000Z",
      "2026-09-24T12:00:00.000Z",
      "2026-09-24T12:00:00.000Z",
    ],
    // 8. Unknown type & wildcard "*" scene -> type "fact", scene "General", null priority -> 85
    [
      "l1_1700000008_misc1",
      "Synthetic misc note with wildcard scene.",
      "other_legacy_type",
      null,
      "*",
      "",
      "",
      "",
      "",
      "",
    ],
  ];

  for (const row of rows) {
    insert.run(...row);
  }
  db.close();
  return { secretId, secretToken };
}

describe("P2-01 migrate-tencent CLI", () => {
  it("supports --dry-run without creating target DB, without modifying source hash, and without printing memory content", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-migrate-dry-"));
    try {
      const sourceDb = join(tempDir, "vectors.db");
      const targetDb = join(tempDir, "brain.db");
      const { secretId, secretToken } = createSyntheticTencentDb(sourceDb);
      const beforeHash = sha256File(sourceDb);

      let out = "";
      let err = "";
      const exitCode = await runCli(
        ["migrate-tencent", sourceDb, "--dry-run", "--db", targetDb],
        {
          io: {
            stdout: (c) => {
              out += c;
            },
            stderr: (c) => {
              err += c;
            },
          },
          env: { OWNBRAIN_LANG: "en" },
          now: () => new Date("2026-12-04T00:00:00.000Z"),
        },
      );

      expect(exitCode).toBe(0);
      expect(err).toBe("");
      // Target DB must NOT be created in --dry-run mode
      expect(existsSync(targetDb)).toBe(false);
      // Source file must remain bit-for-bit identical
      expect(sha256File(sourceDb)).toBe(beforeHash);

      // Accounting: 8 total = 6 would import + 1 duplicate + 1 blocked
      expect(out).toContain("8");
      expect(out).toContain("6");
      expect(out).toContain("OwnBrain");
      expect(out).toContain("Work");
      expect(out).toContain("General");
      expect(out).toContain(secretId);

      // Privacy & security: NEVER print memory content or secret values
      expect(out).not.toContain("đường dẫn tuyệt đối");
      expect(out).not.toContain("tiếng Việt đời thường");
      expect(out).not.toContain(secretToken);
      expect(out).not.toContain("Legacy leaked token");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("migrates records with exact type/scene/priority/timestamp mapping, FTS5 Vietnamese search, idempotent re-run, and untouched source file", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-migrate-real-"));
    try {
      const sourceDb = join(tempDir, "vectors.db");
      const targetDb = join(tempDir, "brain.db");
      const { secretId, secretToken } = createSyntheticTencentDb(sourceDb);
      const beforeHash = sha256File(sourceDb);
      const fixedNow = new Date("2026-12-04T00:00:00.000Z");

      let out = "";
      let err = "";
      const exitCode = await runCli(
        ["migrate-tencent", sourceDb, "--db", targetDb],
        {
          io: {
            stdout: (c) => {
              out += c;
            },
            stderr: (c) => {
              err += c;
            },
          },
          env: { OWNBRAIN_LANG: "vi" },
          now: () => fixedNow,
        },
      );

      expect(exitCode).toBe(0);
      expect(err).toBe("");
      expect(sha256File(sourceDb)).toBe(beforeHash);
      expect(out).toContain(secretId);
      expect(out).not.toContain(secretToken);
      expect(out).not.toContain("đường dẫn tuyệt đối");

      // Inspect migrated OwnBrain DB directly
      const adapter = new SQLiteAdapter(targetDb);
      await adapter.init();
      try {
        const listed = await adapter.listMemories({
          allowedScenes: ["*"],
          limit: 50,
          offset: 0,
        });
        expect(listed.total).toBe(6);

        const byContent = new Map(
          listed.items.map((m) => [`${m.scene}:${m.content}`, m]),
        );

        const ownbrainDec = byContent.get(
          "OwnBrain:Chốt dùng đường dẫn tuyệt đối cho cấu hình SQLite WAL của OwnBrain.",
        );
        expect(ownbrainDec?.type).toBe("decision");
        expect(ownbrainDec?.priority).toBe(95);
        expect(ownbrainDec?.created_at).toBe("2026-09-20T10:00:00.000Z");
        expect(ownbrainDec?.updated_at).toBe("2026-09-20T10:05:00.000Z");

        const workCopy = byContent.get(
          "Work:Chốt dùng đường dẫn tuyệt đối cho cấu hình SQLite WAL của OwnBrain.",
        );
        expect(workCopy?.type).toBe("fact");
        expect(workCopy?.scene).toBe("Work");

        const milestone = byContent.get(
          "OwnBrain:Hoàn thành mốc kiểm thử bảo mật Phase 1.",
        );
        expect(milestone?.type).toBe("project");
        expect(milestone?.priority).toBe(100);
        expect(milestone?.created_at).toBe("2026-09-21T08:00:00.000Z");

        const convention = byContent.get(
          "General:Luôn viết commit message bằng tiếng Anh ngắn gọn.",
        );
        expect(convention?.type).toBe("decision");
        expect(convention?.priority).toBe(1);
        expect(convention?.created_at).toBe("2026-09-22T09:30:00.000Z");

        const persona = byContent.get(
          "General:Thích trả lời ngắn gọn bằng tiếng Việt đời thường.",
        );
        expect(persona?.type).toBe("persona");

        const misc = byContent.get(
          "General:Synthetic misc note with wildcard scene.",
        );
        expect(misc?.type).toBe("fact");
        expect(misc?.priority).toBe(85);
        expect(misc?.created_at).toBe("2026-12-04T00:00:00.000Z");

        // Vietnamese unaccented + đ search works immediately after migration
        const recalled = await recallTool(
          { adapter, auth: createLocalStdioAuthContext(), now: () => fixedNow },
          { query: "duong dan tuyet doi", current_scene: "OwnBrain" },
        );
        expect(recalled.items.length).toBeGreaterThanOrEqual(1);
        expect(recalled.items[0]?.scene).toBe("OwnBrain");
      } finally {
        await adapter.close();
      }

      // Re-run in --dry-run against already-populated target DB -> 0 new, 7 duplicates, 1 blocked
      let dryAgainOut = "";
      const dryAgainCode = await runCli(
        ["migrate-tencent", sourceDb, "--dry-run", "--db", targetDb],
        {
          io: {
            stdout: (c) => {
              dryAgainOut += c;
            },
            stderr: () => {},
          },
          env: { OWNBRAIN_LANG: "en" },
          now: () => fixedNow,
        },
      );
      expect(dryAgainCode).toBe(0);
      expect(dryAgainOut).toMatch(/Would import:\s*0\b/i);
      expect(dryAgainOut).toMatch(/Duplicates:\s*7\b/i);
      expect(dryAgainOut).toMatch(/Blocked:\s*1\b/i);

      // Re-run real migration -> idempotent (0 imported, 7 duplicates, 1 blocked)
      let secondOut = "";
      const secondCode = await runCli(
        ["migrate-tencent", sourceDb, "--db", targetDb],
        {
          io: {
            stdout: (c) => {
              secondOut += c;
            },
            stderr: () => {},
          },
          env: { OWNBRAIN_LANG: "en" },
          now: () => fixedNow,
        },
      );
      expect(secondCode).toBe(0);
      expect(secondOut).toMatch(/Imported:\s*0\b/i);
      expect(secondOut).toMatch(/Duplicates:\s*7\b/i);
      expect(secondOut).toMatch(/Blocked:\s*1\b/i);
      expect(sha256File(sourceDb)).toBe(beforeHash);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects missing source files, non-Tencent DBs, and confirms MCP import_memory never accepts file paths", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-migrate-err-"));
    try {
      let errMissing = "";
      const codeMissing = await runCli(
        ["migrate-tencent", join(tempDir, "does-not-exist.db"), "--dry-run"],
        {
          io: {
            stdout: () => {},
            stderr: (c) => {
              errMissing += c;
            },
          },
          env: { OWNBRAIN_LANG: "en" },
        },
      );
      expect(codeMissing).toBe(1);
      expect(errMissing.length).toBeGreaterThan(0);

      // SQLite DB without l1_records table
      const badDbPath = join(tempDir, "other.db");
      const badDb = new DatabaseSync(badDbPath);
      badDb.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY);");
      badDb.close();

      let errSchema = "";
      const codeSchema = await runCli(
        ["migrate-tencent", badDbPath, "--dry-run"],
        {
          io: {
            stdout: () => {},
            stderr: (c) => {
              errSchema += c;
            },
          },
          env: { OWNBRAIN_LANG: "en" },
        },
      );
      expect(codeSchema).toBe(1);
      expect(errSchema).toContain("l1_records");

      // Non-SQLite file
      const junkPath = join(tempDir, "not-a-db.txt");
      writeFileSync(junkPath, "not sqlite", "utf8");
      const codeJunk = await runCli(["migrate-tencent", junkPath, "--dry-run"], {
        io: { stdout: () => {}, stderr: () => {} },
        env: { OWNBRAIN_LANG: "en" },
      });
      expect(codeJunk).toBe(1);

      // MCP import_memory strictly rejects file-path objects
      const adapter = new SQLiteAdapter(":memory:");
      await adapter.init();
      try {
        await expect(
          importMemoryTool(
            { adapter, auth: createLocalStdioAuthContext() },
            { filePath: badDbPath },
          ),
        ).rejects.toThrow();
      } finally {
        await adapter.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
