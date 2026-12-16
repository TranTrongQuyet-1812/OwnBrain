import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SCHEMA_STATEMENTS } from "../src/adapters/sql-schema.js";
import { runCli } from "../src/cli/index.js";
import { checkSecret, hashToken } from "../src/core/index.js";
import {
  CloudflareAuthRateLimiter,
  createWorkerHandler,
  type CloudflareRateLimitBinding,
  type WorkerEnv,
} from "../src/worker.js";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { createDeviceToken } from "../src/core/index.js";
import type { D1DatabaseLike, D1PreparedStatementLike } from "../src/adapters/d1.js";

/**
 * Minimal in-memory fake of Cloudflare's `RateLimit` binding (`limit({ key })`)
 * matching Workers `[[ratelimits]]` semantics (10 failures per 60s).
 */
function createMockCloudflareRateLimiter(limit: number): {
  binding: CloudflareRateLimitBinding;
  calls: string[];
} {
  const counts = new Map<string, number>();
  const calls: string[] = [];
  return {
    calls,
    binding: {
      async limit({ key }) {
        calls.push(key);
        const next = (counts.get(key) ?? 0) + 1;
        counts.set(key, next);
        return { success: next <= limit };
      },
    },
  };
}

/**
 * Lightweight SQLite-backed shim implementing `D1DatabaseLike` for fast unit tests
 * of `createWorkerHandler` (real `wrangler dev --local` + `workerd` D1 are tested separately).
 */
async function createInMemoryD1Shim(): Promise<{
  db: D1DatabaseLike;
  close: () => Promise<void>;
}> {
  const { DatabaseSync } = await import("node:sqlite");
  const sqlite = new DatabaseSync(":memory:");

  const makeStmt = (sql: string, bound: unknown[] = []): D1PreparedStatementLike => ({
    bind(...values: unknown[]) {
      return makeStmt(sql, values);
    },
    async first<T>() {
      const row = sqlite.prepare(sql).get(...(bound as never[])) as T | undefined;
      return row ?? null;
    },
    async all<T>() {
      const rows = sqlite.prepare(sql).all(...(bound as never[])) as T[];
      return { results: rows, success: true };
    },
    async run() {
      const info = sqlite.prepare(sql).run(...(bound as never[]));
      return {
        results: [],
        success: true,
        meta: { changes: Number(info.changes) },
      };
    },
  });

  return {
    db: {
      prepare(query: string) {
        return makeStmt(query);
      },
      async batch(statements) {
        const out = [];
        for (const s of statements) {
          out.push(await s.all());
        }
        return out as never;
      },
    },
    async close() {
      sqlite.close();
    },
  };
}

