import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { D1DatabaseLike, D1PreparedStatementLike } from "../src/adapters/d1.js";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { createDeviceToken } from "../src/core/index.js";
import { createHttpApp } from "../src/server/http-app.js";
import { InMemoryAuthRateLimiter } from "../src/server/rate-limit.js";
import {
  createWorkerHandler,
  type CloudflareRateLimitBinding,
  type WorkerEnv,
} from "../src/worker.js";

function createLocalD1Shim(): { db: D1DatabaseLike; close: () => void } {
  const sqlite = new DatabaseSync(":memory:");
  const makeStmt = (
    query: string,
    bound: unknown[] = [],
  ): D1PreparedStatementLike => ({
    bind(...values: unknown[]) {
      return makeStmt(query, values);
    },
    async first<T>() {
      const row = sqlite.prepare(query).get(...(bound as never[])) as T | undefined;
      return row ?? null;
    },
    async all<T>() {
      const stmt = sqlite.prepare(query);
      const upper = query.trimStart().toUpperCase();
      if (upper.startsWith("SELECT") || upper.includes("RETURNING")) {
        const rows = stmt.all(...(bound as never[])) as T[];
        return { results: rows, success: true };
      }
      const info = stmt.run(...(bound as never[]));
      return {
        results: [] as T[],
        success: true,
        meta: { changes: Number(info.changes) },
      };
    },
    async run() {
      const info = sqlite.prepare(query).run(...(bound as never[]));
      return {
        results: [],
        success: true,
        meta: { changes: Number(info.changes) },
      };
    },
  });

  return {
    db: {
      prepare: (query) => makeStmt(query),
      async batch(statements) {
        const out = [];
        for (const s of statements) {
          out.push(await s.all());
        }
        return out as never;
      },
    },
    close: () => sqlite.close(),
  };
}

function createMockCfRateLimiter(maxPerKey: number): CloudflareRateLimitBinding {
  const counts = new Map<string, number>();
  return {
    async limit({ key }) {
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return { success: next <= maxPerKey };
    },
  };
}

function extractCookiePair(setCookie: string | null): string {
  expect(setCookie).toBeTruthy();
  return setCookie!.split(";")[0]!;
}

