import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runInNewContext } from "node:vm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy, type PlatformProxy } from "wrangler";
import { D1Adapter, type D1DatabaseLike } from "../src/adapters/d1.js";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { runCli } from "../src/cli/index.js";
import {
  computeContentHash,
  createLocalStdioAuthContext,
  exportMemoryTool,
  importMemoryTool,
  listMemoriesTool,
  normalizeForSearch,
  rememberTool,
  updateMemoryTool,
  type StorageAdapter,
} from "../src/core/index.js";
import { DASHBOARD_APP_JS } from "../src/web/app-script.js";

interface LocalR5D1Env {
  DB: D1DatabaseLike;
}

let d1TempDir: string;
let proxy: PlatformProxy<LocalR5D1Env>;
const tempDirs: string[] = [];

function createTempDir(prefix = "ownbrain-r5-"): string {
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

describe("P4-04 Review Round 5 — Merge Q10.2, Merge Q10.1, Restore lowercase general, Dashboard conflict display", () => {
  beforeAll(async () => {
    d1TempDir = mkdtempSync(join(tmpdir(), "ownbrain-r5-d1-"));
    const configPath = join(d1TempDir, "wrangler.toml");
    writeFileSync(
      configPath,
      [
        'name = "ownbrain-r5-d1-test"',
        'compatibility_date = "2026-10-05"',
        "",
        "[[d1_databases]]",
        'binding = "DB"',
        'database_name = "ownbrain-r5-d1"',
        'database_id = "00000000-0000-0000-0000-000000000010"',
        "",
      ].join("\n"),
      "utf8",
    );
    proxy = await getPlatformProxy<LocalR5D1Env>({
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

  it("Blocker 1 (Q10.2): links A -> bDB into the same conflict component as file's B -> C (both orders, SQLite & local D1) while preserving clean D", async () => {
    const auth = createLocalStdioAuthContext();

    const runScenario = async (
      createAdapter: () => Promise<{ adapter: StorageAdapter; close: () => Promise<void> }>,
    ) => {
      for (const reversed of [false, true]) {
        const { adapter, close } = await createAdapter();
        try {
          // Seed active B in target store with real DB ID `bDB`
          const seededB = await rememberTool(
            { adapter, auth },
            { content: "Shared decision B in store", type: "decision", scene: "Work", priority: 85 },
          );
          const bDB = seededB.memory.id;

          const baseItems = [
            // A points directly to real DB ID `bDB` (not file's local id `b`)
            { id: "a", content: "Old decision A pointing to bDB", type: "decision" as const, scene: "Work", priority: 80, superseded_by: bDB },
            // B (matching Q3 of bDB) conflicts by claiming superseded_by C
            { id: "b", content: "Shared decision B in store", type: "decision" as const, scene: "Work", priority: 85, superseded_by: "c" },
            // C is replacement for B
            { id: "c", content: "New decision C replacing B", type: "decision" as const, scene: "Work", priority: 95, superseded_by: null },
            // D is completely independent -> MUST be imported!
            { id: "d", content: "Independent clean fact D", type: "fact" as const, scene: "Work", priority: 75, superseded_by: null },
          ];
          const memories = reversed ? [...baseItems].reverse() : baseItems;

          const res = await importMemoryTool({ adapter, auth }, { version: 1, memories });

          expect(res.total).toBe(4);
          expect(res.imported).toBe(1); // ONLY D!
          expect(res.skipped).toBe(0);
          expect(res.conflicted).toBe(3); // A, B, AND C all skipped together!
          expect(res.blocked).toBe(0);
          expect(res.conflict_groups).toHaveLength(1);
          expect(res.conflict_groups[0]!.group_size).toBe(3);

          const allAfter = await listMemoriesTool(
            { adapter, auth },
            { include_superseded: true, limit: 20 },
          );
          expect(allAfter.total).toBe(2); // original B + clean D only
          expect(allAfter.items.some((m) => m.content === "Old decision A pointing to bDB")).toBe(false);
          expect(allAfter.items.some((m) => m.content === "New decision C replacing B")).toBe(false);
          expect(allAfter.items.some((m) => m.content === "Independent clean fact D")).toBe(true);
          expect(allAfter.items.find((m) => m.id === bDB)?.superseded_by).toBeNull();

          // Also verify clean case: if B is NOT conflicted (file says B active, A -> bDB), A IS imported pointing to bDB!
          const cleanRes = await importMemoryTool(
            { adapter, auth },
            {
              version: 1,
              memories: [
                { id: "a_clean", content: "Clean old A pointing to bDB", type: "decision", scene: "Work", priority: 80, superseded_by: bDB },
                { id: "b_clean", content: "Shared decision B in store", type: "decision", scene: "Work", priority: 85, superseded_by: null },
              ],
            },
          );
          expect(cleanRes.imported).toBe(1);
          expect(cleanRes.skipped).toBe(1);
          expect(cleanRes.conflicted).toBe(0);
          const allAfterClean = await listMemoriesTool(
            { adapter, auth },
            { include_superseded: true, limit: 20 },
          );
          const rowA = allAfterClean.items.find((m) => m.content === "Clean old A pointing to bDB");
          expect(rowA?.superseded_by).toBe(bDB);
        } finally {
          await close();
        }
      }
    };

    // SQLite
    await runScenario(async () => {
      const adapter = new SQLiteAdapter(":memory:");
      await adapter.init();
      return { adapter, close: () => adapter.close() };
    });

    // Local D1 (workerd)
    await runScenario(async () => {
      await resetD1(proxy.env.DB);
      const adapter = new D1Adapter(proxy.env.DB);
      await adapter.init();
      return { adapter, close: async () => {} };
    });
  }, 30_000);

  it("Blocker 2 (Q10.1): preserves superseded_by links to existing superseded DB records on scene re-import AND when importing new A -> B -> C (SQLite & local D1)", async () => {
    const auth = createLocalStdioAuthContext();

    const runScenario = async (
      createAdapter: () => Promise<{ adapter: StorageAdapter; close: () => Promise<void> }>,
    ) => {
      // Case 2A: A (Test) -> B (Plan) -> C (Other). Export ONLY Test, re-import into same untouched DB -> skipped=1, conflicted=0!
      {
        const { adapter, close } = await createAdapter();
        try {
          const mA = await rememberTool(
            { adapter, auth },
            { content: "Step A in Test", type: "decision", scene: "Test", priority: 80 },
          );
          const mB = await rememberTool(
            { adapter, auth },
            { content: "Step B in Plan", type: "decision", scene: "Plan", priority: 85, supersedes: mA.memory.id },
          );
          await rememberTool(
            { adapter, auth },
            { content: "Step C in Other", type: "decision", scene: "Other", priority: 95, supersedes: mB.memory.id },
          );

          const testExport = await exportMemoryTool(
            { adapter, auth },
            { format: "json", scene: "Test" },
          );
          const parsedTestExport = JSON.parse(testExport.content);
          expect(parsedTestExport.memories).toHaveLength(1);
          expect(parsedTestExport.memories[0].superseded_by).toBe(mB.memory.id);

          const reimport = await importMemoryTool({ adapter, auth }, parsedTestExport);
          expect(reimport.total).toBe(1);
          expect(reimport.imported).toBe(0);
          expect(reimport.skipped).toBe(1);
          expect(reimport.conflicted).toBe(0);
          expect(reimport.conflict_groups).toHaveLength(0);
        } finally {
          await close();
        }
      }

      // Case 2B: Store has B -> C only. Import new A pointing to real DB ID of B -> A is imported superseded by B (A -> B -> C, only C active)!
      {
        const { adapter, close } = await createAdapter();
        try {
          const mB = await rememberTool(
            { adapter, auth },
            { content: "History node B", type: "decision", scene: "Plan", priority: 85 },
          );
          const mC = await rememberTool(
            { adapter, auth },
            { content: "Active head C", type: "decision", scene: "Other", priority: 95, supersedes: mB.memory.id },
          );

          const imp = await importMemoryTool(
            { adapter, auth },
            {
              version: 1,
              memories: [
                {
                  id: "src_new_a",
                  content: "Historical node A preceding B",
                  type: "decision",
                  scene: "Test",
                  priority: 80,
                  superseded_by: mB.memory.id,
                },
              ],
            },
          );
          expect(imp.total).toBe(1);
          expect(imp.imported).toBe(1);
          expect(imp.skipped).toBe(0);
          expect(imp.conflicted).toBe(0);

          const activeOnly = await listMemoriesTool({ adapter, auth }, { include_superseded: false, limit: 20 });
          expect(activeOnly.total).toBe(1);
          expect(activeOnly.items[0]!.id).toBe(mC.memory.id);

          const allRows = await listMemoriesTool({ adapter, auth }, { include_superseded: true, limit: 20 });
          expect(allRows.total).toBe(3);
          const rowA = allRows.items.find((m) => m.content === "Historical node A preceding B")!;
          const rowB = allRows.items.find((m) => m.id === mB.memory.id)!;
          const rowC = allRows.items.find((m) => m.id === mC.memory.id)!;
          expect(rowA.superseded_by).toBe(rowB.id);
          expect(rowB.superseded_by).toBe(rowC.id);
          expect(rowC.superseded_by).toBeNull();
        } finally {
          await close();
        }
      }
    };

    // SQLite
    await runScenario(async () => {
      const adapter = new SQLiteAdapter(":memory:");
      await adapter.init();
      return { adapter, close: () => adapter.close() };
    });

    // Local D1 (workerd)
    await runScenario(async () => {
      await resetD1(proxy.env.DB);
      const adapter = new D1Adapter(proxy.env.DB);
      await adapter.init();
      return { adapter, close: async () => {} };
    });
  }, 30_000);

  it("Blocker 3 (OB-08 / Q11): unlocks Restore from legacy lowercase `general` source when unchanged, while still blocking content edits with same item count", async () => {
    const dir = createTempDir();
    const sourceDbPath = join(dir, "legacy-general.db");
    const targetDb1 = join(dir, "dst-unchanged.db");
    const targetDb2 = join(dir, "dst-changed.db");
    const exportFile = join(dir, "export-general.json");

    // Create a valid current-schema SQLite DB containing a legacy lowercase `general` row
    const initAdapter = new SQLiteAdapter(sourceDbPath);
    await initAdapter.init();
    await initAdapter.close();

    const content = "User prefers concise replies";
    const hash = await computeContentHash(content);
    const rawDb = new DatabaseSync(sourceDbPath);
    rawDb
      .prepare(
        `INSERT INTO memories (
          id, content, type, scene, scene_key, priority, device, client,
          content_normalized, content_hash, superseded_by, created_at, updated_at
        ) VALUES (?, ?, 'persona', 'general', 'general', 90, 'pc', 'cli', ?, ?, NULL, '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z')`,
      )
      .run("mem_legacy_gen", content, normalizeForSearch(content), hash);
    rawDb.close();

    // Step 1: Export from legacy lowercase `general` source
    const expCap = makeCliCapture();
    expect(
      await runCli(["export", "--db", sourceDbPath, "--out", exportFile], {
        io: expCap.io,
      }),
    ).toBe(0);

    // Step 2: Restore immediately into empty target with --source-db -> MUST SUCCEED (exit 0) and unlock!
    const res1Cap = makeCliCapture();
    const res1Code = await runCli(
      ["restore", exportFile, "--db", targetDb1, "--source-db", sourceDbPath],
      { io: res1Cap.io },
    );
    expect(res1Code).toBe(0);
    expect(res1Cap.stdout).toContain("verified unchanged");

    // Step 3: Edit content in-place on source (same 1 row!) -> MUST STILL BLOCK (exit 2, locked)!
    const srcAdapter = new SQLiteAdapter(sourceDbPath);
    await srcAdapter.init();
    try {
      await updateMemoryTool(
        { adapter: srcAdapter, auth: createLocalStdioAuthContext() },
        { id: "mem_legacy_gen", content: "User prefers  CONCISE  replies" },
      );
    } finally {
      await srcAdapter.close();
    }

    const res2Cap = makeCliCapture();
    const res2Code = await runCli(
      ["restore", exportFile, "--db", targetDb2, "--source-db", sourceDbPath],
      { io: res2Cap.io },
    );
    expect(res2Code).toBe(2);
    expect(res2Cap.stderr).toContain("LOCKED");
  });

  it("Should-Fix (Q10.3): Dashboard import result renders conflicted count and conflict_groups (indices + localized reasons) in EN & VI with zero memory content", async () => {
    // Verify static guarantees: no innerHTML / DOM sinks introduced
    expect(DASHBOARD_APP_JS).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|eval\(/);

    // Execute the dashboard's import summary + conflict rendering in a minimal sandboxed DOM
    const makeNode = (tag: string) => {
      const node: {
        tagName: string;
        className: string;
        textContent: string;
        hidden: boolean;
        children: Array<typeof node>;
        firstChild: typeof node | null;
        focus: () => void;
        addEventListener: () => void;
        setAttribute: () => void;
        appendChild: (c: typeof node) => typeof node;
        removeChild: (c: typeof node) => typeof node;
      } = {
        tagName: tag.toUpperCase(),
        className: "",
        textContent: "",
        hidden: false,
        children: [],
        get firstChild() {
          return this.children[0] ?? null;
        },
        focus() {},
        addEventListener() {},
        setAttribute() {},
        appendChild(c) {
          this.children.push(c);
          return c;
        },
        removeChild(c) {
          const i = this.children.indexOf(c);
          if (i >= 0) this.children.splice(i, 1);
          return c;
        },
      };
      return node;
    };

    const fakeResponse = {
      total: 2,
      imported: 0,
      skipped: 0,
      conflicted: 2,
      blocked: 0,
      blocked_items: [],
      conflict_groups: [
        {
          group_id: "grp_1",
          group_size: 2,
          skipped_source_indices: [0, 1],
          skipped_source_ids: ["src_a", "src_b"],
          conflicting_items: [
            {
              source_index: 0,
              source_id: "src_a",
              target_id: "mem_db_a",
              scene: "Work",
              reason: "target_active_import_superseded",
              target_superseded_by: null,
              import_superseded_by: "src_b",
            },
          ],
        },
      ],
    };

    for (const lang of ["en", "vi"] as const) {
      let importChangeHandler: ((ev: unknown) => void) | null = null;
      const resultBox = makeNode("div");
      const elements = new Map<string, ReturnType<typeof makeNode> & { addEventListener?: (t: string, fn: (ev: unknown) => void) => void; setAttribute?: () => void; getAttribute?: (k: string) => string | null; value?: string; checked?: boolean; classList?: { add: () => void; remove: () => void; toggle: () => void } }>();

      const getEl = (id: string) => {
        if (id === "import-result") return resultBox;
        let el = elements.get(id);
        if (!el) {
          el = Object.assign(makeNode("div"), {
            value: "",
            checked: false,
            setAttribute: () => {},
            getAttribute: (k: string) => (k === "data-default-lang" ? lang : null),
            classList: { add: () => {}, remove: () => {}, toggle: () => {} },
            addEventListener: (evType: string, fn: (ev: unknown) => void) => {
              if (id === "import-file" && evType === "change") {
                importChangeHandler = fn;
              }
            },
          });
          elements.set(id, el);
        }
        return el;
      };

      const sandbox = {
        document: {
          documentElement: {
            lang,
            getAttribute: (k: string) => (k === "data-default-lang" ? lang : null),
            setAttribute: () => {},
          },
          getElementById: getEl,
          createElement: makeNode,
          querySelectorAll: () => [],
          addEventListener: () => {},
        },
        window: { addEventListener: () => {} },
        navigator: { language: lang },
        localStorage: { getItem: () => lang, setItem: () => {} },
        URLSearchParams,
        setTimeout: () => 1,
        clearTimeout: () => {},
        fetch: async (url: string) => ({
          ok: true,
          status: 200,
          text: async () =>
            url === "/api/import"
              ? JSON.stringify(fakeResponse)
              : JSON.stringify({ authenticated: false }),
        }),
      };

      runInNewContext(DASHBOARD_APP_JS, sandbox);
      expect(importChangeHandler).not.toBeNull();

      // Trigger file import change with fake JSON file
      importChangeHandler!({
        target: {
          files: [
            {
              text: async () => JSON.stringify({ version: 1, memories: [] }),
            },
          ],
        },
      });

      // Flush async promise chain for this language
      await new Promise<void>((resolve, reject) => {
        globalThis.setTimeout(() => {
          try {
            const allText = resultBox.children.map((c) => c.textContent).join("\n");
            expect(allText).toContain("2");
            expect(allText).toContain("grp_1");
            expect(allText).toContain("#0");
            expect(allText).toContain("Work");
            if (lang === "en") {
              expect(allText).toMatch(/Conflicted:\s*2/i);
            } else {
              expect(allText).toMatch(/Xung đột:\s*2/i);
            }
            resolve();
          } catch (err) {
            reject(err);
          }
        }, 30);
      });
    }
  });
});
