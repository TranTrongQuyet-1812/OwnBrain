import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { afterAll, describe, expect, it } from "vitest";
import { getPlatformProxy, type PlatformProxy } from "wrangler";
import { D1Adapter, type D1DatabaseLike } from "../src/adapters/d1.js";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import {
  checkSecret,
  computeSnapshotFingerprint,
  createDeviceToken,
  createLocalStdioAuthContext,
  forgetMemoryTool,
  importMemoryTool,
  listMemoriesTool,
  MemoryNotFoundError,
  rememberTool,
  updateMemoryTool,
  type AuthContext,
  type StorageAdapter,
} from "../src/core/index.js";
import { createHttpApp } from "../src/server/http-app.js";
import { SESSION_COOKIE_NAME, verifySessionCookie } from "../src/server/session.js";
import { DASHBOARD_APP_JS } from "../src/web/app-script.js";
import { renderDashboardHtml } from "../src/web/html.js";

interface IsolatedD1Env {
  DB: D1DatabaseLike;
}

const ALL_TABLES = [
  "merge_staging",
  "storage_meta",
  "restore_sessions",
  "web_sessions",
  "device_tokens",
  "memories_fts",
  "memories",
] as const;

async function resetD1(db: D1DatabaseLike): Promise<void> {
  const dropTriggers = [
    "DROP TRIGGER IF EXISTS memories_ai",
    "DROP TRIGGER IF EXISTS memories_ad",
    "DROP TRIGGER IF EXISTS memories_au",
    "DROP TRIGGER IF EXISTS memories_ver_ai",
    "DROP TRIGGER IF EXISTS memories_ver_au",
    "DROP TRIGGER IF EXISTS memories_ver_ad",
  ];
  for (const sql of dropTriggers) {
    await db.prepare(sql).run();
  }
  for (const table of ALL_TABLES) {
    await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  }
}

interface MockElement {
  tagName: string;
  id: string;
  className: string;
  textContent: string;
  value: string;
  hidden: boolean;
  disabled: boolean;
  checked: boolean;
  open: boolean;
  type: string;
  files: unknown[];
  children: MockElement[];
  attributes: Map<string, string>;
  listeners: Map<string, Array<(ev: unknown) => void>>;
  classList: {
    add: (cls: string) => void;
    remove: (cls: string) => void;
    contains: (cls: string) => boolean;
    toggle: (cls: string, force?: boolean) => void;
  };
  firstChild: MockElement | null;
  appendChild: (child: MockElement) => MockElement;
  removeChild: (child: MockElement) => MockElement;
  setAttribute: (name: string, val: string) => void;
  getAttribute: (name: string) => string | null;
  removeAttribute: (name: string) => void;
  addEventListener: (type: string, fn: (ev: unknown) => void) => void;
  dispatch: (type: string, extra?: Record<string, unknown>) => void;
  focus: () => void;
  click: () => void;
  showModal: () => void;
  close: () => void;
}

function createMockElement(tagName: string, id = ""): MockElement {
  const classes = new Set<string>();
  const attrs = new Map<string, string>();
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  const el: MockElement = {
    tagName: tagName.toUpperCase(),
    id,
    className: "",
    textContent: "",
    value: "",
    hidden: false,
    disabled: false,
    checked: false,
    open: false,
    type: "",
    files: [],
    children: [],
    attributes: attrs,
    listeners,
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (force) {
          classes.add(c);
        } else {
          classes.delete(c);
        }
      },
    },
    get firstChild() {
      return el.children[0] ?? null;
    },
    appendChild(child) {
      el.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = el.children.indexOf(child);
      if (idx >= 0) el.children.splice(idx, 1);
      return child;
    },
    setAttribute(name, val) {
      attrs.set(name, val);
    },
    getAttribute(name) {
      return attrs.get(name) ?? null;
    },
    removeAttribute(name) {
      attrs.delete(name);
    },
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    dispatch(type, extra = {}) {
      const list = listeners.get(type) ?? [];
      const ev = {
        preventDefault: () => {},
        currentTarget: el,
        target: el,
        ...extra,
      };
      for (const fn of list) {
        fn(ev);
      }
    },
    focus() {},
    click() {
      el.dispatch("click");
    },
    showModal() {
      el.open = true;
    },
    close() {
      el.open = false;
    },
  };
  return el;
}

function mockResponse(status: number, body: unknown) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

