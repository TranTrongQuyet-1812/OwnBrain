import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { createHttpApp } from "../src/server/http-app.js";
import { DASHBOARD_APP_JS } from "../src/web/app-script.js";
import { renderDashboardHtml } from "../src/web/html.js";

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

function bootDashboardVm(
  fetchImpl: (path: string, opts?: Record<string, unknown>) => Promise<unknown>,
  lang: "en" | "vi" = "vi",
) {
  const html = renderDashboardHtml({ isPublic: false, defaultLang: lang });
  const byId = new Map<string, MockElement>();
  const allElements: MockElement[] = [];

  // Extract every element with an id from rendered HTML so IDs stay 100% in sync with html.ts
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
    for (let i = 0; i < 30; i++) {
      await Promise.resolve();
    }
  };

  return {
    el: (id: string) => byId.get(id)!,
    getReloadCount: () => reloadCount,
    flush,
    runTimers: () => {
      while (scheduledTimers.length > 0) {
        scheduledTimers.shift()!();
      }
    },
  };
}

function mockResponse(status: number, body: unknown) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(body === null ? "" : JSON.stringify(body)),
  });
}

describe("P3-04 Web Dashboard (vanilla HTML/CSS/JS, strict CSP, XSS-safe rendering, bilingual, public banner)", () => {
  it("serves GET / with strict CSP (no unsafe-inline), security headers, a11y landmarks, theme/lang toggles, and separate CSS/JS/favicon assets", async () => {
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();

    try {
      const app = createHttpApp({
        adapter,
        isPublic: false,
        defaultLang: "vi",
      });

      const htmlRes = await app.fetch(new Request("https://brain.example.com/"));
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("Content-Type")).toMatch(/^text\/html/i);
      expect(htmlRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(htmlRes.headers.get("X-Frame-Options")).toBe("DENY");
      expect(htmlRes.headers.get("Cache-Control")).toBe("no-store");
      expect(htmlRes.headers.get("Referrer-Policy")).toBe("no-referrer");

      const csp = htmlRes.headers.get("Content-Security-Policy") ?? "";
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("style-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toContain("unsafe-inline");
      expect(csp).not.toContain("unsafe-eval");

      const html = await htmlRes.text();
      expect(html).toContain('href="/assets/app.css"');
      expect(html).toContain('src="/assets/app.js"');
      expect(html).toContain('data-public="false"');
      expect(html).toContain('data-default-lang="vi"');
      // Semantic a11y landmarks & live region
      expect(html).toContain("<main");
      expect(html).toContain('aria-live="polite"');
      // Non-public mode must NOT mark public warning banner as visible
      expect(html).toMatch(/id="public-banner"[^>]*hidden/);

      // Assets load with proper MIME types and security headers
      const cssRes = await app.fetch(
        new Request("https://brain.example.com/assets/app.css"),
      );
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get("Content-Type")).toMatch(/^text\/css/i);
      expect(cssRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
      const css = await cssRes.text();
      expect(css).toContain("prefers-reduced-motion");
      expect(css).toContain(":focus-visible");
      expect(css).toContain('[data-theme="dark"]');

      const jsRes = await app.fetch(
        new Request("https://brain.example.com/assets/app.js"),
      );
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("Content-Type")).toMatch(
        /^application\/javascript/i,
      );
      expect(jsRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
      const js = await jsRes.text();

      // Static XSS hygiene: client JS must NEVER use innerHTML, outerHTML, document.write, eval, or Function
      expect(js).not.toMatch(/\.innerHTML\s*=/);
      expect(js).not.toMatch(/\.outerHTML\s*=/);
      expect(js).not.toMatch(/insertAdjacentHTML/);
      expect(js).not.toMatch(/document\.write/);
      expect(js).not.toMatch(/\beval\s*\(/);
      expect(js).not.toMatch(/\bnew\s+Function\b/);

      // Must parse as valid JavaScript syntax
      expect(() => new Function(js)).not.toThrow();

      // Must support quick 2h / 4h / 24h temp token presets, export/import, bilingual VI+EN
      expect(js).toContain("2h");
      expect(js).toContain("4h");
      expect(js).toContain("24h");
      expect(js).toContain("/api/export");
      expect(js).toContain("/api/import");
      expect(js).toContain("/api/tokens");
      expect(js).toContain("/api/memories/search");

      const favRes = await app.fetch(
        new Request("https://brain.example.com/assets/favicon.svg"),
      );
      expect(favRes.status).toBe(200);
      expect(favRes.headers.get("Content-Type")).toMatch(/^image\/svg\+xml/i);
    } finally {
      await adapter.close();
    }
  });

  it("renders visible bilingual (Vietnamese + English) security warning banner and /api/config metadata when isPublic=true", async () => {
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();

    try {
      const app = createHttpApp({
        adapter,
        isPublic: true,
        defaultLang: "en",
      });

      const cfgRes = await app.fetch(
        new Request("https://brain.example.com/api/config"),
      );
      expect(cfgRes.status).toBe(200);
      const cfg = (await cfgRes.json()) as {
        public_mode: boolean;
        default_lang: string;
      };
      expect(cfg).toEqual({ public_mode: true, default_lang: "en" });

      const htmlRes = await app.fetch(new Request("https://brain.example.com/"));
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain('data-public="true"');
      expect(html).not.toMatch(/id="public-banner"[^>]*hidden/);
      // Public warning MUST contain both Vietnamese and English text right in the rendered page
      expect(html).toMatch(/CẢNH BÁO BẢO MẬT|chế độ công khai/i);
      expect(html).toMatch(/PUBLIC MODE|SECURITY WARNING/i);
    } finally {
      await adapter.close();
    }
  });

  it("P4-03 Item 3: wipes revealed raw token and reloads the page on logout", async () => {
    const adminSession = {
      authenticated: true,
      csrf_token: "csrf_1",
      token: { id: "tok_1", name: "admin", permissions: "admin", allowed_scenes: ["*"] },
    };
    const fakeRawToken = ["ob", "TempSecretTokenForLogoutCheck0123456789abcd"].join("_");
    const vmEnv = bootDashboardVm((path, opts) => {
      const method = String((opts?.method as string) ?? "GET").toUpperCase();
      if (path === "/api/auth/session") return mockResponse(200, adminSession);
      if (path === "/api/status") return mockResponse(200, { driver: "sqlite", total: 0, by_scene: {}, by_device: {} });
      if (path.startsWith("/api/memories")) return mockResponse(200, { items: [], total: 0 });
      if (path === "/api/tokens" && method === "POST") {
        return mockResponse(201, { token: fakeRawToken, record: { id: "tok_new", name: "lab", permissions: "read", allowed_scenes: ["General"] } });
      }
      if (path === "/api/tokens" && method === "GET") return mockResponse(200, { items: [] });
      if (path === "/api/auth/logout" && method === "POST") return mockResponse(200, { authenticated: false });
      return mockResponse(404, { error: "Not found" });
    });
    await vmEnv.flush();

    // Create token (reveals raw token) and click Logout WITHOUT clicking Dismiss
    vmEnv.el("tok-name").value = "lab-pc";
    vmEnv.el("tok-scenes").value = "General";
    vmEnv.el("tok-perm").value = "read";
    vmEnv.el("tok-hours").value = "4";
    vmEnv.el("token-form").dispatch("submit");
    await vmEnv.flush();
    expect(vmEnv.el("token-reveal-value").textContent).toBe(fakeRawToken);

    vmEnv.el("btn-logout").click();
    await vmEnv.flush();
    expect(vmEnv.el("token-reveal-value").textContent).toBe("");
    expect(vmEnv.getReloadCount()).toBe(1);
  });

  it("P4-03 Item 5: steps back one page when deleting the last item on page 2 leaves an empty page", async () => {
    const adminSession = {
      authenticated: true,
      csrf_token: "csrf_1",
      token: { id: "tok_1", name: "admin", permissions: "admin", allowed_scenes: ["*"] },
    };
    const makeItems = (n: number, startIdx: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `mem_${startIdx + i}`,
        content: `Memory #${startIdx + i}`,
        scene: "General",
        type: "fact",
        priority: 85,
        device: null,
        client: null,
        superseded_by: null,
        created_at: "2026-12-04T00:00:00.000Z",
        updated_at: "2026-12-04T00:00:00.000Z",
      }));

    let remaining = 21;
    const requestedUrls: string[] = [];
    const vmEnv = bootDashboardVm((path, opts) => {
      const method = String((opts?.method as string) ?? "GET").toUpperCase();
      requestedUrls.push(`${method} ${path}`);
      if (path === "/api/auth/session") return mockResponse(200, adminSession);
      if (path === "/api/status") return mockResponse(200, { driver: "sqlite", total: remaining, by_scene: { General: remaining }, by_device: {} });
      if (path.startsWith("/api/memories?")) {
        const u = new URL(`http://local${path}`);
        const offset = Number(u.searchParams.get("offset") ?? "0");
        const count = Math.max(0, Math.min(20, remaining - offset));
        return mockResponse(200, { items: makeItems(count, offset), total: remaining });
      }
      if (path.startsWith("/api/memories/") && method === "DELETE") {
        remaining = 20;
        return mockResponse(200, { deleted: true });
      }
      return mockResponse(404, { error: "Not found" });
    });
    await vmEnv.flush();

    // Go to page 2 (1 item: mem_20)
    vmEnv.el("btn-next-page").click();
    await vmEnv.flush();
    expect(vmEnv.el("memory-list").children).toHaveLength(1);

    // Delete the sole item on page 2 -> confirm
    const card = vmEnv.el("memory-list").children[0]!;
    const footer = card.children[2]!;
    const actions = footer.children[1]!;
    const deleteBtn = actions.children[1]!;
    deleteBtn.click();
    vmEnv.el("btn-confirm-ok").click();
    await vmEnv.flush();

    // Must automatically fall back to page 1 (offset=0) showing all 20 remaining memories
    expect(vmEnv.el("memory-list").children).toHaveLength(20);
    expect(vmEnv.el("memory-empty").hidden).toBe(true);
    expect(requestedUrls[requestedUrls.length - 1]).toContain("offset=0");
  });

  it("P4-03 Item 6: re-enables login button and shows localized network error when server is offline", async () => {
    const vmEnv = bootDashboardVm((path) => {
      if (path === "/api/auth/session") return mockResponse(401, { error: "Unauthorized" });
      if (path === "/api/auth/login") return Promise.reject(new TypeError("Failed to fetch"));
      return mockResponse(404, { error: "Not found" });
    }, "vi");
    await vmEnv.flush();

    vmEnv.el("login-token").value = "ob_offline_test_token";
    vmEnv.el("login-form").dispatch("submit");
    await vmEnv.flush();

    expect(vmEnv.el("btn-login-submit").disabled).toBe(false);
    expect(vmEnv.el("login-error").hidden).toBe(false);
    expect(vmEnv.el("login-error").textContent).toMatch(/không kết nối|máy chủ|server/i);
  });

  it("P4-03 Item 7: handles 401 session expiry centrally across all actions and preserves editor draft without reloading", async () => {
    const adminSession = {
      authenticated: true,
      csrf_token: "csrf_1",
      token: { id: "tok_1", name: "admin", permissions: "admin", allowed_scenes: ["*"] },
    };
    let expired = false;
    const vmEnv = bootDashboardVm((path, opts) => {
      const method = String((opts?.method as string) ?? "GET").toUpperCase();
      if (path === "/api/auth/session") return mockResponse(200, adminSession);
      if (path === "/api/auth/login" && method === "POST") {
        expired = false;
        return mockResponse(200, adminSession);
      }
      if (expired) return mockResponse(401, { error: "Unauthorized" });
      if (path === "/api/status") return mockResponse(200, { driver: "sqlite", total: 0, by_scene: {}, by_device: {} });
      if (path.startsWith("/api/memories")) return mockResponse(200, { items: [], total: 0 });
      return mockResponse(200, { ok: true });
    }, "en");
    await vmEnv.flush();

    // Case A: Unsaved draft in editor when 401 happens on Save
    vmEnv.el("btn-new-memory").click();
    vmEnv.el("edit-content").value = "Unsaved architecture draft text";
    vmEnv.el("edit-scene").value = "OwnBrain";
    expired = true;
    vmEnv.el("editor-form").dispatch("submit");
    await vmEnv.flush();

    // Must transition to login view WITHOUT reloading, and show session expired notice
    expect(vmEnv.el("login-view").hidden).toBe(false);
    expect(vmEnv.getReloadCount()).toBe(0);
    expect(vmEnv.el("login-error").hidden).toBe(false);
    expect(vmEnv.el("login-error").textContent).toMatch(/expired|sign in/i);

    // Sign back in -> editor reopens with exact unsaved draft intact!
    vmEnv.el("login-token").value = "ob_relogin_token";
    vmEnv.el("login-form").dispatch("submit");
    await vmEnv.flush();
    expect(vmEnv.el("editor-dialog").open).toBe(true);
    expect(vmEnv.el("edit-content").value).toBe("Unsaved architecture draft text");
    expect(vmEnv.el("edit-scene").value).toBe("OwnBrain");
    vmEnv.el("btn-editor-close").click();

    // Case B: Create token returning 401 transitions to login view cleanly
    expired = true;
    vmEnv.el("tok-name").value = "temp-phone";
    vmEnv.el("tok-scenes").value = "General";
    vmEnv.el("tok-perm").value = "read";
    vmEnv.el("tok-hours").value = "4";
    vmEnv.el("token-form").dispatch("submit");
    await vmEnv.flush();
    expect(vmEnv.el("login-view").hidden).toBe(false);
    expect(vmEnv.getReloadCount()).toBe(0);
  });

  it("P4-03 Item 7 (review): does NOT reopen editor draft when re-signing in with a read-only token", async () => {
    const adminSession = {
      authenticated: true,
      csrf_token: "csrf_1",
      token: { id: "tok_1", name: "admin", permissions: "admin", allowed_scenes: ["*"] },
    };
    const readOnlySession = {
      authenticated: true,
      csrf_token: "csrf_2",
      token: { id: "tok_ro", name: "viewer", permissions: "read", allowed_scenes: ["General"] },
    };
    let expired = false;
    const vmEnv = bootDashboardVm((path, opts) => {
      const method = String((opts?.method as string) ?? "GET").toUpperCase();
      if (path === "/api/auth/session") return mockResponse(200, adminSession);
      if (path === "/api/auth/login" && method === "POST") {
        expired = false;
        return mockResponse(200, readOnlySession);
      }
      if (expired) return mockResponse(401, { error: "Unauthorized" });
      if (path === "/api/status") return mockResponse(200, { driver: "sqlite", total: 0, by_scene: {}, by_device: {} });
      if (path.startsWith("/api/memories")) return mockResponse(200, { items: [], total: 0 });
      return mockResponse(200, { ok: true });
    }, "en");
    await vmEnv.flush();

    vmEnv.el("btn-new-memory").click();
    vmEnv.el("edit-content").value = "Draft from admin session";
    expired = true;
    vmEnv.el("editor-form").dispatch("submit");
    await vmEnv.flush();
    expect(vmEnv.el("login-view").hidden).toBe(false);

    // Sign back in with a read-only token -> editor dialog MUST stay closed
    vmEnv.el("login-token").value = "ob_readonly_relogin";
    vmEnv.el("login-form").dispatch("submit");
    await vmEnv.flush();
    expect(vmEnv.el("editor-dialog").open).toBe(false);
  });

  it("P4-03 Item 8: discards out-of-order stale search responses", async () => {
    const adminSession = {
      authenticated: true,
      csrf_token: "csrf_1",
      token: { id: "tok_1", name: "admin", permissions: "admin", allowed_scenes: ["*"] },
    };
    let resolveSlow!: (v: unknown) => void;
    let resolveFast!: (v: unknown) => void;

    const vmEnv = bootDashboardVm((path) => {
      if (path === "/api/auth/session") return mockResponse(200, adminSession);
      if (path === "/api/status") return mockResponse(200, { driver: "sqlite", total: 2, by_scene: { General: 2 }, by_device: {} });
      if (path.startsWith("/api/memories?")) return mockResponse(200, { items: [], total: 0 });
      if (path.includes("q=alpha")) {
        return new Promise((r) => { resolveSlow = r; });
      }
      if (path.includes("q=beta")) {
        return new Promise((r) => { resolveFast = r; });
      }
      return mockResponse(200, { items: [] });
    });
    await vmEnv.flush();

    // Fire search "alpha" first, then "beta"
    vmEnv.el("search-input").value = "alpha";
    vmEnv.el("search-form").dispatch("submit");
    vmEnv.el("search-input").value = "beta";
    vmEnv.el("search-form").dispatch("submit");

    // Resolve "beta" FIRST (newer), then resolve "alpha" SECOND (stale)
    resolveFast({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify({
        items: [{ id: "mem_beta", content: "Beta result", scene: "General", type: "fact", priority: 85, device: null, client: null, superseded_by: null, created_at: "2026-12-04T00:00:00.000Z", updated_at: "2026-12-04T00:00:00.000Z" }],
      })),
    });
    await vmEnv.flush();

    resolveSlow({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify({
        items: [{ id: "mem_alpha", content: "Stale alpha result", scene: "General", type: "fact", priority: 85, device: null, client: null, superseded_by: null, created_at: "2026-12-04T00:00:00.000Z", updated_at: "2026-12-04T00:00:00.000Z" }],
      })),
    });
    await vmEnv.flush();

    expect(vmEnv.el("memory-list").children).toHaveLength(1);
    expect(vmEnv.el("memory-list").children[0]!.children[1]!.textContent).toBe("Beta result");
  });
});