describe("P3-02 Cloudflare Workers entry, wrangler.toml, rate limiting, and safe D1 bootstrap", () => {
  it("ships clean wrangler.toml (no secrets/personal IDs, OWNBRAIN_PUBLIC=true, ratelimits), matching migration SQL, and deployment guide with 2FA & Vietnamese public warnings", () => {
    const wranglerPath = join(process.cwd(), "wrangler.toml");
    const migration1Path = join(process.cwd(), "migrations", "0001_initial.sql");
    const migration2Path = join(
      process.cwd(),
      "migrations",
      "0002_web_sessions.sql",
    );
    const migration3Path = join(
      process.cwd(),
      "migrations",
      "0003_superseded_by.sql",
    );
    const migration4Path = join(
      process.cwd(),
      "migrations",
      "0004_partial_superseded_and_scene_key.sql",
    );
    const migration5Path = join(
      process.cwd(),
      "migrations",
      "0005_restore_sessions.sql",
    );
    const migration6Path = join(
      process.cwd(),
      "migrations",
      "0006_merge_version_and_staging.sql",
    );
    const guidePath = join(process.cwd(), "deploy", "CLOUDFLARE_WORKERS.md");

    expect(existsSync(wranglerPath)).toBe(true);
    expect(existsSync(migration1Path)).toBe(true);
    expect(existsSync(migration2Path)).toBe(true);
    expect(existsSync(migration3Path)).toBe(true);
    expect(existsSync(migration4Path)).toBe(true);
    expect(existsSync(migration5Path)).toBe(true);
    expect(existsSync(migration6Path)).toBe(true);
    expect(existsSync(guidePath)).toBe(true);

    const wrangler = readFileSync(wranglerPath, "utf8");
    expect(wrangler).toContain('main = "src/worker.ts"');
    expect(wrangler).toContain("[[d1_databases]]");
    expect(wrangler).toContain('binding = "DB"');
    expect(wrangler).toContain("[[ratelimits]]");
    expect(wrangler).toContain('name = "AUTH_RATE_LIMITER"');
    expect(wrangler).toContain('OWNBRAIN_PUBLIC = "true"');
    // Must use placeholder UUID only — never personal account/database IDs or secrets
    expect(wrangler).toContain("00000000-0000-0000-0000-000000000000");
    expect(wrangler).not.toMatch(/account_id\s*=/i);
    expect(checkSecret(wrangler).allowed).toBe(true);

    const combinedMigrations =
      readFileSync(migration1Path, "utf8") +
      "\n" +
      readFileSync(migration2Path, "utf8") +
      "\n" +
      readFileSync(migration3Path, "utf8") +
      "\n" +
      readFileSync(migration4Path, "utf8") +
      "\n" +
      readFileSync(migration5Path, "utf8") +
      "\n" +
      readFileSync(migration6Path, "utf8");
    for (const stmt of SCHEMA_STATEMENTS) {
      expect(combinedMigrations).toContain(stmt.trim().split("\n")[0]!.trim());
    }

    const guide = readFileSync(guidePath, "utf8");
    expect(guide).toMatch(/2FA|xác thực hai yếu tố/i);
    expect(guide).toContain("OWNBRAIN_PUBLIC");
    expect(guide).toMatch(/công khai|public|lộ token|nhà cung cấp/i);
    expect(guide).toContain("wrangler dev");
    expect(guide).toMatch(/token create[\s\S]*--sql/i);
  });

  it("enforces Cloudflare RateLimit binding on failed auth without locking out valid Bearer tokens", async () => {
    const { db, close } = await createInMemoryD1Shim();
    try {
      const mockRl = createMockCloudflareRateLimiter(2);
      const warnings: string[] = [];
      const worker = createWorkerHandler({
        onPublicWarning: (msg) => warnings.push(msg),
      });

      const env: WorkerEnv = {
        DB: db,
        AUTH_RATE_LIMITER: mockRl.binding,
        OWNBRAIN_PUBLIC: "true",
        OWNBRAIN_LANG: "vi",
        OWNBRAIN_ALLOWED_ORIGINS: "https://app.example.com",
      };

      // Trigger init via first unauth request -> 401 + public warning emitted once
      const makeUnauthReq = () =>
        new Request("https://worker.example.com/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "203.0.113.10",
            Authorization: "Bearer ob_wrong_token_value",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });

      const r1 = await worker.fetch(makeUnauthReq(), env);
      expect(r1.status).toBe(401);
      expect(r1.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(warnings.length).toBe(1);
      expect(warnings[0]).toMatch(/CẢNH BÁO BẢO MẬT/i);

      const r2 = await worker.fetch(makeUnauthReq(), env);
      expect(r2.status).toBe(401);
      // 3rd failed attempt exceeds mock limit of 2 -> 429 from Cloudflare binding
      const r3 = await worker.fetch(makeUnauthReq(), env);
      expect(r3.status).toBe(429);
      expect(r3.headers.get("Retry-After")).toBe("60");
      expect(mockRl.calls).toEqual([
        "203.0.113.10",
        "203.0.113.10",
        "203.0.113.10",
      ]);

      // Valid token from the SAME IP still passes (never locked out by failed guesses!)
      const { D1Adapter } = await import("../src/adapters/d1.js");
      const d1Adapter = new D1Adapter(db);
      const { token } = await createDeviceToken(d1Adapter, {
        name: "worker-admin",
        allowed_scenes: ["*"],
        permissions: "admin",
      });

      const validRes = await worker.fetch(
        new Request("https://worker.example.com/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "CF-Connecting-IP": "203.0.113.10",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "remember",
              arguments: { content: "Đường dẫn Cloudflare Workers D1", scene: "OwnBrain" },
            },
          }),
        }),
        env,
      );
      expect(validRes.status).toBe(200);
      const payload = (await validRes.json()) as {
        result: { content: Array<{ text: string }> };
      };
      expect(payload.result.content[0]?.text).toContain('"duplicate":false');
      // Warning logged only once per isolate
      expect(warnings.length).toBe(1);
    } finally {
      await close();
    }
  });

  it("generates a hash-only D1 bootstrap SQL statement via `ownbrain token create --sql` without placing the raw token in SQL", async () => {
    let stdout = "";
    let stderr = "";
    const code = await runCli(
      [
        "token",
        "create",
        "--name",
        "cf-first-admin",
        "--scenes",
        "*",
        "--permissions",
        "admin",
        "--sql",
      ],
      {
        io: {
          stdout: (c) => {
            stdout += c;
          },
          stderr: (c) => {
            stderr += c;
          },
        },
        env: { OWNBRAIN_LANG: "en" },
        now: () => new Date("2026-12-04T00:00:00.000Z"),
      },
    );

    expect(code).toBe(0);
    // Raw token printed once to stderr (not in SQL stdout!)
    const tokenMatch = /(ob_[A-Za-z0-9_-]+)/.exec(stderr);
    expect(tokenMatch).not.toBeNull();
    const rawToken = tokenMatch![1]!;
    const expectedHash = await hashToken(rawToken);

    expect(stdout).toContain("INSERT INTO device_tokens");
    expect(stdout).toContain(expectedHash);
    expect(stdout).not.toContain(rawToken);
    expect(checkSecret(stdout).allowed).toBe(true);

    // Execute generated SQL directly against a fresh SQLite DB and verify token authenticates!
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();
    try {
      const db = (adapter as unknown as { db: { exec: (sql: string) => void } }).db;
      db.exec(stdout);
      const row = await adapter.getTokenByHash(expectedHash);
      expect(row?.name).toBe("cf-first-admin");
      expect(row?.permissions).toBe("admin");
      expect(row?.allowed_scenes).toEqual(["*"]);
    } finally {
      await adapter.close();
    }
  });

  it("wraps CloudflareRateLimitBinding in CloudflareAuthRateLimiter cleanly", async () => {
    const mock = createMockCloudflareRateLimiter(1);
    const limiter = new CloudflareAuthRateLimiter(mock.binding, 60);
    expect(await limiter.check("1.2.3.4", 0)).toEqual({ limited: false });
    await limiter.recordFailure("1.2.3.4", 0);
    expect(await limiter.check("1.2.3.4", 0)).toEqual({
      limited: true,
      retryAfterSeconds: 60,
    });
  });

  it("keeps D1 query count well below Cloudflare's 50-query free-tier limit when initializing and importing 300 memories via MCP and REST", async () => {
    const rawShim = await createInMemoryD1Shim();
    let d1QueryCount = 0;

    // Count every single direct execution (first/all/run) AND every batch() call as 1 D1 query,
    // matching Cloudflare D1's 50-query-per-Worker-invocation limit.
    const countingDb: D1DatabaseLike = {
      prepare(query: string) {
        const wrapStmt = (stmt: D1PreparedStatementLike): D1PreparedStatementLike => ({
          bind(...values: unknown[]) {
            return wrapStmt(stmt.bind(...values));
          },
          async first<T>() {
            d1QueryCount++;
            return stmt.first<T>();
          },
          async all<T>() {
            d1QueryCount++;
            return stmt.all<T>();
          },
          async run() {
            d1QueryCount++;
            return stmt.run();
          },
        });
        return wrapStmt(rawShim.db.prepare(query));
      },
      async batch(statements) {
        d1QueryCount++;
        // Call underlying raw statements directly so batch counts as 1 D1 query total
        const results = [];
        for (const stmt of statements) {
          // Unwrap via running rawShim? Wait: statements passed here are wrapped,
          // so compensate by subtracting the inner increment per statement.
          const before = d1QueryCount;
          const res = await stmt.all();
          d1QueryCount = before;
          results.push(res);
        }
        return results as never;
      },
    };

    try {
      const { D1Adapter } = await import("../src/adapters/d1.js");
      const d1Adapter = new D1Adapter(countingDb);

      // 1. Cold-start init() should use a single batch() query (1, not 11+)
      d1QueryCount = 0;
      await d1Adapter.init();
      expect(d1QueryCount).toBeLessThanOrEqual(2);

      const { token: adminToken } = await createDeviceToken(d1Adapter, {
        name: "batch-import-admin",
        allowed_scenes: ["*"],
        permissions: "admin",
      });

      const mockRl = createMockCloudflareRateLimiter(10);
      const worker = createWorkerHandler({ onPublicWarning: () => {} });
      const env: WorkerEnv = {
        DB: countingDb,
        AUTH_RATE_LIMITER: mockRl.binding,
        OWNBRAIN_PUBLIC: "true",
      };

      const secretVal = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
      // 300 items: 290 unique valid + 9 in-payload duplicates + 1 secret blocked
      const mcpMemories = [
        ...Array.from({ length: 290 }, (_, i) => ({
          content: `MCP batch memory number ${i + 1}`,
          scene: "OwnBrain",
          type: "fact",
        })),
        ...Array.from({ length: 9 }, (_, i) => ({
          content: `MCP batch memory number ${i + 1}`,
          scene: "OwnBrain",
          type: "fact",
        })),
        {
          content: `Blocked secret ${secretVal}`,
          scene: "OwnBrain",
          type: "fact",
        },
      ];

      // 2. Import 300 memories via MCP POST /mcp -> must stay well under 50 D1 queries!
      d1QueryCount = 0;
      const mcpRes = await worker.fetch(
        new Request("https://worker.example.com/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "import_memory",
              arguments: { version: 1, memories: mcpMemories },
            },
          }),
        }),
        env,
      );
      expect(mcpRes.status).toBe(200);
      const mcpPayload = (await mcpRes.json()) as {
        result: { content: Array<{ text: string }> };
      };
      const mcpImport = JSON.parse(mcpPayload.result.content[0]!.text) as {
        total: number;
        imported: number;
        skipped: number;
        blocked: number;
      };
      expect(mcpImport).toMatchObject({
        total: 300,
        imported: 290,
        skipped: 9,
        blocked: 1,
      });
      expect(d1QueryCount).toBeLessThanOrEqual(15);

      // 3. Import 300 memories via REST POST /api/import (100 already in DB + 200 new) -> well under 50 D1 queries!
      const restMemories = [
        ...Array.from({ length: 100 }, (_, i) => ({
          content: `MCP batch memory number ${i + 1}`,
          scene: "OwnBrain",
          type: "fact",
        })),
        ...Array.from({ length: 200 }, (_, i) => ({
          content: `REST batch memory number ${i + 1}`,
          scene: "Work",
          type: "decision",
        })),
      ];

      d1QueryCount = 0;
      const restRes = await worker.fetch(
        new Request("https://worker.example.com/api/import", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({ version: 1, memories: restMemories }),
        }),
        env,
      );
      expect(restRes.status).toBe(200);
      const restImport = (await restRes.json()) as {
        total: number;
        imported: number;
        skipped: number;
        blocked: number;
      };
      expect(restImport).toMatchObject({
        total: 300,
        imported: 200,
        skipped: 100,
        blocked: 0,
      });
      expect(d1QueryCount).toBeLessThanOrEqual(15);

      // 4. Importing 80 superseded pairs (160 items with 80 superseded_by links + external missing refs)
      //    MUST use batched lookups and stay well under D1's 50-query free-tier limit (NOT 81+ queries!)
      const supersededBatch: Array<{
        id: string;
        content: string;
        type: "decision";
        scene: string;
        superseded_by?: string | null;
      }> = [];
      for (let i = 0; i < 80; i++) {
        supersededBatch.push({
          id: `pair_old_${i}`,
          content: `Legacy superseded choice #${i} using MySQL`,
          type: "decision",
          scene: "SupBatch",
          superseded_by: `pair_new_${i}`,
        });
        supersededBatch.push({
          id: `pair_new_${i}`,
          content: `Current replacement choice #${i} using SQLite`,
          type: "decision",
          scene: "SupBatch",
          superseded_by: null,
        });
      }
      // Also include 5 items pointing to external missing IDs
      for (let i = 0; i < 5; i++) {
        supersededBatch.push({
          id: `ext_old_${i}`,
          content: `External missing ref item #${i}`,
          type: "decision",
          scene: "SupBatch",
          superseded_by: `missing_external_${i}`,
        });
      }

      d1QueryCount = 0;
      const supRes = await worker.fetch(
        new Request("https://worker.example.com/api/import", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({
            version: 1,
            memories: supersededBatch,
          }),
        }),
        env,
      );
      expect(supRes.status).toBe(200);
      const supImport = (await supRes.json()) as {
        total: number;
        imported: number;
        skipped: number;
        conflicted: number;
        blocked: number;
        conflict_groups: Array<{
          conflicting_items: Array<{ reason: string; missing_target_id?: string }>;
        }>;
      };
      expect(supImport).toMatchObject({
        total: 165,
        imported: 160,
        skipped: 0,
        conflicted: 5,
        blocked: 0,
      });
      expect(supImport.conflict_groups).toHaveLength(5);
      expect(
        supImport.conflict_groups.every(
          (g) => g.conflicting_items[0]?.reason === "missing_superseded_target",
        ),
      ).toBe(true);
      // Batched hash/id lookup + batched insert must take <= 12 D1 queries total (far below 50!)
      expect(d1QueryCount).toBeLessThanOrEqual(12);

      // Verify active count in SupBatch = 80 active replacements only (0 resurrected missing-ref items under Q10.4)
      const supList = await d1Adapter.listMemories({
        allowedScenes: ["SupBatch"],
        limit: 100,
        offset: 0,
      });
      expect(supList.total).toBe(80);
    } finally {
      await rawShim.close();
    }
  });

  it("fails closed (503) in public mode when AUTH_RATE_LIMITER binding is missing, and reuses fallback limiter with warning in non-public mode", async () => {
    const { db, close } = await createInMemoryD1Shim();
    try {
      const warnings: string[] = [];
      const worker = createWorkerHandler({
        onPublicWarning: (msg) => warnings.push(msg),
      });

      // Public mode without AUTH_RATE_LIMITER MUST refuse requests with 503
      const publicEnvNoRl: WorkerEnv = {
        DB: db,
        OWNBRAIN_PUBLIC: "true",
      };
      const publicRes = await worker.fetch(
        new Request("https://worker.example.com/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer ob_wrong_token",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
        publicEnvNoRl,
      );
      expect(publicRes.status).toBe(503);
      expect(
        warnings.some((w) => /AUTH_RATE_LIMITER/i.test(w)),
      ).toBe(true);

      // Non-public local dev mode without AUTH_RATE_LIMITER logs warning and persists fallback limiter across requests
      const devWarnings: string[] = [];
      const devWorker = createWorkerHandler({
        onPublicWarning: (msg) => devWarnings.push(msg),
      });
      const devEnvNoRl: WorkerEnv = {
        DB: db,
        OWNBRAIN_PUBLIC: "false",
      };
      const statuses: number[] = [];
      for (let i = 0; i < 11; i++) {
        const res = await devWorker.fetch(
          new Request("http://127.0.0.1:8787/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "CF-Connecting-IP": "198.51.100.99",
              Authorization: "Bearer ob_wrong_token",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/list" }),
          }),
          devEnvNoRl,
        );
        statuses.push(res.status);
      }
      expect(statuses.slice(0, 10)).toEqual(Array(10).fill(401));
      expect(statuses[10]).toBe(429);
      expect(
        devWarnings.some((w) => /AUTH_RATE_LIMITER/i.test(w)),
      ).toBe(true);
    } finally {
      await close();
    }
  });
});