function bootDashboardVm(
  fetchImpl: (path: string, opts?: Record<string, unknown>) => Promise<unknown>,
  lang: "en" | "vi" = "en",
) {
  const html = renderDashboardHtml({ isPublic: false, defaultLang: lang });
  const byId = new Map<string, MockElement>();
  const allElements: MockElement[] = [];

  const tagRegex = /<([a-z0-9-]+)\b([^>]*)>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(html)) !== null) {
    const tag = match[1]!;
    const attrStr = match[2] ?? "";
    const idMatch = /\bid="([^"]+)"/.exec(attrStr);
    const classMatch = /\bclass="([^"]+)"/.exec(attrStr);
    const dataTabMatch = /\bdata-tab="([^"]+)"/.exec(attrStr);
    const dataPresetMatch = /\bdata-preset-hours="([^"]+)"/.exec(attrStr);
    const el = createMockElement(tag, idMatch?.[1] ?? "");
    if (classMatch?.[1]) {
      el.className = classMatch[1];
      for (const c of classMatch[1].split(/\s+/)) {
        if (c) el.classList.add(c);
      }
    }
    if (/\bhidden\b/.test(attrStr)) el.hidden = true;
    if (dataTabMatch?.[1]) el.setAttribute("data-tab", dataTabMatch[1]);
    if (dataPresetMatch?.[1]) el.setAttribute("data-preset-hours", dataPresetMatch[1]);
    if (el.id) byId.set(el.id, el);
    allElements.push(el);
  }

  const docEl = createMockElement("html");
  docEl.setAttribute("data-default-lang", lang);
  docEl.setAttribute("data-public", "false");
  const bodyEl = createMockElement("body");
  let reloadCount = 0;
  const store = new Map<string, string>();
  const scheduledTimers: Array<() => void> = [];

  const documentMock = {
    documentElement: docEl,
    body: bodyEl,
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => createMockElement(tag),
    querySelectorAll: (sel: string) => {
      if (sel === ".nav-tab") {
        return allElements.filter((e) => e.classList.contains("nav-tab"));
      }
      if (sel === ".preset-btn") {
        return allElements.filter((e) => e.classList.contains("preset-btn"));
      }
      return [];
    },
    addEventListener: (_type: string, fn: () => void) => {
      fn();
    },
  };

  const sandbox: Record<string, unknown> = {
    document: documentMock,
    window: {
      matchMedia: () => ({ matches: false }),
      location: {
        reload: () => {
          reloadCount++;
        },
      },
    },
    location: {
      reload: () => {
        reloadCount++;
      },
    },
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    },
    navigator: { clipboard: { writeText: () => Promise.resolve() } },
    fetch: fetchImpl,
    URL,
    URLSearchParams,
    Blob,
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Promise,
    encodeURIComponent,
    isNaN,
    setTimeout: (fn: () => void) => {
      scheduledTimers.push(fn);
      return scheduledTimers.length;
    },
    clearTimeout: () => {},
  };
  (sandbox.window as Record<string, unknown>).location = sandbox.location;
  vm.runInNewContext(DASHBOARD_APP_JS, sandbox);

  const flush = async () => {
    for (let i = 0; i < 40; i++) {
      await Promise.resolve();
    }
  };

  return {
    el: (id: string) => {
      const node = byId.get(id);
      if (!node) throw new Error(`Missing element #${id}`);
      return node;
    },
    flush,
    getReloadCount: () => reloadCount,
  };
}

