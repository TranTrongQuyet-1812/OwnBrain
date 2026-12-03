import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ensurePrivateDbFile,
  getDefaultDbPath,
  SQLiteAdapter,
} from "../src/adapters/sqlite.js";
import { normalizeForSearch } from "../src/core/index.js";
import { runStorageAdapterContractTests } from "./storage-contract.js";

runStorageAdapterContractTests("SQLiteAdapter contract (:memory:)", async () => {
  return new SQLiteAdapter(":memory:");
});

describe("SQLiteAdapter file persistence and defaults", () => {
  it("resolves default database path to ~/.ownbrain/brain.db", () => {
    expect(getDefaultDbPath()).toBe(join(homedir(), ".ownbrain", "brain.db"));
  });

  it("creates parent directories, enables WAL mode, and persists data across restarts", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-sqlite-test-"));
    const dbPath = join(tempDir, "nested", "brain.db");

    try {
      const first = new SQLiteAdapter(dbPath);
      await first.init();
      await first.createMemory({
        id: "persist_1",
        content: "Đường dẫn persistent test",
        type: "fact",
        scene: "OwnBrain",
        priority: 85,
        device: "test-host",
        client: "vitest",
        content_normalized: normalizeForSearch("Đường dẫn persistent test"),
        content_hash: "hash_persist_1",
        created_at: "2026-12-03T10:00:00.000Z",
        updated_at: "2026-12-03T10:00:00.000Z",
      });
      await first.close();

      // Verify WAL journal mode, explicit row_id primary key, and FTS5 stability across VACUUM
      const rawDb = new DatabaseSync(dbPath);
      try {
        const row = rawDb.prepare("PRAGMA journal_mode").get() as {
          journal_mode: string;
        };
        expect(row.journal_mode.toLowerCase()).toBe("wal");

        const columns = rawDb
          .prepare("PRAGMA table_info(memories)")
          .all() as Array<{ name: string; pk: number }>;
        expect(columns.some((c) => c.name === "row_id" && c.pk === 1)).toBe(
          true,
        );

        rawDb.exec("VACUUM;");
      } finally {
        rawDb.close();
      }

      if (process.platform !== "win32") {
        expect(statSync(join(tempDir, "nested")).mode & 0o777).toBe(0o700);
      }

      // Reopen via adapter and verify persisted record is still searchable after VACUUM
      const second = new SQLiteAdapter(dbPath);
      await second.init();
      try {
        const hits = await second.searchMemories({
          query: normalizeForSearch("duong dan"),
          allowedScenes: ["OwnBrain"],
          limit: 5,
        });
        expect(hits.map((h) => h.memory.id)).toEqual(["persist_1"]);
      } finally {
        await second.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("sets 0600 permissions on DB, -wal, and -shm files on POSIX even inside a 0755 directory", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-sqlite-perm-"));
    const dbPath = join(tempDir, "brain.db");

    try {
      if (process.platform !== "win32") {
        chmodSync(tempDir, 0o755);
      }

      const adapter = new SQLiteAdapter(dbPath);
      await adapter.init();
      try {
        await adapter.createMemory({
          id: "perm_1",
          content: "Permission check record",
          type: "fact",
          scene: "OwnBrain",
          priority: 85,
          device: null,
          client: null,
          content_normalized: normalizeForSearch("Permission check record"),
          content_hash: "hash_perm_1",
          created_at: "2026-12-03T10:00:00.000Z",
          updated_at: "2026-12-03T10:00:00.000Z",
        });

        if (process.platform !== "win32") {
          expect(statSync(dbPath).mode & 0o777).toBe(0o600);
          expect(existsSync(`${dbPath}-wal`)).toBe(true);
          expect(statSync(`${dbPath}-wal`).mode & 0o777).toBe(0o600);
          if (existsSync(`${dbPath}-shm`)) {
            expect(statSync(`${dbPath}-shm`).mode & 0o777).toBe(0o600);
          }
        }
      } finally {
        await adapter.close();
      }

      if (process.platform !== "win32") {
        expect(statSync(dbPath).mode & 0o777).toBe(0o600);

        // Existing overly permissive 0644 DB file must also be tightened to 0600 on init()
        chmodSync(dbPath, 0o644);
        const reopened = new SQLiteAdapter(dbPath);
        await reopened.init();
        try {
          expect(statSync(dbPath).mode & 0o777).toBe(0o600);
        } finally {
          await reopened.close();
        }
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("uses wx exclusive create for new DB files and never opens/closes an fd on existing files (POSIX fcntl lock safety)", () => {
    const calls: string[] = [];
    // Case 1: brand-new file -> opens with "wx" and mode 0o600, then chmods and closes
    ensurePrivateDbFile("/tmp/new.db", {
      platform: "linux",
      open: (p, flags, mode) => {
        calls.push(`open:${p}:${String(flags)}:${mode.toString(8)}`);
        return 42;
      },
      close: (fd) => calls.push(`close:${fd}`),
      chmod: (p, mode) => calls.push(`chmod:${p}:${mode.toString(8)}`),
    });
    expect(calls).toEqual([
      "open:/tmp/new.db:wx:600",
      "chmod:/tmp/new.db:600",
      "close:42",
    ]);

    // Case 2: already-existing file -> open("wx") throws EEXIST, must NOT close any fd, only chmod 0600
    const existingCalls: string[] = [];
    ensurePrivateDbFile("/tmp/existing.db", {
      platform: "linux",
      open: (_p, flags, mode) => {
        existingCalls.push(`open:${String(flags)}:${mode.toString(8)}`);
        const err = new Error("file exists") as NodeJS.ErrnoException;
        err.code = "EEXIST";
        throw err;
      },
      close: (fd) => existingCalls.push(`close:${fd}`),
      chmod: (p, mode) => existingCalls.push(`chmod:${p}:${mode.toString(8)}`),
    });
    expect(existingCalls).toEqual([
      "open:wx:600",
      "chmod:/tmp/existing.db:600",
    ]);
  });

  it("handles concurrent first-time init from multiple OS processes without database-is-locked errors", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-sqlite-conc-"));
    const cacheRoot = join(process.cwd(), "node_modules", ".cache");
    mkdirSync(cacheRoot, { recursive: true });
    const buildDir = mkdtempSync(join(cacheRoot, "ownbrain-conc-build-"));
    const workerPath = join(buildDir, "worker.mjs");

    try {
      // Build into an isolated cache directory under node_modules so ESM resolves packages on a fresh clone
      const tscBin = join(
        process.cwd(),
        "node_modules",
        "typescript",
        "bin",
        "tsc",
      );
      execFileSync(
        process.execPath,
        [tscBin, "-p", "tsconfig.build.json", "--outDir", buildDir],
        { cwd: process.cwd(), stdio: "pipe" },
      );

      const adapterUrl = pathToFileURL(
        join(buildDir, "adapters", "sqlite.js"),
      ).href;
      writeFileSync(
        workerPath,
        `import { SQLiteAdapter } from ${JSON.stringify(adapterUrl)};
const [dbPath, workerId, startAtRaw] = process.argv.slice(2);
const startAt = Number(startAtRaw);
while (Date.now() < startAt) {
  // Align all child processes so they call init() at the exact same millisecond
}
const adapter = new SQLiteAdapter(dbPath);
await adapter.init();
await adapter.createMemory({
  id: "mem_" + workerId,
  content: "Worker " + workerId + " initialized cleanly",
  type: "fact",
  scene: "General",
  priority: 85,
  device: "worker-" + workerId,
  client: "test",
  content_normalized: "worker " + workerId + " initialized cleanly",
  content_hash: "hash_" + workerId,
  created_at: "2026-12-03T10:00:00.000Z",
  updated_at: "2026-12-03T10:00:00.000Z",
});
await adapter.close();
`,
        "utf8",
      );

      // Run 5 rounds x 4 synchronized concurrent processes opening brand-new DB files
      for (let round = 0; round < 5; round++) {
        const dbPath = join(tempDir, `round-${round}`, "brain.db");
        const startAt = String(Date.now() + 250);
        const results = await Promise.all(
          [0, 1, 2, 3].map(
            (i) =>
              new Promise<{ code: number | null; stderr: string }>(
                (resolve) => {
                  const child = spawn(
                    process.execPath,
                    [workerPath, dbPath, `r${round}_w${i}`, startAt],
                    { stdio: ["ignore", "ignore", "pipe"] },
                  );
                  let stderr = "";
                  child.stderr.on("data", (chunk: Buffer) => {
                    stderr += chunk.toString();
                  });
                  child.on("close", (code) => resolve({ code, stderr }));
                },
              ),
          ),
        );

        for (const res of results) {
          expect(res.code, `Worker failed: ${res.stderr}`).toBe(0);
        }

        const verify = new SQLiteAdapter(dbPath);
        await verify.init();
        try {
          const stats = await verify.getMemoryStats(["*"]);
          expect(stats.total).toBe(4);
        } finally {
          await verify.close();
        }
      }
    } finally {
      rmSync(buildDir, { recursive: true, force: true });
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 30_000);
});
