import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runInNewContext } from "node:vm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy, type PlatformProxy } from "wrangler";
import { D1Adapter, type D1DatabaseLike } from "../src/adapters/d1.js";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { createBackup } from "../src/cli/backup.js";
import { runCli } from "../src/cli/index.js";
import {
  createDeviceToken,
  createLocalStdioAuthContext,
  listMemoriesTool,
  rememberTool,
  updateMemoryTool,
  type StorageAdapter,
} from "../src/core/index.js";
import { createHttpApp } from "../src/server/http-app.js";
import { DASHBOARD_APP_JS } from "../src/web/app-script.js";

interface LocalP405D1Env {
  DB: D1DatabaseLike;
}

let d1TempDir: string;
let proxy: PlatformProxy<LocalP405D1Env>;
const tempDirs: string[] = [];

function createTempDir(prefix = "ownbrain-p405-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

async function resetD1(db: D1DatabaseLike): Promise<void> {
  const tables = await db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('memories', 'device_tokens', 'web_sessions', 'restore_sessions', 'merge_staging')",
    )
    .all();
  for (const row of tables.results) {
    const name = String(row.name);
    if (
      name === "memories" ||
      name === "device_tokens" ||
      name === "web_sessions" ||
      name === "restore_sessions" ||
      name === "merge_staging"
    ) {
      await db.prepare(`DELETE FROM ${name}`).run();
    }
  }
}

function countMemoriesInSqlite(dbPath: string): { total: number; contents: string[] } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT content FROM memories ORDER BY id ASC")
      .all() as Array<{ content: string }>;
    return { total: rows.length, contents: rows.map((r) => r.content) };
  } finally {
    db.close();
  }
}

function makeCliCapture() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (chunk: string) => {
        stdout += chunk;
      },
      stderr: (chunk: string) => {
        stderr += chunk;
      },
    },
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