describe("P4-07 — Scene TOCTOU permissions, Dashboard session isolation, Web session/login getTokenById + obs_ Secret Guard, Snapshot prototype-safe stats", () => {
  const tempDirs: string[] = [];
  let d1TempDir: string | undefined;
  let proxy: PlatformProxy<IsolatedD1Env> | undefined;

  function makeTempDir(prefix = "ownbrain-p407-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function ensureD1(): Promise<D1DatabaseLike> {
    if (!proxy) {
      d1TempDir = mkdtempSync(join(tmpdir(), "ownbrain-p407-d1-"));
      const configPath = join(d1TempDir, "wrangler.toml");
      writeFileSync(
        configPath,
        [
          'name = "ownbrain-p407-d1-test"',
          'compatibility_date = "2026-10-05"',
          "",
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "ownbrain-p407-d1"',
          'database_id = "00000000-0000-0000-0000-000000000020"',
          "",
        ].join("\n"),
        "utf8",
      );
      proxy = await getPlatformProxy<IsolatedD1Env>({
        configPath,
        persist: { path: join(d1TempDir, ".wrangler-state") },
        remoteBindings: false,
      });
    }
    return proxy.env.DB;
  }

  afterAll(async () => {
    if (proxy) {
      await proxy.dispose();
    }
    if (d1TempDir) {
      rmSync(d1TempDir, { recursive: true, force: true });
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  // ---------------------------------------------------------------------------
  // Item 1: Scene TOCTOU Permissions on SQLite & local D1
  // ---------------------------------------------------------------------------
  async function runSceneToctouSuite(
    createAdapter: () => Promise<{
      adapter: StorageAdapter;
      cleanup: () => Promise<void>;
    }>,
  ) {
    const { adapter, cleanup } = await createAdapter();
    try {
      const adminAuth = createLocalStdioAuthContext();
      const workTokenAuth: AuthContext = {
        tokenId: "tok_work_rw",
        name: "work-rw",
        allowedScenes: ["Work"],
        permissions: "read_write",
        isLocalStdio: false,
      };
      const fixedNow = () => new Date("2026-12-16T10:00:00.000Z");

      /**
       * Creates a proxy adapter that triggers `onAfterGet` immediately after the FIRST
       * matching `getMemoryById` read returns, simulating an admin moving the memory to
       * `"Private"` between the tool's permission read and its storage write.
       */
      function withPostReadRace(
        targetIdToIntercept: string,
        onAfterGet: () => Promise<void>,
      ): StorageAdapter {
        let fired = false;
        return new Proxy(adapter, {
          get(target, prop, receiver) {
            if (prop === "getMemoryById") {
              return async (id: string) => {
                const row = await target.getMemoryById(id);
                if (!fired && id === targetIdToIntercept) {
                  fired = true;
                  await onAfterGet();
                }
                return row;
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === "function" ? val.bind(target) : val;
          },
        });
      }

      // 1a. updateMemoryTool: source memory moved Work -> Private between read and write
      {
        const memA = await rememberTool(
          { adapter, auth: adminAuth, now: fixedNow },
          { content: "TOCTOU 1a initial content", scene: "Work", priority: 70 },
        );
        const raceAdapter = withPostReadRace(memA.id, async () => {
          await updateMemoryTool(
            { adapter, auth: adminAuth, now: fixedNow },
            { id: memA.id, scene: "Private" },
          );
        });

        let caught: unknown;
        try {
          await updateMemoryTool(
            { adapter: raceAdapter, auth: workTokenAuth, now: fixedNow },
            { id: memA.id, content: "TOCTOU 1a hijacked", priority: 99 },
          );
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(MemoryNotFoundError);
        const after = await adapter.getMemoryById(memA.id);
        expect(after?.scene).toBe("Private");
        expect(after?.content).toBe("TOCTOU 1a initial content");
        expect(after?.priority).toBe(70);
      }

      // 1b. updateMemoryTool: replacement (superseded_by) moved Work -> Private between read and write
      {
        const memOld = await rememberTool(
          { adapter, auth: adminAuth, now: fixedNow },
          { content: "TOCTOU 1b old work", scene: "Work", priority: 80 },
        );
        const memRep = await rememberTool(
          { adapter, auth: adminAuth, now: fixedNow },
          { content: "TOCTOU 1b replacement work", scene: "Work", priority: 90 },
        );
        const raceAdapter = withPostReadRace(memRep.id, async () => {
          await updateMemoryTool(
            { adapter, auth: adminAuth, now: fixedNow },
            { id: memRep.id, scene: "Private" },
          );
        });

        let caught: unknown;
        try {
          await updateMemoryTool(
            { adapter: raceAdapter, auth: workTokenAuth, now: fixedNow },
            { id: memOld.id, superseded_by: memRep.id },
          );
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(MemoryNotFoundError);
        expect((await adapter.getMemoryById(memOld.id))?.superseded_by).toBeNull();
        expect((await adapter.getMemoryById(memRep.id))?.scene).toBe("Private");
      }

      // 1c. forgetMemoryTool: target moved Work -> Private (MUST NOT delete OR relink incoming superseded_by!)
      {
        const memTarget = await rememberTool(
          { adapter, auth: adminAuth, now: fixedNow },
          { content: "TOCTOU 1c target work", scene: "Work", priority: 90 },
        );
        const memPrev = await rememberTool(
          { adapter, auth: adminAuth, now: fixedNow },
          {
            content: "TOCTOU 1c prev linked to target",
            scene: "Work",
            priority: 60,
          },
        );
        await updateMemoryTool(
          { adapter, auth: adminAuth, now: fixedNow },
          { id: memPrev.id, superseded_by: memTarget.id },
        );
        const raceAdapter = withPostReadRace(memTarget.id, async () => {
          await updateMemoryTool(
            { adapter, auth: adminAuth, now: fixedNow },
            { id: memTarget.id, scene: "Private" },
          );
        });

        let caught: unknown;
        try {
          await forgetMemoryTool(
            { adapter: raceAdapter, auth: workTokenAuth, now: fixedNow },
            { id: memTarget.id },
          );
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(MemoryNotFoundError);
        const stillThere = await adapter.getMemoryById(memTarget.id);
        expect(stillThere?.scene).toBe("Private");
        const prevAfter = await adapter.getMemoryById(memPrev.id);
        expect(prevAfter?.superseded_by).toBe(memTarget.id);
      }

      // 1d. rememberTool(supersedes): target moved Work -> Private between read and write
      {
        const memOld = await rememberTool(
          { adapter, auth: adminAuth, now: fixedNow },
          { content: "TOCTOU 1d old work", scene: "Work", priority: 75 },
        );
        const raceAdapter = withPostReadRace(memOld.id, async () => {
          await updateMemoryTool(
            { adapter, auth: adminAuth, now: fixedNow },
            { id: memOld.id, scene: "Private" },
          );
        });

        let caught: unknown;
        try {
          await rememberTool(
            { adapter: raceAdapter, auth: workTokenAuth, now: fixedNow },
            {
              content: "TOCTOU 1d orphan new memory",
              scene: "Work",
              supersedes: memOld.id,
            },
          );
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(MemoryNotFoundError);
        expect((await adapter.getMemoryById(memOld.id))?.superseded_by).toBeNull();
        const workList = await listMemoriesTool(
          { adapter, auth: workTokenAuth },
          { scene: "Work" },
        );
        expect(
          workList.items.some((m) => m.content === "TOCTOU 1d orphan new memory"),
        ).toBe(false);
      }

      // 1e. Authorized baseline still succeeds for Work token when records stay in Work
      {
        const ok1 = await rememberTool(
          { adapter, auth: workTokenAuth, now: fixedNow },
          { content: "Authorized work record 1", scene: "Work" },
        );
        const ok2 = await rememberTool(
          { adapter, auth: workTokenAuth, now: fixedNow },
          {
            content: "Authorized work record 2 superseding 1",
            scene: "Work",
            supersedes: ok1.id,
          },
        );
        await updateMemoryTool(
          { adapter, auth: workTokenAuth, now: fixedNow },
          { id: ok2.id, priority: 95 },
        );
        const del = await forgetMemoryTool(
          { adapter, auth: workTokenAuth, now: fixedNow },
          { id: ok2.id },
        );
        expect(del.deleted).toBe(true);
        expect((await adapter.getMemoryById(ok1.id))?.superseded_by).toBeNull();
      }
    } finally {
      await cleanup();
    }
  }

  it("Item 1 on SQLite: enforces scene permission atomically at write time for update, delete+relink, supersede, and remember(supersedes)", async () => {
    await runSceneToctouSuite(async () => {
      const dir = makeTempDir("ownbrain-p407-toctou-sqlite-");
      const adapter = new SQLiteAdapter(join(dir, "toctou.db"));
      await adapter.init();
      return { adapter, cleanup: () => adapter.close() };
    });
  });

  it("Item 1 on local D1 (workerd): enforces scene permission atomically at write time for update, delete+relink, supersede, and remember(supersedes)", async () => {
    const db = await ensureD1();
    await runSceneToctouSuite(async () => {
      await resetD1(db);
      const adapter = new D1Adapter(db);
      await adapter.init();
      return { adapter, cleanup: () => adapter.close() };
    });
  }, 30_000);

  // ---------------------------------------------------------------------------
  // Item 2: Dashboard Session Isolation (Simulated DOM + Fetch)
  // ---------------------------------------------------------------------------
  it("Item 2: isolates Dashboard pendingDraft, hidden inputs, DOM lists, and late async responses across session changes, logout, expiry, and read-only login", async () => {
    const adminA = {
      authenticated: true,
      csrf_token: "csrf_a",
      token: { id: "tok_admin_a", name: "admin-a", permissions: "admin", allowed_scenes: ["*"] },
    };
    const rwB = {
      authenticated: true,
      csrf_token: "csrf_b",
      token: { id: "tok_rw_b", name: "rw-b", permissions: "read_write", allowed_scenes: ["Work"] },
    };
    const roC = {
      authenticated: true,
      csrf_token: "csrf_c",
      token: { id: "tok_ro_c", name: "ro-c", permissions: "read", allowed_scenes: ["Work"] },
    };

    // Case 2a & 2b & 2c: Expiry -> different read_write OR read-only token discards pendingDraft & wipes hidden inputs; same token restores it!
    {
      let currentSession = adminA;
      let expired = false;
      const vmEnv = bootDashboardVm((path, opts) => {
        const method = String((opts?.method as string) ?? "GET").toUpperCase();
        if (path === "/api/auth/session") return mockResponse(200, adminA);
        if (path === "/api/auth/login" && method === "POST") {
          const body = JSON.parse(String(opts?.body ?? "{}")) as { token: string };
          expired = false;
          if (body.token === "tok_rw_b") currentSession = rwB;
          else if (body.token === "tok_ro_c") currentSession = roC;
          else currentSession = adminA;
          return mockResponse(200, currentSession);
        }
        if (expired) return mockResponse(401, { error: "Unauthorized" });
        if (path === "/api/status") return mockResponse(200, { driver: "sqlite", total: 0, by_scene: {}, by_device: {} });
        if (path.startsWith("/api/memories")) return mockResponse(200, { items: [], total: 0 });
        return mockResponse(200, { ok: true });
      });
      await vmEnv.flush();

      // Open editor as Admin A, type draft, hit 401
      vmEnv.el("btn-new-memory").click();
      vmEnv.el("edit-id").value = "mem_secret_draft";
      vmEnv.el("edit-content").value = "Admin private draft content";
      vmEnv.el("edit-scene").value = "Private";
      expired = true;
      vmEnv.el("editor-form").dispatch("submit");
      await vmEnv.flush();

      // Switch to DIFFERENT read_write token rwB -> draft MUST NOT restore & hidden inputs MUST be empty!
      vmEnv.el("login-token").value = "tok_rw_b";
      vmEnv.el("login-form").dispatch("submit");
      await vmEnv.flush();
      expect(vmEnv.el("editor-dialog").open).toBe(false);
      expect(vmEnv.el("edit-id").value).toBe("");
      expect(vmEnv.el("edit-content").value).toBe("");

      // Switch via expiry -> read-only roC -> hidden inputs MUST remain empty
      vmEnv.el("btn-new-memory").click();
      vmEnv.el("edit-content").value = "RW B draft content";
      expired = true;
      vmEnv.el("editor-form").dispatch("submit");
      await vmEnv.flush();
      vmEnv.el("login-token").value = "tok_ro_c";
      vmEnv.el("login-form").dispatch("submit");
      await vmEnv.flush();
      expect(vmEnv.el("editor-dialog").open).toBe(false);
      expect(vmEnv.el("edit-id").value).toBe("");
      expect(vmEnv.el("edit-content").value).toBe("");
    }

    // Case 2d & 2e: Logout clears DOM/filters/state AND late slow responses (or late 401) from session A are ignored after session B logs in!
    {
      let resolveSlowStatus!: (v: unknown) => void;
      let resolveSlowMemories!: (v: unknown) => void;
      let resolveSlowTokens!: (v: unknown) => void;
      let activeUser: "A" | "B" = "A";
      let authCheckCount = 0;

      const vmEnv = bootDashboardVm((path, opts) => {
        const method = String((opts?.method as string) ?? "GET").toUpperCase();
        if (path === "/api/auth/session") {
          authCheckCount++;
          return mockResponse(200, adminA);
        }
        if (path === "/api/auth/logout") {
          activeUser = "B";
          return mockResponse(200, { authenticated: false });
        }
        if (path === "/api/auth/login" && method === "POST") {
          activeUser = "B";
          return mockResponse(200, rwB);
        }
        if (activeUser === "A") {
          if (path === "/api/status") {
            return new Promise((r) => { resolveSlowStatus = r; });
          }
          if (path.startsWith("/api/memories")) {
            return new Promise((r) => { resolveSlowMemories = r; });
          }
          if (path === "/api/tokens") {
            return new Promise((r) => { resolveSlowTokens = r; });
          }
        }
        // Session B fast responses
        if (path === "/api/status") {
          return mockResponse(200, { driver: "sqlite", total: 1, by_scene: { Work: 1 }, by_device: {} });
        }
        if (path.startsWith("/api/memories")) {
          return mockResponse(200, {
            items: [{
              id: "mem_b1",
              content: "Session B work memory",
              scene: "Work",
              type: "fact",
              priority: 85,
              device: null,
              client: null,
              superseded_by: null,
              created_at: "2026-12-16T00:00:00.000Z",
              updated_at: "2026-12-16T00:00:00.000Z",
            }],
            total: 1,
          });
        }
        return mockResponse(200, { ok: true });
      });
      await vmEnv.flush();
      expect(authCheckCount).toBe(1);

      // Admin A opens tokens tab (starts slow /api/tokens) and sets filters
      vmEnv.el("search-input").value = "secret-admin-query";
      const tabTokens = vmEnv.el("nav-tab-tokens");
      tabTokens.click();

      // Admin A logs out -> DOM/filters MUST clear immediately BEFORE reload/relogin!
      vmEnv.el("btn-logout").click();
      expect(vmEnv.el("login-view").hidden).toBe(false);
      expect(vmEnv.el("search-input").value).toBe("");
      expect(vmEnv.el("memory-list").children).toHaveLength(0);
      expect(vmEnv.el("token-list").children).toHaveLength(0);

      // Session B signs in inside the same tab context
      vmEnv.el("login-token").value = "tok_rw_b";
      vmEnv.el("login-form").dispatch("submit");
      await vmEnv.flush();

      expect(vmEnv.el("app-view").hidden).toBe(false);
      expect(vmEnv.el("memory-list").children).toHaveLength(1);
      expect(vmEnv.el("memory-list").children[0]!.children[1]!.textContent).toBe("Session B work memory");

      // Now Session A's slow /api/status (Private stats!), slow /api/memories (Admin memory!),
      // and late 401 from /api/tokens finally arrive!
      resolveSlowStatus({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({ driver: "sqlite", total: 99, by_scene: { Private: 99 }, by_device: {} })),
      });
      resolveSlowMemories({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({
          items: [{
            id: "mem_a_leak",
            content: "STALE ADMIN MEMORY LEAK",
            scene: "Private",
            type: "decision",
            priority: 95,
            device: null,
            client: null,
            superseded_by: null,
            created_at: "2026-12-16T00:00:00.000Z",
            updated_at: "2026-12-16T00:00:00.000Z",
          }],
          total: 1,
        })),
      });
      resolveSlowTokens({
        ok: false,
        status: 401,
        text: () => Promise.resolve(JSON.stringify({ error: "Unauthorized" })),
      });
      await vmEnv.flush();

      // Session B MUST stay signed in, and DOM MUST contain ONLY Session B's data!
      expect(vmEnv.el("login-view").hidden).toBe(true);
      expect(vmEnv.el("app-view").hidden).toBe(false);
      expect(vmEnv.el("memory-list").children).toHaveLength(1);
      expect(vmEnv.el("memory-list").children[0]!.children[1]!.textContent).toBe("Session B work memory");
      expect(
        vmEnv.el("scene-list").children.some((li) =>
          li.children[0]?.children[0]?.textContent === "Private",
        ),
      ).toBe(false);
    }
  });

  // ---------------------------------------------------------------------------
  // Item 3: getTokenById (no listTokens full scan) + Secret Guard obs_ cookie
  // ---------------------------------------------------------------------------
  it("Item 3: uses O(1) getTokenById instead of listTokens().find() on login and session verify (SQLite & local D1) and blocks synthetic obs_ session cookies in Secret Guard", async () => {
    const auth = createLocalStdioAuthContext();
    const nowDate = new Date("2026-12-16T10:00:00.000Z");

    const runTokenLookupSuite = async (
      adapter: StorageAdapter,
      close: () => Promise<void>,
    ) => {
      try {
        await adapter.init();
        const adminTok = await createDeviceToken(
          adapter,
          {
            name: "admin-main",
            permissions: "admin",
            allowed_scenes: ["*"],
          },
          { now: nowDate },
        );
        const scopedTok = await createDeviceToken(
          adapter,
          {
            name: "scoped-rw",
            permissions: "read_write",
            allowed_scenes: ["Work"],
            expires_at: "2026-12-17T10:00:00.000Z",
          },
          { now: nowDate },
        );
        for (let i = 0; i < 25; i++) {
          await createDeviceToken(
            adapter,
            {
              name: `decoy-${i}`,
              permissions: "read",
              allowed_scenes: ["Work"],
              expires_at: "2026-12-17T10:00:00.000Z",
            },
            { now: nowDate },
          );
        }

        let listTokensCalls = 0;
        let getTokenByIdCalls = 0;
        const instrumented: StorageAdapter = new Proxy(adapter, {
          get(target, prop, receiver) {
            if (prop === "listTokens") {
              return async () => {
                listTokensCalls++;
                return target.listTokens();
              };
            }
            if (prop === "getTokenById") {
              return async (id: string) => {
                getTokenByIdCalls++;
                return target.getTokenById(id);
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === "function" ? val.bind(target) : val;
          },
        });

        const logs: string[] = [];
        const app = createHttpApp({
          adapter: instrumented,
          now: () => nowDate,
          onUnexpectedError: (l) => logs.push(l),
        });

        // 1. Login via POST /api/auth/login MUST NOT call listTokens(); must use getTokenById() once
        const loginRes = await app.request("http://localhost/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: adminTok.token }),
        });
        expect(loginRes.status).toBe(200);
        expect(listTokensCalls).toBe(0);
        expect(getTokenByIdCalls).toBe(1);
        const setCookie = loginRes.headers.get("set-cookie") ?? "";
        const cookieMatch = new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`).exec(setCookie);
        expect(cookieMatch).not.toBeNull();
        const rawCookie = cookieMatch![1]!;

        // 2. Session verify MUST NOT call listTokens(); must use getTokenById() once
        listTokensCalls = 0;
        getTokenByIdCalls = 0;
        const verified = await verifySessionCookie(instrumented, rawCookie, nowDate);
        expect(verified).not.toBeNull();
        expect(verified!.auth.permissions).toBe("admin");
        expect(listTokensCalls).toBe(0);
        expect(getTokenByIdCalls).toBe(1);

        // 3. Direct getTokenById contract checks (active, missing, expired, revoked)
        const loaded = await adapter.getTokenById(scopedTok.record.id);
        expect(loaded?.id).toBe(scopedTok.record.id);
        expect(loaded?.allowed_scenes).toEqual(["Work"]);
        expect(await adapter.getTokenById("tok_nonexistent")).toBeNull();

        await adapter.revokeToken(adminTok.record.id, "2026-12-16T10:05:00.000Z");
        expect(
          await verifySessionCookie(instrumented, rawCookie, new Date("2026-12-16T10:06:00.000Z")),
        ).toBeNull();
        expect(logs).toEqual([]);
      } finally {
        await close();
      }
    };

    const sqliteDir = makeTempDir("ownbrain-p407-tok-sqlite-");
    const sqliteAdapter = new SQLiteAdapter(join(sqliteDir, "tok.db"));
    await runTokenLookupSuite(sqliteAdapter, () => sqliteAdapter.close());

    const db = await ensureD1();
    await resetD1(db);
    const d1Adapter = new D1Adapter(db);
    await runTokenLookupSuite(d1Adapter, () => d1Adapter.close());

    // 4. Secret Guard: synthetic obs_ session cookie (43 base64url chars) MUST be blocked even standalone!
    const fakeSessionCookie = `obs_${"AbCdEf0123_-".repeat(3)}1234567`;
    expect(fakeSessionCookie).toHaveLength(4 + 43);

    const directVerdict = checkSecret(fakeSessionCookie);
    expect(directVerdict.allowed).toBe(false);
    if (!directVerdict.allowed) {
      expect(directVerdict.rule).toBe("ownbrain_session_cookie");
      expect(directVerdict.reason).not.toContain(fakeSessionCookie);
    }
    expect(checkSecret(`Cookie: ownbrain_session=${fakeSessionCookie}`).allowed).toBe(false);

    // Must block on remember, update, and import write paths
    const sgDir = makeTempDir("ownbrain-p407-sg-");
    const sgAdapter = new SQLiteAdapter(join(sgDir, "sg.db"));
    await sgAdapter.init();
    try {
      await expect(
        rememberTool(
          { adapter: sgAdapter, auth },
          { content: fakeSessionCookie, scene: "General" },
        ),
      ).rejects.toThrow();

      const okMem = await rememberTool(
        { adapter: sgAdapter, auth },
        { content: "Clean architectural note", scene: "General" },
      );
      await expect(
        updateMemoryTool(
          { adapter: sgAdapter, auth },
          { id: okMem.id, content: `Session=${fakeSessionCookie}` },
        ),
      ).rejects.toThrow();

      const imp = await importMemoryTool(
        { adapter: sgAdapter, auth },
        {
          memories: [
            {
              content: fakeSessionCookie,
              type: "fact",
              scene: "General",
              priority: 85,
            },
          ],
        },
      );
      expect(imp.blocked).toBe(1);
      expect(imp.imported).toBe(0);
    } finally {
      await sgAdapter.close();
    }

    // Benign normal prose & obs_ short strings MUST remain allowed
    expect(checkSecret("obs_123").allowed).toBe(true);
    expect(checkSecret("obs_studio_audio_filter").allowed).toBe(true);
    expect(checkSecret("We use the observer pattern with SQLite WAL mode.").allowed).toBe(true);
    expect(checkSecret(`prefixobs_${"A".repeat(43)}`).allowed).toBe(true);
  }, 30_000);

  // ---------------------------------------------------------------------------
  // Item 4: Snapshot Fingerprint prototype-hazard scene names
  // ---------------------------------------------------------------------------
  it("Item 4: computeSnapshotFingerprint handles 'constructor', '__proto__', and 'normal' scenes accurately with valid JSON and unchanged normal hashes", async () => {
    const hazardMemories = [
      {
        id: "m1",
        content: "Memory in constructor scene",
        type: "fact" as const,
        scene: "constructor",
        priority: 85,
        device: null,
        client: null,
        superseded_by: null,
        created_at: "2026-12-16T00:00:00.000Z",
        updated_at: "2026-12-16T00:00:00.000Z",
      },
      {
        id: "m2",
        content: "Memory in __proto__ scene",
        type: "fact" as const,
        scene: "__proto__",
        priority: 85,
        device: null,
        client: null,
        superseded_by: null,
        created_at: "2026-12-16T00:00:01.000Z",
        updated_at: "2026-12-16T00:00:01.000Z",
      },
      {
        id: "m3",
        content: "Memory in normal scene",
        type: "fact" as const,
        scene: "normal",
        priority: 85,
        device: null,
        client: null,
        superseded_by: null,
        created_at: "2026-12-16T00:00:02.000Z",
        updated_at: "2026-12-16T00:00:02.000Z",
      },
    ];

    const fp = await computeSnapshotFingerprint(hazardMemories);
    expect(fp.total).toBe(3);
    expect(fp.active).toBe(3);
    expect(Object.keys(fp.by_scene).sort()).toEqual([
      "__proto__",
      "constructor",
      "normal",
    ]);
    expect(fp.by_scene["constructor"]).toBe(1);
    expect(fp.by_scene["__proto__"]).toBe(1);
    expect(fp.by_scene["normal"]).toBe(1);
    const serialized = JSON.stringify(fp.by_scene);
    expect(serialized).toBe('{"__proto__":1,"constructor":1,"normal":1}');
    const jsonRoundTrip = JSON.parse(serialized) as Record<string, number>;
    expect(Object.keys(jsonRoundTrip).sort()).toEqual([
      "__proto__",
      "constructor",
      "normal",
    ]);
    expect(
      Object.getOwnPropertyDescriptor(jsonRoundTrip, "__proto__")?.value,
    ).toBe(1);
    expect(jsonRoundTrip.constructor).toBe(1);
    expect(jsonRoundTrip.normal).toBe(1);

    // Normal snapshot keeps identical deterministic fingerprint
    const normalFp = await computeSnapshotFingerprint([
      {
        id: "n1",
        content: "Use TypeScript strict mode",
        type: "decision",
        scene: "Work",
        priority: 85,
        device: null,
        client: null,
        superseded_by: null,
        created_at: "2026-12-16T01:00:00.000Z",
        updated_at: "2026-12-16T01:00:00.000Z",
      },
    ]);
    expect(normalFp.total).toBe(1);
    expect(normalFp.by_scene).toEqual({ Work: 1 });
    expect(normalFp.snapshot_hash).toMatch(/^[a-f0-9]{64}$/);
  });
});
