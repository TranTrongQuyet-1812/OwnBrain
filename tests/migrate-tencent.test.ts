import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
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

  it("masks secret-like scene names in both scene breakdown and blocked list, and strips control chars from legacy type labels", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-migrate-redact-"));
    try {
      const sourceDb = join(tempDir, "vectors.db");
      const targetDb = join(tempDir, "brain.db");
      const secretScene = ["ghp", "abcdef1234567890abcdef1234567890abcd"].join("_");
      const db = new DatabaseSync(sourceDb);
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
      const insert = db.prepare(`
        INSERT INTO l1_records (record_id, content, type, priority, scene_name, created_time, updated_time)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      insert.run(
        "l1_sec_scene_1",
        "Benign note placed under a secret-like scene name.",
        "fact",
        85,
        secretScene,
        "2026-09-25T10:00:00.000Z",
        "2026-09-25T10:00:00.000Z",
      );
      insert.run(
        "l1_ctrl_type_1",
        "Note with control characters in legacy type label.",
        "weird\u001b[31m\nfake_line\r\tlabel",
        85,
        "OwnBrain",
        "2026-09-25T10:05:00.000Z",
        "2026-09-25T10:05:00.000Z",
      );
      db.close();

      let out = "";
      let err = "";
      const code = await runCli(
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
        },
      );

      expect(code).toBe(0);
      expect(err).toBe("");
      // Secret scene name MUST NEVER appear in stdout or stderr
      expect(out).not.toContain(secretScene);
      expect(err).not.toContain(secretScene);
      expect(out).toContain("l1_sec_scene_1");
      expect(out).toMatch(/<redacted-scene-#1>/);
      // Control chars (ESC, raw injected newline/CR/TAB) MUST NOT appear inside mapped legacy type label
      expect(out).not.toContain("\u001b");
      expect(out).not.toContain("\r");
      expect(out).not.toMatch(/Mapped legacy types:[^\n]*\nfake_line/);
      expect(out).toContain("weird[31mfake_linelabel->fact");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("supports --scene-map <file.json> to merge scenes, deduplicate across merged scenes, and reject invalid/secret map targets", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-migrate-map-"));
    try {
      const sourceDb = join(tempDir, "vectors.db");
      const targetDb = join(tempDir, "brain.db");
      const { secretId } = createSyntheticTencentDb(sourceDb);
      const beforeHash = sha256File(sourceDb);

      // Map "Work" -> "OwnBrain": note #3 in Work has identical content to #1 in OwnBrain,
      // so merging Work -> OwnBrain MUST deduplicate #3 against #1!
      const mapPath = join(tempDir, "scene-map.json");
      writeFileSync(
        mapPath,
        JSON.stringify({ Work: "OwnBrain" }, null, 2),
        "utf8",
      );

      let dryOut = "";
      let dryErr = "";
      const dryCode = await runCli(
        [
          "migrate-tencent",
          sourceDb,
          "--dry-run",
          "--scene-map",
          mapPath,
          "--db",
          targetDb,
        ],
        {
          io: {
            stdout: (c) => {
              dryOut += c;
            },
            stderr: (c) => {
              dryErr += c;
            },
          },
          env: { OWNBRAIN_LANG: "en" },
        },
      );

      expect(dryCode).toBe(0);
      expect(dryErr).toBe("");
      expect(existsSync(targetDb)).toBe(false);
      expect(sha256File(sourceDb)).toBe(beforeHash);
      // 8 total = 5 would import (since Work copy of #1 is now duplicate!) + 2 duplicates + 1 blocked
      expect(dryOut).toMatch(/Total source:\s*8\b/i);
      expect(dryOut).toMatch(/Would import:\s*5\b/i);
      expect(dryOut).toMatch(/Duplicates:\s*2\b/i);
      expect(dryOut).toMatch(/Blocked:\s*1\b/i);
      expect(dryOut).toContain("OwnBrain");
      expect(dryOut).not.toMatch(/^\s*-\s*Work:/m);
      expect(dryOut).toContain(secretId);

      // Real run with --scene-map writes records under mapped scene
      const realCode = await runCli(
        [
          "migrate-tencent",
          sourceDb,
          "--scene-map",
          mapPath,
          "--db",
          targetDb,
        ],
        {
          io: { stdout: () => {}, stderr: () => {} },
          env: { OWNBRAIN_LANG: "en" },
        },
      );
      expect(realCode).toBe(0);
      const adapter = new SQLiteAdapter(targetDb);
      await adapter.init();
      try {
        const stats = await adapter.getMemoryStats(["*"]);
        expect(stats.total).toBe(5);
        expect(stats.byScene["Work"]).toBeUndefined();
        expect(stats.byScene["OwnBrain"]).toBe(2);
        expect(stats.byScene["General"]).toBe(3);
      } finally {
        await adapter.close();
      }

      // Invalid scene-map targets (wildcard "*", secret token, missing file) MUST fail cleanly
      const wildcardMapPath = join(tempDir, "bad-wildcard.json");
      writeFileSync(wildcardMapPath, JSON.stringify({ Work: "*" }), "utf8");
      const wildcardCode = await runCli(
        ["migrate-tencent", sourceDb, "--dry-run", "--scene-map", wildcardMapPath],
        { io: { stdout: () => {}, stderr: () => {} }, env: { OWNBRAIN_LANG: "en" } },
      );
      expect(wildcardCode).toBe(1);

      const secretTarget = ["ghp", "999988887777666655554444333322221111"].join("_");
      const secretMapPath = join(tempDir, "bad-secret.json");
      writeFileSync(
        secretMapPath,
        JSON.stringify({ Work: secretTarget }),
        "utf8",
      );
      let secretErr = "";
      const secretCode = await runCli(
        ["migrate-tencent", sourceDb, "--dry-run", "--scene-map", secretMapPath],
        {
          io: {
            stdout: () => {},
            stderr: (c) => {
              secretErr += c;
            },
          },
          env: { OWNBRAIN_LANG: "en" },
        },
      );
      expect(secretCode).toBe(1);
      expect(secretErr).not.toContain(secretTarget);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("OB-02: refuses to migrate when target DB points to the same file as source (exact, relative, env, hardlink/symlink) without modifying source", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-migrate-ob02-"));
    const sourceDb = join(tempDir, "vectors.db");

    try {
      createSyntheticTencentDb(sourceDb);
      const beforeHash = sha256File(sourceDb);

      const assertSourceUntouched = () => {
        expect(sha256File(sourceDb)).toBe(beforeHash);
        const checkDb = new DatabaseSync(sourceDb, { readOnly: true });
        try {
          const tables = checkDb
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
            )
            .all() as Array<{ name: string }>;
          expect(tables.map((t) => t.name)).toEqual(["l1_records"]);
          const countRow = checkDb
            .prepare("SELECT COUNT(*) AS cnt FROM l1_records")
            .get() as { cnt: number };
          expect(countRow.cnt).toBe(8);
        } finally {
          checkDb.close();
        }
      };

      // 1. Exact same path via --db (English + Vietnamese error output)
      let errEn = "";
      const sameExactCode = await runCli(
        ["migrate-tencent", sourceDb, "--db", sourceDb],
        {
          io: { stdout: () => {}, stderr: (c) => { errEn += c; } },
          env: { OWNBRAIN_LANG: "en" },
        },
      );
      expect(sameExactCode).toBe(1);
      expect(errEn.toLowerCase()).toMatch(/same|source|target/);
      assertSourceUntouched();

      let errVi = "";
      const sameViCode = await runCli(
        ["migrate-tencent", sourceDb, "--db", sourceDb],
        {
          io: { stdout: () => {}, stderr: (c) => { errVi += c; } },
          env: { OWNBRAIN_LANG: "vi" },
        },
      );
      expect(sameViCode).toBe(1);
      expect(errVi.length).toBeGreaterThan(0);
      assertSourceUntouched();

      // 2. Relative / non-normalized path pointing to the same file
      const dotAlias = join(dirname(sourceDb), ".", basename(sourceDb));
      const relSource = relative(process.cwd(), sourceDb);
      const sameRelCode = await runCli(
        ["migrate-tencent", relSource, "--db", dotAlias],
        {
          io: { stdout: () => {}, stderr: () => {} },
          env: { OWNBRAIN_LANG: "en" },
        },
      );
      expect(sameRelCode).toBe(1);
      assertSourceUntouched();

      // 3. Target taken from OWNBRAIN_DB_PATH environment variable
      const sameEnvCode = await runCli(["migrate-tencent", sourceDb], {
        io: { stdout: () => {}, stderr: () => {} },
        env: { OWNBRAIN_LANG: "en", OWNBRAIN_DB_PATH: sourceDb },
      });
      expect(sameEnvCode).toBe(1);
      assertSourceUntouched();

      // 4. Hardlink pointing to the exact same underlying inode/file
      const hardlinkPath = join(tempDir, "vectors-hardlink.db");
      linkSync(sourceDb, hardlinkPath);
      const hardlinkCode = await runCli(
        ["migrate-tencent", sourceDb, "--db", hardlinkPath],
        {
          io: { stdout: () => {}, stderr: () => {} },
          env: { OWNBRAIN_LANG: "en" },
        },
      );
      expect(hardlinkCode).toBe(1);
      assertSourceUntouched();

      // 5. Symlink pointing to the same file (when OS allows creating symlinks)
      const symlinkPath = join(tempDir, "vectors-symlink.db");
      let symlinkCreated = false;
      try {
        symlinkSync(sourceDb, symlinkPath);
        symlinkCreated = true;
      } catch {
        // Windows without Developer Mode/admin may reject symlink creation; hardlink above covers same-inode detection.
      }
      if (symlinkCreated) {
        const symlinkCode = await runCli(
          ["migrate-tencent", sourceDb, "--db", symlinkPath],
          {
            io: { stdout: () => {}, stderr: () => {} },
            env: { OWNBRAIN_LANG: "en" },
          },
        );
        expect(symlinkCode).toBe(1);
        assertSourceUntouched();
      }

      // 6. Distinct target DB still succeeds cleanly and reconciles counts
      const distinctTarget = join(tempDir, "ownbrain-target.db");
      const okCode = await runCli(
        ["migrate-tencent", sourceDb, "--db", distinctTarget],
        {
          io: { stdout: () => {}, stderr: () => {} },
          env: { OWNBRAIN_LANG: "en" },
        },
      );
      expect(okCode).toBe(0);
      assertSourceUntouched();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