describe("P4-05 independent fixes — Backup source preservation (Finding 2), Dashboard diff-only PATCH (Finding 3), Post-write suggestion isolation (Finding 5)", () => {
  beforeAll(async () => {
    d1TempDir = mkdtempSync(join(tmpdir(), "ownbrain-p405-d1-"));
    const configPath = join(d1TempDir, "wrangler.toml");
    rmSync(configPath, { force: true });
    const { writeFileSync } = await import("node:fs");
    writeFileSync(
      configPath,
      [
        'name = "ownbrain-p405-d1-test"',
        'compatibility_date = "2026-10-05"',
        "",
        "[[d1_databases]]",
        'binding = "DB"',
        'database_name = "ownbrain-p405-d1"',
        'database_id = "00000000-0000-0000-0000-000000000011"',
        "",
      ].join("\n"),
      "utf8",
    );
    proxy = await getPlatformProxy<LocalP405D1Env>({
      configPath,
      persist: { path: join(d1TempDir, ".wrangler-state") },
    });
  }, 30_000);

  afterAll(async () => {
    if (proxy) {
      await proxy.dispose();
    }
    if (d1TempDir) {
      rmSync(d1TempDir, { recursive: true, force: true });
    }
  });

  it("Finding 2: preserves source DB when rotating backups in the same directory with --keep 1 (exact path, relative path, suffixed filename, clock rollback, and normal pruning)", async () => {
    const dir = createTempDir();
    const originDbPath = join(dir, "origin.db");
    const outDir = join(dir, "backups");
    const auth = createLocalStdioAuthContext();

    const origin = new SQLiteAdapter(originDbPath);
    await origin.init();
    try {
      await rememberTool(
        { adapter: origin, auth },
        { content: "Backup source integrity fact", type: "fact", scene: "Ops", priority: 90 },
      );
    } finally {
      await origin.close();
    }

    // 2a. First backup creates ownbrain-backup-20261214-010000.db
    const b1 = await createBackup({
      dbPath: originDbPath,
      outDir,
      keep: 5,
      now: new Date("2026-12-14T01:00:00.000Z"),
    });
    expect(existsSync(b1.backupPath)).toBe(true);

    // Use b1 as the SOURCE for b2 into the SAME directory with keep=1!
    const b2 = await createBackup({
      dbPath: b1.backupPath,
      outDir,
      keep: 1,
      now: new Date("2026-12-14T02:00:00.000Z"),
    });
    // Source b1 MUST still exist and MUST NOT have been pruned!
    expect(b2.prunedCount).toBe(0);
    expect(existsSync(b1.backupPath)).toBe(true);
    expect(existsSync(b2.backupPath)).toBe(true);
    expect(countMemoriesInSqlite(b1.backupPath).contents).toEqual([
      "Backup source integrity fact",
    ]);
    expect(countMemoriesInSqlite(b2.backupPath).contents).toEqual([
      "Backup source integrity fact",
    ]);

    // 2b. Suffixed filename (-01.db) + relative path + clock rollback + older unrelated backup gets pruned while source stays!
    const bSameSec = await createBackup({
      dbPath: originDbPath,
      outDir,
      keep: 10,
      now: new Date("2026-12-14T02:00:00.000Z"), // produces -01.db suffix!
    });
    expect(basename(bSameSec.backupPath)).toContain("-01.db");

    const relSource = relative(process.cwd(), bSameSec.backupPath);
    const cap = makeCliCapture();
    const exitCode = await runCli(
      ["backup", "--db", relSource, "--out", outDir, "--keep", "1"],
      {
        io: cap.io,
        // Clock rolled backwards to 00:30:00 (older than all existing files!)
        now: () => new Date("2026-12-14T00:30:00.000Z"),
      },
    );
    expect(exitCode).toBe(0);
    // The suffixed source file (passed via relative path) MUST still exist and be readable!
    expect(existsSync(bSameSec.backupPath)).toBe(true);
    expect(countMemoriesInSqlite(bSameSec.backupPath).contents).toEqual([
      "Backup source integrity fact",
    ]);
    // The newly created rollback backup MUST exist and be readable!
    const rollbackPath = join(outDir, "ownbrain-backup-20261214-003000.db");
    expect(existsSync(rollbackPath)).toBe(true);
    expect(countMemoriesInSqlite(rollbackPath).contents).toEqual([
      "Backup source integrity fact",
    ]);
    // Meanwhile the two non-source older backups (b1, b2) were cleanly pruned under keep=1!
    expect(existsSync(b1.backupPath)).toBe(false);
    expect(existsSync(b2.backupPath)).toBe(false);
  });

  it("Finding 3: Dashboard editor sends diff-only PATCH preserving concurrent AI content edits, skips PATCH on no-op, and sends full POST on create (SQLite & local D1)", async () => {
    const auth = createLocalStdioAuthContext();

    const runDashboardScenario = async (
      createAdapter: () => Promise<{ adapter: StorageAdapter; close: () => Promise<void> }>,
    ) => {
      const { adapter, close } = await createAdapter();
      try {
        const fixedNow = () => new Date("2026-12-14T10:00:00.000Z");
        const adminTok = await createDeviceToken(
          adapter,
          { name: "dash-admin", allowed_scenes: ["*"], permissions: "admin" },
          { now: fixedNow() },
        );
        const seeded = await rememberTool(
          { adapter, auth, now: fixedNow },
          {
            content: "Original content v1",
            type: "decision",
            scene: "OwnBrain",
            priority: 80,
          },
        );
        const app = createHttpApp({ adapter, now: fixedNow });

        // Login via REST to get real cookie + CSRF token
        const loginRes = await app.request("http://localhost/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: adminTok.token }),
        });
        expect(loginRes.status).toBe(200);
        const sessionCookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
        const loginBody = (await loginRes.json()) as {
          csrf_token: string;
          token: { id: string; name: string; permissions: string; allowed_scenes: string[] };
        };

        // Build minimal sandboxed DOM that runs the real DASHBOARD_APP_JS against our live Hono REST app!
        type FakeEl = {
          tagName: string;
          className: string;
          textContent: string;
          value: string;
          checked: boolean;
          hidden: boolean;
          disabled: boolean;
          open: boolean;
          children: FakeEl[];
          listeners: Record<string, Array<(ev: unknown) => void>>;
          firstChild: FakeEl | null;
          appendChild: (c: FakeEl) => FakeEl;
          removeChild: (c: FakeEl) => FakeEl;
          addEventListener: (t: string, fn: (ev: unknown) => void) => void;
          setAttribute: () => void;
          removeAttribute: () => void;
          getAttribute: (k: string) => string | null;
          focus: () => void;
          showModal: () => void;
          close: () => void;
          classList: { add: () => void; remove: () => void; toggle: () => void };
        };

        const makeEl = (tag = "div"): FakeEl => {
          const el: FakeEl = {
            tagName: tag.toUpperCase(),
            className: "",
            textContent: "",
            value: "",
            checked: false,
            hidden: false,
            disabled: false,
            open: false,
            children: [],
            listeners: {},
            get firstChild() {
              return this.children[0] ?? null;
            },
            appendChild(c) {
              this.children.push(c);
              return c;
            },
            removeChild(c) {
              const i = this.children.indexOf(c);
              if (i >= 0) this.children.splice(i, 1);
              return c;
            },
            addEventListener(t, fn) {
              (this.listeners[t] ??= []).push(fn);
            },
            setAttribute() {},
            removeAttribute() {},
            getAttribute(k) {
              return k === "data-default-lang" ? "en" : null;
            },
            focus() {},
            showModal() {
              this.open = true;
            },
            close() {
              this.open = false;
            },
            classList: { add() {}, remove() {}, toggle() {} },
          };
          return el;
        };

        const elements = new Map<string, FakeEl>();
        const getEl = (id: string) => {
          let el = elements.get(id);
          if (!el) {
            el = makeEl("div");
            elements.set(id, el);
          }
          return el;
        };

        const recordedRequests: Array<{ method: string; path: string; body: unknown }> = [];
        const liveFetch = async (path: string, init?: RequestInit) => {
          const method = (init?.method ?? "GET").toUpperCase();
          const bodyStr = typeof init?.body === "string" ? init.body : undefined;
          if (path.startsWith("/api/memories")) {
            recordedRequests.push({
              method,
              path,
              body: bodyStr ? JSON.parse(bodyStr) : undefined,
            });
          }
          const headers = new Headers(init?.headers);
          headers.set("Cookie", sessionCookie);
          return app.request(`http://localhost${path}`, {
            method,
            headers,
            body: bodyStr,
          });
        };

        const sandbox = {
          document: {
            documentElement: {
              lang: "en",
              getAttribute: (k: string) => (k === "data-default-lang" ? "en" : null),
              setAttribute: () => {},
            },
            getElementById: getEl,
            createElement: makeEl,
            querySelectorAll: () => [],
            addEventListener: () => {},
          },
          window: { addEventListener: () => {} },
          navigator: { language: "en" },
          localStorage: { getItem: () => "en", setItem: () => {} },
          URLSearchParams,
          setTimeout: () => 1,
          clearTimeout: () => {},
          fetch: liveFetch,
        };

        const waitForCondition = async (
          pred: () => boolean,
          timeoutMs = 3_000,
        ) => {
          const deadline = Date.now() + timeoutMs;
          while (!pred()) {
            if (Date.now() > deadline) {
              throw new Error("Timed out waiting for Dashboard async update");
            }
            await new Promise((r) => setTimeout(r, 20));
          }
        };

        // Boot Dashboard (automatically authenticates via GET /api/auth/session using sessionCookie & loads memories!)
        runInNewContext(DASHBOARD_APP_JS, sandbox);

        // Find the rendered Edit button on our memory card and click it to open editor!
        const memList = getEl("memory-list");
        const findEditButton = (node: FakeEl): FakeEl | null => {
          if (node.tagName === "BUTTON" && node.textContent === "Edit") {
            return node;
          }
          for (const ch of node.children) {
            const hit = findEditButton(ch);
            if (hit) return hit;
          }
          return null;
        };
        await waitForCondition(() => findEditButton(memList) !== null);
        const editBtn = findEditButton(memList);
        expect(editBtn).not.toBeNull();
        expect(loginBody.csrf_token.length).toBeGreaterThan(0);

        // 3a. Open editor -> AI concurrently updates `content` -> user ONLY changes `priority` to 95 -> submit!
        editBtn!.listeners.click![0]!({});
        expect(getEl("editor-dialog").open).toBe(true);
        expect(getEl("edit-content").value).toBe("Original content v1");

        await updateMemoryTool(
          { adapter, auth, now: () => new Date("2026-12-14T10:01:00.000Z") },
          { id: seeded.memory.id, content: "AI updated content v2" },
        );

        getEl("edit-priority").value = "95";
        recordedRequests.length = 0;
        getEl("editor-form").listeners.submit![0]!({ preventDefault() {} });
        await waitForCondition(
          () => !getEl("editor-dialog").open && recordedRequests.some((r) => r.method === "PATCH"),
        );

        const patchReq = recordedRequests.find((r) => r.method === "PATCH");
        expect(patchReq).toBeDefined();
        // STRICT diff-only PATCH: ONLY `priority` sent, NEVER stale `content`!
        expect(patchReq!.body).toEqual({ priority: 95 });

        const afterEdit = await adapter.getMemoryById(seeded.memory.id);
        expect(afterEdit?.content).toBe("AI updated content v2");
        expect(afterEdit?.priority).toBe(95);

        // 3b. Open editor -> make ZERO changes -> submit -> MUST NOT send any PATCH!
        await waitForCondition(() => findEditButton(getEl("memory-list")) !== null);
        const editBtn2 = findEditButton(getEl("memory-list"));
        expect(editBtn2).not.toBeNull();
        editBtn2!.listeners.click![0]!({});
        recordedRequests.length = 0;
        getEl("editor-form").listeners.submit![0]!({ preventDefault() {} });
        await waitForCondition(() => !getEl("editor-dialog").open);
        expect(recordedRequests.filter((r) => r.method === "PATCH")).toHaveLength(0);
        expect(getEl("editor-dialog").open).toBe(false);

        // 3c. Create new memory -> sends full POST payload with content, scene, type, priority!
        getEl("btn-new-memory").listeners.click![0]!({});
        getEl("edit-content").value = "Brand new Dashboard memory";
        getEl("edit-scene").value = "OwnBrain";
        getEl("edit-type").value = "fact";
        getEl("edit-priority").value = "88";
        recordedRequests.length = 0;
        getEl("editor-form").listeners.submit![0]!({ preventDefault() {} });
        await waitForCondition(
          () => !getEl("editor-dialog").open && recordedRequests.some((r) => r.method === "POST"),
        );

        const postReq = recordedRequests.find((r) => r.method === "POST");
        expect(postReq).toBeDefined();
        expect(postReq!.body).toEqual({
          content: "Brand new Dashboard memory",
          scene: "OwnBrain",
          type: "fact",
          priority: 88,
        });
        const all = await listMemoriesTool({ adapter, auth }, { include_superseded: true });
        expect(all.items.some((m) => m.content === "Brand new Dashboard memory")).toBe(true);
      } finally {
        await close();
      }
    };

    // Run on SQLite
    await runDashboardScenario(async () => {
      const adapter = new SQLiteAdapter(":memory:");
      await adapter.init();
      return { adapter, close: () => adapter.close() };
    });

    // Run on real local D1 (workerd)
    await runDashboardScenario(async () => {
      await resetD1(proxy.env.DB);
      const adapter = new D1Adapter(proxy.env.DB);
      await adapter.init();
      return { adapter, close: async () => {} };
    });
  }, 30_000);

  it("Finding 5: returns saved ID with similar_memories_unavailable when post-write searchMemories fails (both create and reactivate), while still failing when the write step itself fails (SQLite & local D1)", async () => {
    const auth = createLocalStdioAuthContext();

    const runSuggestionIsolation = async (
      createAdapter: () => Promise<{ adapter: StorageAdapter; close: () => Promise<void> }>,
    ) => {
      const { adapter, close } = await createAdapter();
      try {
        let failSearch = true;
        let failCreate = false;
        let failUpdate = false;

        const wrappedAdapter: StorageAdapter = new Proxy(adapter, {
          get(target, prop, receiver) {
            if (prop === "searchMemories") {
              return async (...args: Parameters<StorageAdapter["searchMemories"]>) => {
                if (failSearch) {
                  throw new Error("Simulated FTS5 transient error");
                }
                return target.searchMemories(...args);
              };
            }
            if (prop === "createMemory") {
              return async (...args: Parameters<StorageAdapter["createMemory"]>) => {
                if (failCreate) {
                  throw new Error("Simulated disk write failure");
                }
                return target.createMemory(...args);
              };
            }
            if (prop === "updateMemory") {
              return async (...args: Parameters<StorageAdapter["updateMemory"]>) => {
                if (failUpdate) {
                  throw new Error("Simulated reactivate update failure");
                }
                return target.updateMemory(...args);
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });

        // 5a. Create new memory when post-write searchMemories fails -> MUST succeed and report unavailable suggestions!
        const created = await rememberTool(
          { adapter: wrappedAdapter, auth },
          {
            content: "PostgreSQL connection pooling uses PgBouncer",
            type: "decision",
            scene: "Backend",
            priority: 90,
          },
        );
        expect(created.duplicate).toBe(false);
        expect(created.id).toBeTruthy();
        expect(created.similar_memories_unavailable).toBe(true);
        expect(created.similar_memories_notice).toMatch(/temporarily unavailable/i);
        expect(created.similar_memories).toBeUndefined();
        // Verify memory IS actually persisted in DB!
        expect((await adapter.getMemoryById(created.id))?.content).toBe(
          "PostgreSQL connection pooling uses PgBouncer",
        );

        // 5b. Reactivate a superseded memory when post-write searchMemories fails -> MUST succeed and report unavailable suggestions!
        failSearch = false;
        const replacement = await rememberTool(
          { adapter: wrappedAdapter, auth },
          {
            content: "Switched to built-in connection pooling",
            type: "decision",
            scene: "Backend",
            priority: 92,
            supersedes: created.id,
          },
        );
        expect((await adapter.getMemoryById(created.id))?.superseded_by).toBe(
          replacement.id,
        );

        failSearch = true;
        const reactivated = await rememberTool(
          { adapter: wrappedAdapter, auth },
          {
            content: "PostgreSQL connection pooling uses PgBouncer",
            type: "decision",
            scene: "Backend",
            priority: 95,
          },
        );
        expect(reactivated.duplicate).toBe(false);
        expect(reactivated.id).toBe(created.id);
        expect(reactivated.similar_memories_unavailable).toBe(true);
        expect(reactivated.similar_memories_notice).toMatch(/temporarily unavailable/i);
        expect((await adapter.getMemoryById(created.id))?.superseded_by).toBeNull();

        // 5c. Control case: when the WRITE step itself fails -> MUST throw the exact write error!
        failCreate = true;
        await expect(
          rememberTool(
            { adapter: wrappedAdapter, auth },
            {
              content: "This write must fail properly",
              type: "fact",
              scene: "Backend",
              priority: 80,
            },
          ),
        ).rejects.toThrow("Simulated disk write failure");
        failCreate = false;

        // Control case for reactivation write failure
        await updateMemoryTool(
          { adapter, auth },
          { id: created.id, superseded_by: replacement.id },
        );
        failUpdate = true;
        await expect(
          rememberTool(
            { adapter: wrappedAdapter, auth },
            {
              content: "PostgreSQL connection pooling uses PgBouncer",
              type: "decision",
              scene: "Backend",
              priority: 96,
            },
          ),
        ).rejects.toThrow("Simulated reactivate update failure");
      } finally {
        await close();
      }
    };

    // SQLite
    await runSuggestionIsolation(async () => {
      const adapter = new SQLiteAdapter(":memory:");
      await adapter.init();
      return { adapter, close: () => adapter.close() };
    });

    // Local D1 (workerd)
    await runSuggestionIsolation(async () => {
      await resetD1(proxy.env.DB);
      const adapter = new D1Adapter(proxy.env.DB);
      await adapter.init();
      return { adapter, close: async () => {} };
    });
  }, 30_000);
});
