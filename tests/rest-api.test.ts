import { describe, expect, it } from "vitest";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import {
  createDeviceToken,
  createLocalStdioAuthContext,
  hashToken,
  rememberTool,
} from "../src/core/index.js";
import { createHttpApp } from "../src/server/http-app.js";
import { InMemoryAuthRateLimiter } from "../src/server/rate-limit.js";

function extractCookiePair(setCookieHeader: string | null): string {
  expect(setCookieHeader).not.toBeNull();
  return setCookieHeader!.split(";")[0]!.trim();
}

describe("P3-03 REST API for Web UI (Q6 cookie sessions, CSRF, rate-limit, RBAC & scene isolation)", () => {
  it("enforces Q6 login rate-limit, HttpOnly+Secure+SameSite=Strict short cookie, instant kill on token revoke, expiry, and CSRF protection", async () => {
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();
    let currentMs = Date.parse("2026-12-04T10:00:00.000Z");
    const now = () => new Date(currentMs);

    try {
      const { token: adminToken, record: adminRecord } =
        await createDeviceToken(
          adapter,
          {
            name: "web-admin",
            allowed_scenes: ["*"],
            permissions: "admin",
          },
          { now: now() },
        );
      const adminHash = await hashToken(adminToken);

      const rateLimiter = new InMemoryAuthRateLimiter({
        maxFailures: 2,
        windowMs: 60_000,
      });
      const app = createHttpApp({
        adapter,
        now,
        rateLimiter,
        getClientKey: (c) => c.req.header("x-test-ip") ?? "10.0.0.1",
      });

      // 1. Failed login attempts return 401 and trigger 429 rate-limit on the 3rd attempt
      const loginBad = () =>
        app.fetch(
          new Request("https://brain.example.com/api/auth/login", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-test-ip": "198.51.100.5",
            },
            body: JSON.stringify({ token: "ob_wrong_admin_token" }),
          }),
        );
      expect((await loginBad()).status).toBe(401);
      expect((await loginBad()).status).toBe(401);
      const limitedRes = await loginBad();
      expect(limitedRes.status).toBe(429);
      expect(limitedRes.headers.get("Retry-After")).toBeTruthy();

      // 2. Valid admin login succeeds even from the same IP and issues Q6 cookie
      const loginRes = await app.fetch(
        new Request("https://brain.example.com/api/auth/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://brain.example.com",
            "x-test-ip": "198.51.100.5",
          },
          body: JSON.stringify({ token: adminToken }),
        }),
      );
      expect(loginRes.status).toBe(200);
      expect(loginRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(loginRes.headers.get("Cache-Control")).toBe("no-store");
      expect(loginRes.headers.get("X-Frame-Options")).toBe("DENY");

      const setCookie = loginRes.headers.get("Set-Cookie");
      expect(setCookie).not.toBeNull();
      expect(setCookie).toContain("ownbrain_session=");
      expect(setCookie).toMatch(/HttpOnly/i);
      expect(setCookie).toMatch(/Secure/i);
      expect(setCookie).toMatch(/SameSite=Strict/i);
      expect(setCookie).toMatch(/Path=\/api/i);
      // Cookie MUST NEVER contain the raw token or token_hash
      expect(setCookie).not.toContain(adminToken);
      expect(setCookie).not.toContain(adminHash);

      const loginBody = (await loginRes.json()) as {
        authenticated: boolean;
        csrf_token: string;
        expires_at: string;
        token: {
          id: string;
          name: string;
          permissions: string;
          allowed_scenes: string[];
        };
      };
      expect(loginBody.authenticated).toBe(true);
      expect(loginBody.csrf_token.length).toBeGreaterThanOrEqual(32);
      expect(loginBody.token.id).toBe(adminRecord.id);
      expect(loginBody.token.permissions).toBe("admin");
      expect(JSON.stringify(loginBody)).not.toContain(adminToken);
      expect(JSON.stringify(loginBody)).not.toContain(adminHash);

      const cookiePair = extractCookiePair(setCookie);

      // 3. GET /api/auth/session works with cookie
      const sessionRes = await app.fetch(
        new Request("https://brain.example.com/api/auth/session", {
          headers: { Cookie: cookiePair },
        }),
      );
      expect(sessionRes.status).toBe(200);
      const sessionJson = (await sessionRes.json()) as {
        authenticated: boolean;
        auth_type: string;
      };
      expect(sessionJson.authenticated).toBe(true);
      expect(sessionJson.auth_type).toBe("cookie");

      // 4. CSRF protection on cookie-authenticated mutations:
      //    a) Missing X-CSRF-Token -> 403
      const noCsrf = await app.fetch(
        new Request("https://brain.example.com/api/memories", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://brain.example.com",
            Cookie: cookiePair,
          },
          body: JSON.stringify({ content: "Blocked without CSRF", scene: "OwnBrain" }),
        }),
      );
      expect(noCsrf.status).toBe(403);

      //    b) Wrong X-CSRF-Token -> 403
      const badCsrf = await app.fetch(
        new Request("https://brain.example.com/api/memories", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://brain.example.com",
            Cookie: cookiePair,
            "X-CSRF-Token": "00000000000000000000000000000000",
          },
          body: JSON.stringify({ content: "Blocked bad CSRF", scene: "OwnBrain" }),
        }),
      );
      expect(badCsrf.status).toBe(403);

      //    c) Cross-site Sec-Fetch-Site even with valid CSRF token -> 403
      const crossSite = await app.fetch(
        new Request("https://brain.example.com/api/memories", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://brain.example.com",
            "Sec-Fetch-Site": "cross-site",
            Cookie: cookiePair,
            "X-CSRF-Token": loginBody.csrf_token,
          },
          body: JSON.stringify({ content: "Blocked cross-site", scene: "OwnBrain" }),
        }),
      );
      expect(crossSite.status).toBe(403);

      //    d) Cross-origin Origin header -> 403
      const evilOrigin = await app.fetch(
        new Request("https://brain.example.com/api/memories", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://evil.example.net",
            Cookie: cookiePair,
            "X-CSRF-Token": loginBody.csrf_token,
          },
          body: JSON.stringify({ content: "Blocked evil origin", scene: "OwnBrain" }),
        }),
      );
      expect(evilOrigin.status).toBe(403);

      //    e) Valid cookie + valid CSRF + same-origin succeeds (201)
      const okWrite = await app.fetch(
        new Request("https://brain.example.com/api/memories", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://brain.example.com",
            Cookie: cookiePair,
            "X-CSRF-Token": loginBody.csrf_token,
          },
          body: JSON.stringify({
            content: "Ghi bằng phiên cookie có CSRF hợp lệ",
            scene: "OwnBrain",
          }),
        }),
      );
      expect(okWrite.status).toBe(201);

      // 5. Token in URL query string MUST be rejected on /api/*
      const urlTok = await app.fetch(
        new Request(
          `https://brain.example.com/api/status?token=${encodeURIComponent(adminToken)}`,
        ),
      );
      expect(urlTok.status).toBe(401);

      // 6. Session expires after short TTL (default 1h)
      currentMs += 3_601_000;
      const expiredSession = await app.fetch(
        new Request("https://brain.example.com/api/status", {
          headers: { Cookie: cookiePair },
        }),
      );
      expect(expiredSession.status).toBe(401);

      // 7. Re-login and revoke backing token -> active cookie dies IMMEDIATELY!
      const loginRes2 = await app.fetch(
        new Request("https://brain.example.com/api/auth/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://brain.example.com",
          },
          body: JSON.stringify({ token: adminToken }),
        }),
      );
      expect(loginRes2.status).toBe(200);
      const cookiePair2 = extractCookiePair(loginRes2.headers.get("Set-Cookie"));
      const { csrf_token: csrf2 } = (await loginRes2.json()) as {
        csrf_token: string;
      };

      expect(
        (
          await app.fetch(
            new Request("https://brain.example.com/api/status", {
              headers: { Cookie: cookiePair2 },
            }),
          )
        ).status,
      ).toBe(200);

      // Revoke the admin token itself via DELETE /api/tokens/:id
      const revokeSelf = await app.fetch(
        new Request(`https://brain.example.com/api/tokens/${adminRecord.id}`, {
          method: "DELETE",
          headers: {
            Origin: "https://brain.example.com",
            Cookie: cookiePair2,
            "X-CSRF-Token": csrf2,
          },
        }),
      );
      expect(revokeSelf.status).toBe(200);

      // Immediately after revocation, the previously valid cookie MUST return 401!
      const afterRevoke = await app.fetch(
        new Request("https://brain.example.com/api/status", {
          headers: { Cookie: cookiePair2 },
        }),
      );
      expect(afterRevoke.status).toBe(401);

      // 8. Logout clears cookie cleanly
      const logoutRes = await app.fetch(
        new Request("https://brain.example.com/api/auth/logout", {
          method: "POST",
          headers: { Origin: "https://brain.example.com" },
        }),
      );
      expect(logoutRes.status).toBe(200);
      expect(logoutRes.headers.get("Set-Cookie")).toMatch(/Max-Age=0/i);
    } finally {
      await adapter.close();
    }
  });

  it("enforces core permissions and strict scene isolation across EVERY REST endpoint (timeline, search, CRUD, persona, status, export, import, clear, tokens)", async () => {
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();
    const now = new Date("2026-12-04T10:00:00.000Z");

    try {
      const stdioCtx = {
        adapter,
        auth: createLocalStdioAuthContext(),
        now: () => now,
      };
      const workMem = await rememberTool(stdioCtx, {
        content: "Đường dẫn cấu hình dự án Work",
        type: "decision",
        scene: "Work",
        priority: 90,
        device: "work-pc",
      });
      await rememberTool(stdioCtx, {
        content: "Work persona style concise",
        type: "persona",
        scene: "Work",
      });
      const privMem = await rememberTool(stdioCtx, {
        content: "Private secret roadmap note",
        type: "decision",
        scene: "Private",
        priority: 95,
      });
      await rememberTool(stdioCtx, {
        content: "Private persona entry",
        type: "persona",
        scene: "Private",
      });
      await rememberTool(stdioCtx, {
        content: "General shared persona entry",
        type: "persona",
        scene: "General",
      });

      const { token: readToken } = await createDeviceToken(
        adapter,
        {
          name: "work-reader",
          allowed_scenes: ["Work"],
          permissions: "read",
          expires_at: "2026-12-10T10:00:00.000Z",
        },
        { now },
      );
      const { token: rwToken } = await createDeviceToken(
        adapter,
        {
          name: "work-writer",
          allowed_scenes: ["Work"],
          permissions: "read_write",
          expires_at: "2026-12-10T10:00:00.000Z",
        },
        { now },
      );
      const { token: adminToken } = await createDeviceToken(
        adapter,
        {
          name: "home-admin",
          allowed_scenes: ["*"],
          permissions: "admin",
        },
        { now },
      );

      const app = createHttpApp({
        adapter,
        now: () => now,
        rateLimiter: new InMemoryAuthRateLimiter({ maxFailures: 50 }),
      });
      const callApi = (
        method: string,
        path: string,
        token: string | null,
        body?: unknown,
      ) =>
        app.fetch(
          new Request(`https://brain.example.com${path}`, {
            method,
            headers: {
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
              ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          }),
        );

      // Unauthenticated requests to EVERY protected endpoint MUST return 401
      for (const [m, p] of [
        ["GET", "/api/status"],
        ["GET", "/api/persona"],
        ["GET", "/api/memories"],
        ["GET", "/api/memories/search?q=work"],
        ["POST", "/api/memories"],
        ["PATCH", `/api/memories/${workMem.id}`],
        ["DELETE", `/api/memories/${workMem.id}`],
        ["GET", "/api/export"],
        ["POST", "/api/import"],
        ["POST", "/api/memories/clear"],
        ["GET", "/api/tokens"],
        ["POST", "/api/tokens"],
        ["DELETE", "/api/tokens/tok_any"],
      ] as const) {
        expect((await callApi(m, p, null)).status, `${m} ${p} unauth`).toBe(401);
      }

      // 1. GET /api/status (scoped)
      const stRead = await callApi("GET", "/api/status", readToken);
      expect(stRead.status).toBe(200);
      const stReadJson = (await stRead.json()) as {
        total: number;
        by_scene: Record<string, number>;
      };
      expect(stReadJson.total).toBe(2);
      expect(Object.keys(stReadJson.by_scene)).toEqual(["Work"]);

      // 2. GET /api/persona (scoped + forbidden scene -> 403)
      const pRead = await callApi("GET", "/api/persona", readToken);
      expect(pRead.status).toBe(200);
      const pReadJson = (await pRead.json()) as {
        items: Array<{ scene: string }>;
      };
      expect(pReadJson.items.every((i) => i.scene === "Work")).toBe(true);
      expect(
        (await callApi("GET", "/api/persona?scene=Private", readToken)).status,
      ).toBe(403);

      // 3. GET /api/memories (timeline + filters + forbidden scene)
      const listRead = await callApi(
        "GET",
        "/api/memories?type=decision&device=work-pc&limit=10&offset=0",
        readToken,
      );
      expect(listRead.status).toBe(200);
      const listReadJson = (await listRead.json()) as {
        items: Array<{ id: string; scene: string }>;
        total: number;
      };
      expect(listReadJson.total).toBe(1);
      expect(listReadJson.items[0]?.id).toBe(workMem.id);
      expect(
        (await callApi("GET", "/api/memories?scene=Private", readToken)).status,
      ).toBe(403);

      // 4. GET /api/memories/search (Vietnamese unaccented đ + scene isolation)
      const searchWork = await callApi(
        "GET",
        "/api/memories/search?q=duong+dan+work",
        readToken,
      );
      expect(searchWork.status).toBe(200);
      const searchWorkJson = (await searchWork.json()) as {
        items: Array<{ id: string; scene: string }>;
      };
      expect(searchWorkJson.items[0]?.id).toBe(workMem.id);
      expect(searchWorkJson.items.every((i) => i.scene === "Work")).toBe(true);

      const searchPriv = await callApi(
        "GET",
        "/api/memories/search?q=Private+secret+roadmap",
        readToken,
      );
      expect(searchPriv.status).toBe(200);
      expect(((await searchPriv.json()) as { items: unknown[] }).items).toEqual(
        [],
      );
      expect(
        (
          await callApi(
            "GET",
            "/api/memories/search?q=roadmap&scene=Private",
            readToken,
          )
        ).status,
      ).toBe(403);

      // 5. POST /api/memories (read -> 403, rw Private -> 403, secret -> 400, rw Work -> 201 + dedup 200)
      expect(
        (
          await callApi("POST", "/api/memories", readToken, {
            content: "Read cannot write",
            scene: "Work",
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await callApi("POST", "/api/memories", rwToken, {
            content: "RW cannot write Private",
            scene: "Private",
          })
        ).status,
      ).toBe(403);
      const secretVal = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
      expect(
        (
          await callApi("POST", "/api/memories", rwToken, {
            content: `Leak ${secretVal}`,
            scene: "Work",
          })
        ).status,
      ).toBe(400);

      const createdWork = await callApi("POST", "/api/memories", rwToken, {
        content: "New Work entry via REST",
        scene: "Work",
        type: "fact",
      });
      expect(createdWork.status).toBe(201);
      const createdWorkJson = (await createdWork.json()) as {
        id: string;
        duplicate: boolean;
      };
      expect(createdWorkJson.duplicate).toBe(false);

      const dupWork = await callApi("POST", "/api/memories", rwToken, {
        content: "New Work entry via REST",
        scene: "Work",
      });
      expect(dupWork.status).toBe(200);
      expect(((await dupWork.json()) as { duplicate: boolean }).duplicate).toBe(
        true,
      );

      // 6. PATCH /api/memories/:id (read -> 403, BOLA on Private -> 404, move to Private -> 403, dup -> 409, valid -> 200)
      expect(
        (
          await callApi("PATCH", `/api/memories/${workMem.id}`, readToken, {
            priority: 99,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await callApi("PATCH", `/api/memories/${privMem.id}`, rwToken, {
            priority: 50,
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await callApi("PATCH", `/api/memories/${workMem.id}`, rwToken, {
            scene: "Private",
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await callApi("PATCH", `/api/memories/${createdWorkJson.id}`, rwToken, {
            content: "Đường dẫn cấu hình dự án Work",
          })
        ).status,
      ).toBe(409);
      const patched = await callApi(
        "PATCH",
        `/api/memories/${createdWorkJson.id}`,
        rwToken,
        { priority: 77 },
      );
      expect(patched.status).toBe(200);
      expect(
        ((await patched.json()) as { memory: { priority: number } }).memory
          .priority,
      ).toBe(77);

      // 7. DELETE /api/memories/:id (read -> 403, BOLA on Private -> 404, valid -> 200)
      expect(
        (await callApi("DELETE", `/api/memories/${createdWorkJson.id}`, readToken))
          .status,
      ).toBe(403);
      expect(
        (await callApi("DELETE", `/api/memories/${privMem.id}`, rwToken))
          .status,
      ).toBe(404);
      expect(
        (await callApi("DELETE", `/api/memories/${createdWorkJson.id}`, rwToken))
          .status,
      ).toBe(200);

      // 8. GET /api/export (scoped, no Private leak, forbidden scene -> 403)
      const expWork = await callApi("GET", "/api/export?format=json", readToken);
      expect(expWork.status).toBe(200);
      const expWorkText = await expWork.text();
      expect(expWorkText).not.toContain("Private secret roadmap");
      expect(expWorkText).not.toContain("token_hash");
      expect(
        (await callApi("GET", "/api/export?scene=Private", readToken)).status,
      ).toBe(403);

      // 9. POST /api/import (admin-only!)
      const importPayload = {
        version: 1,
        memories: [
          { content: "Imported REST memory", scene: "OwnBrain", type: "fact" },
          { content: `Blocked secret ${secretVal}`, scene: "OwnBrain" },
        ],
      };
      expect(
        (await callApi("POST", "/api/import", readToken, importPayload)).status,
      ).toBe(403);
      expect(
        (await callApi("POST", "/api/import", rwToken, importPayload)).status,
      ).toBe(403);
      const impAdmin = await callApi(
        "POST",
        "/api/import",
        adminToken,
        importPayload,
      );
      expect(impAdmin.status).toBe(200);
      const impJson = (await impAdmin.json()) as {
        imported: number;
        blocked: number;
      };
      expect(impJson.imported).toBe(1);
      expect(impJson.blocked).toBe(1);

      // 10. Token management endpoints (admin-only!)
      expect((await callApi("GET", "/api/tokens", readToken)).status).toBe(403);
      expect((await callApi("GET", "/api/tokens", rwToken)).status).toBe(403);
      expect(
        (
          await callApi("POST", "/api/tokens", rwToken, {
            name: "nope",
            allowed_scenes: ["Work"],
            permissions: "read",
            expires_at: "2026-12-10T00:00:00.000Z",
          })
        ).status,
      ).toBe(403);

      const createdTokRes = await callApi("POST", "/api/tokens", adminToken, {
        name: "school-temp",
        allowed_scenes: ["School"],
        permissions: "read_write",
        expires_at: "2026-12-05T10:00:00.000Z",
      });
      expect(createdTokRes.status).toBe(201);
      const createdTok = (await createdTokRes.json()) as {
        token: string;
        record: { id: string; token_hash?: string };
      };
      expect(createdTok.token.startsWith("ob_")).toBe(true);
      expect(createdTok.record.token_hash).toBeUndefined();

      const listTokRes = await callApi("GET", "/api/tokens", adminToken);
      expect(listTokRes.status).toBe(200);
      const listTokText = await listTokRes.text();
      expect(listTokText).toContain(createdTok.record.id);
      expect(listTokText).not.toContain("token_hash");
      expect(listTokText).not.toContain(createdTok.token);

      expect(
        (
          await callApi(
            "DELETE",
            `/api/tokens/${createdTok.record.id}`,
            rwToken,
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await callApi(
            "DELETE",
            `/api/tokens/${createdTok.record.id}`,
            adminToken,
          )
        ).status,
      ).toBe(200);

      // 11. POST /api/memories/clear (admin-only + confirm: true)
      expect(
        (
          await callApi("POST", "/api/memories/clear", rwToken, {
            confirm: true,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await callApi("POST", "/api/memories/clear", adminToken, {
            confirm: false,
          })
        ).status,
      ).toBe(400);
      const clearAdmin = await callApi(
        "POST",
        "/api/memories/clear",
        adminToken,
        { confirm: true },
      );
      expect(clearAdmin.status).toBe(200);
      // Tokens still work after clear
      expect((await callApi("GET", "/api/tokens", adminToken)).status).toBe(200);

      // 12. Scoped `read` token logged in via Q6 cookie STILL obeys read-only & scene isolation
      const readLogin = await app.fetch(
        new Request("https://brain.example.com/api/auth/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://brain.example.com",
          },
          body: JSON.stringify({ token: readToken }),
        }),
      );
      expect(readLogin.status).toBe(200);
      const readCookie = extractCookiePair(readLogin.headers.get("Set-Cookie"));
      const { csrf_token: readCsrf } = (await readLogin.json()) as {
        csrf_token: string;
      };
      expect(
        (
          await app.fetch(
            new Request("https://brain.example.com/api/memories?scene=Private", {
              headers: { Cookie: readCookie },
            }),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await app.fetch(
            new Request("https://brain.example.com/api/memories", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Origin: "https://brain.example.com",
                Cookie: readCookie,
                "X-CSRF-Token": readCsrf,
              },
              body: JSON.stringify({ content: "Cannot write via read cookie", scene: "Work" }),
            }),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await app.fetch(
            new Request("https://brain.example.com/api/tokens", {
              headers: { Cookie: readCookie },
            }),
          )
        ).status,
      ).toBe(403);
    } finally {
      await adapter.close();
    }
  });
});