describe("P3-05 Web & Public Security Verification (XSS, CSP, CSRF, Workers Rate-Limit)", () => {
  it("enforces strict CSP (zero unsafe-inline/unsafe-eval) and defensive headers across Web UI, assets, API, and 404 responses", async () => {
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();

    try {
      const app = createHttpApp({ adapter, isPublic: true, defaultLang: "vi" });
      for (const path of [
        "/",
        "/index.html",
        "/assets/app.css",
        "/assets/app.js",
        "/assets/favicon.svg",
        "/api/config",
        "/api/status",
        "/does-not-exist",
      ]) {
        const res = await app.fetch(new Request(`https://brain.example.com${path}`));
        const csp = res.headers.get("Content-Security-Policy") ?? "";
        expect(csp, `Missing CSP on ${path}`).toContain("default-src 'none'");
        expect(csp, `Missing frame-ancestors on ${path}`).toContain(
          "frame-ancestors 'none'",
        );
        expect(csp, `unsafe-inline forbidden on ${path}`).not.toContain(
          "unsafe-inline",
        );
        expect(csp, `unsafe-eval forbidden on ${path}`).not.toContain(
          "unsafe-eval",
        );
        expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
        expect(res.headers.get("X-Frame-Options")).toBe("DENY");
        expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
        expect(res.headers.get("Cache-Control")).toBe("no-store");
      }
    } finally {
      await adapter.close();
    }
  });

  it("stores XSS payloads verbatim in JSON API with application/json + nosniff and guarantees zero HTML/DOM injection sinks in dashboard JS", async () => {
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();
    const now = new Date("2026-12-04T10:00:00.000Z");

    try {
      const { token } = await createDeviceToken(
        adapter,
        { name: "xss-tester", allowed_scenes: ["*"], permissions: "admin" },
        { now },
      );
      const app = createHttpApp({ adapter, now: () => now });

      const xssPayloads = [
        '<script>alert("xss1")</script>',
        '<img src=x onerror="alert(2)">',
        '"><svg/onload=alert(3)>',
        "javascript:alert(4)",
      ];

      for (const payload of xssPayloads) {
        const res = await app.fetch(
          new Request("https://brain.example.com/api/memories", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              content: `Stored payload: ${payload}`,
              scene: "XssScene",
              type: "fact",
            }),
          }),
        );
        expect(res.status).toBe(201);
        expect(res.headers.get("Content-Type")).toMatch(/^application\/json/i);
        expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      }

      // Reflected query param in search & error responses must NEVER be served as text/html
      const reflectedRes = await app.fetch(
        new Request(
          "https://brain.example.com/api/memories/search?q=%3Cscript%3Ealert(1)%3C%2Fscript%3E&limit=%3Cimg%3E",
          { headers: { Authorization: `Bearer ${token}` } },
        ),
      );
      expect(reflectedRes.status).toBe(400);
      expect(reflectedRes.headers.get("Content-Type")).toMatch(
        /^application\/json/i,
      );
      expect(reflectedRes.headers.get("X-Content-Type-Options")).toBe("nosniff");

      // Dashboard HTML omits internal comments and non-GET form methods (all writes use fetch + X-CSRF-Token)
      const html = await (
        await app.fetch(new Request("https://brain.example.com/"))
      ).text();
      expect(html).not.toContain("<!--");
      expect(html).not.toMatch(/<form\b[^>]*\bmethod=/i);

      // Dashboard JS has zero DOM HTML injection sinks
      const js = await (
        await app.fetch(new Request("https://brain.example.com/assets/app.js"))
      ).text();
      expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new\s+Function/);
    } finally {
      await adapter.close();
    }
  });

  it("blocks CSRF attacks across ALL state-changing REST endpoints (missing/wrong X-CSRF-Token, cross-site Sec-Fetch-Site, foreign Origin, non-JSON login)", async () => {
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();
    const now = new Date("2026-12-04T10:00:00.000Z");

    try {
      const { token } = await createDeviceToken(
        adapter,
        { name: "csrf-admin", allowed_scenes: ["*"], permissions: "admin" },
        { now },
      );
      const app = createHttpApp({
        adapter,
        now: () => now,
        rateLimiter: new InMemoryAuthRateLimiter({ maxFailures: 50 }),
      });

      // Login requires application/json (prevents HTML <form> simple-request CSRF)
      const formLogin = await app.fetch(
        new Request("https://brain.example.com/api/auth/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Origin: "https://brain.example.com",
          },
          body: `token=${encodeURIComponent(token)}`,
        }),
      );
      expect(formLogin.status).toBe(415);

      // Valid login
      const loginRes = await app.fetch(
        new Request("https://brain.example.com/api/auth/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://brain.example.com",
          },
          body: JSON.stringify({ token }),
        }),
      );
      expect(loginRes.status).toBe(200);
      const cookie = extractCookiePair(loginRes.headers.get("Set-Cookie"));
      const { csrf_token: csrf } = (await loginRes.json()) as {
        csrf_token: string;
      };

      const stateChangingCalls: Array<[string, string, unknown]> = [
        ["POST", "/api/memories", { content: "x", scene: "General" }],
        ["PATCH", "/api/memories/mem_1", { priority: 90 }],
        ["DELETE", "/api/memories/mem_1", undefined],
        ["POST", "/api/memories/clear", { confirm: true }],
        ["POST", "/api/import", { memories: [{ content: "x", scene: "General" }] }],
        [
          "POST",
          "/api/tokens",
          {
            name: "evil",
            allowed_scenes: ["Work"],
            permissions: "read",
            expires_at: "2026-12-10T00:00:00.000Z",
          },
        ],
        ["DELETE", "/api/tokens/tok_1", undefined],
        ["POST", "/api/auth/logout", undefined],
      ];

      for (const [method, path, body] of stateChangingCalls) {
        // 1. Missing X-CSRF-Token -> 403
        const noCsrf = await app.fetch(
          new Request(`https://brain.example.com${path}`, {
            method,
            headers: {
              Origin: "https://brain.example.com",
              Cookie: cookie,
              ...(body ? { "Content-Type": "application/json" } : {}),
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
          }),
        );
        expect(noCsrf.status, `Missing CSRF on ${method} ${path}`).toBe(403);

        // 2. Wrong X-CSRF-Token -> 403
        const badCsrf = await app.fetch(
          new Request(`https://brain.example.com${path}`, {
            method,
            headers: {
              Origin: "https://brain.example.com",
              Cookie: cookie,
              "X-CSRF-Token": "0".repeat(64),
              ...(body ? { "Content-Type": "application/json" } : {}),
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
          }),
        );
        expect(badCsrf.status, `Wrong CSRF on ${method} ${path}`).toBe(403);

        // 3. Cross-site Sec-Fetch-Site -> 403 (even with valid CSRF!)
        const crossSite = await app.fetch(
          new Request(`https://brain.example.com${path}`, {
            method,
            headers: {
              Origin: "https://brain.example.com",
              "Sec-Fetch-Site": "cross-site",
              Cookie: cookie,
              "X-CSRF-Token": csrf,
              ...(body ? { "Content-Type": "application/json" } : {}),
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
          }),
        );
        expect(crossSite.status, `cross-site on ${method} ${path}`).toBe(403);

        // 4. Foreign Origin -> 403 (even with valid CSRF!)
        const evilOrigin = await app.fetch(
          new Request(`https://brain.example.com${path}`, {
            method,
            headers: {
              Origin: "https://evil.attacker.example",
              Cookie: cookie,
              "X-CSRF-Token": csrf,
              ...(body ? { "Content-Type": "application/json" } : {}),
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
          }),
        );
        expect(evilOrigin.status, `Foreign Origin on ${method} ${path}`).toBe(403);
      }
    } finally {
      await adapter.close();
    }
  });

  it("enforces Cloudflare Workers AUTH_RATE_LIMITER on BOTH /api/auth/login and /mcp and serves Web Dashboard with public warning in Workers", async () => {
    const shim = createLocalD1Shim();
    try {
      const worker = createWorkerHandler({ onPublicWarning: () => {} });
      const env: WorkerEnv = {
        DB: shim.db,
        AUTH_RATE_LIMITER: createMockCfRateLimiter(3),
        OWNBRAIN_PUBLIC: "true",
        OWNBRAIN_LANG: "vi",
      };

      // 1. Workers serves Web Dashboard at GET / with strict CSP and visible bilingual public banner
      const uiRes = await worker.fetch(
        new Request("https://ownbrain.workers.dev/"),
        env,
      );
      expect(uiRes.status).toBe(200);
      expect(uiRes.headers.get("Content-Security-Policy")).toContain(
        "script-src 'self'",
      );
      const html = await uiRes.text();
      expect(html).toContain('data-public="true"');
      expect(html).toContain("CẢNH BÁO BẢO MẬT");
      expect(html).toContain("SECURITY WARNING");

      // 2. Brute-forcing POST /api/auth/login from one IP hits 429 on 4th attempt
      const loginStatuses: number[] = [];
      for (let i = 0; i < 4; i++) {
        const res = await worker.fetch(
          new Request("https://ownbrain.workers.dev/api/auth/login", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: "https://ownbrain.workers.dev",
              "CF-Connecting-IP": "198.51.100.77",
            },
            body: JSON.stringify({ token: "ob_wrong_token_attempt" }),
          }),
          env,
        );
        loginStatuses.push(res.status);
      }
      expect(loginStatuses).toEqual([401, 401, 401, 429]);

      // 3. Same IP hitting /mcp with wrong token is ALSO rate-limited (shared Cloudflare binding)
      const mcpRes = await worker.fetch(
        new Request("https://ownbrain.workers.dev/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.77",
            Authorization: "Bearer ob_wrong_token_attempt",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
        env,
      );
      expect(mcpRes.status).toBe(429);
    } finally {
      shim.close();
    }
  });
});
