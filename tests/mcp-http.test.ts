import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { runCli } from "../src/cli/index.js";
import {
  createDeviceToken,
  createLocalStdioAuthContext,
  MCP_TOOL_NAMES,
  rememberTool,
  type StorageAdapter,
} from "../src/core/index.js";
import { createHttpApp } from "../src/server/http-app.js";
import { InMemoryAuthRateLimiter } from "../src/server/rate-limit.js";

function parseToolJson<T>(result: {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
}): T {
  expect(result.isError).not.toBe(true);
  const text = result.content?.[0]?.text;
  expect(typeof text).toBe("string");
  return JSON.parse(text as string) as T;
}

const MCP_INIT_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test-http", version: "1.0.0" },
  },
});

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

describe("MCP Streamable HTTP app (auth, scope, origin, rate-limit, size limit, error safety)", () => {
  let adapter: SQLiteAdapter;
  let currentNow: Date;
  const nowFn = () => currentNow;

  beforeEach(async () => {
    adapter = new SQLiteAdapter(":memory:");
    await adapter.init();
    currentNow = new Date("2026-12-03T10:00:00.000Z");
  });

  afterEach(async () => {
    await adapter.close();
  });

  it("returns the exact same generic 401 for missing, wrong, malformed, expired, revoked, and URL-passed tokens", async () => {
    const { token: validToken } = await createDeviceToken(
      adapter,
      {
        name: "work-device",
        allowed_scenes: ["Work"],
        permissions: "read_write",
        expires_at: "2026-12-04T10:00:00.000Z",
      },
      { now: currentNow },
    );

    const { token: revokedToken, record: revokedRecord } =
      await createDeviceToken(
        adapter,
        {
          name: "revoked-device",
          allowed_scenes: ["Work"],
          permissions: "read",
          expires_at: "2026-12-04T10:00:00.000Z",
        },
        { now: currentNow },
      );
    await adapter.revokeToken(revokedRecord.id, currentNow.toISOString());

    const { token: expiringToken } = await createDeviceToken(
      adapter,
      {
        name: "expiring-device",
        allowed_scenes: ["Work"],
        permissions: "read",
        expires_at: "2026-12-03T10:05:00.000Z",
      },
      { now: currentNow },
    );
    // Advance past expiringToken's expiry (still before validToken's expiry)
    currentNow = new Date("2026-12-03T10:10:00.000Z");

    const app = createHttpApp({
      adapter,
      now: nowFn,
      rateLimiter: new InMemoryAuthRateLimiter({
        maxFailures: 100,
        windowMs: 60_000,
      }),
    });

    const cases: Array<{ label: string; url: string; headers: Record<string, string> }> = [
      {
        label: "missing Authorization",
        url: "http://localhost/mcp",
        headers: { ...MCP_HEADERS },
      },
      {
        label: "wrong scheme",
        url: "http://localhost/mcp",
        headers: { ...MCP_HEADERS, Authorization: `Basic ${validToken}` },
      },
      {
        label: "wrong token",
        url: "http://localhost/mcp",
        headers: {
          ...MCP_HEADERS,
          Authorization: `Bearer ${["ob", "WrongToken0123456789abcdef0123456789ABCDEFG"].join("_")}`,
        },
      },
      {
        label: "malformed token",
        url: "http://localhost/mcp",
        headers: { ...MCP_HEADERS, Authorization: "Bearer not-a-real-token" },
      },
      {
        label: "expired token",
        url: "http://localhost/mcp",
        headers: { ...MCP_HEADERS, Authorization: `Bearer ${expiringToken}` },
      },
      {
        label: "revoked token",
        url: "http://localhost/mcp",
        headers: { ...MCP_HEADERS, Authorization: `Bearer ${revokedToken}` },
      },
      {
        label: "token in URL query param (no header)",
        url: `http://localhost/mcp?token=${encodeURIComponent(validToken)}`,
        headers: { ...MCP_HEADERS },
      },
      {
        label: "token in URL query param (even with valid Bearer header)",
        url: `http://localhost/mcp?access_token=${encodeURIComponent(validToken)}`,
        headers: { ...MCP_HEADERS, Authorization: `Bearer ${validToken}` },
      },
      {
        label: "ob_ value in arbitrary URL query param",
        url: `http://localhost/mcp?q=${encodeURIComponent(validToken)}`,
        headers: { ...MCP_HEADERS, Authorization: `Bearer ${validToken}` },
      },
    ];

    const bodies = new Set<string>();
    for (const testCase of cases) {
      const res = await app.request(testCase.url, {
        method: "POST",
        headers: testCase.headers,
        body: MCP_INIT_BODY,
      });
      expect(res.status, testCase.label).toBe(401);
      expect(res.headers.get("www-authenticate"), testCase.label).toBe("Bearer");
      expect(res.headers.get("x-content-type-options"), testCase.label).toBe("nosniff");
      expect(res.headers.get("cache-control"), testCase.label).toBe("no-store");
      expect(res.headers.get("x-frame-options"), testCase.label).toBe("DENY");
      const text = await res.text();
      expect(JSON.parse(text), testCase.label).toEqual({
        error: "Unauthorized",
      });
      bodies.add(text);
    }

    // Every single auth failure MUST produce the exact same response body
    expect(bodies.size).toBe(1);
  });

  it("enforces Origin policy (allows absent or whitelisted origins, rejects unknown origins with 403)", async () => {
    const { token } = await createDeviceToken(
      adapter,
      {
        name: "origin-test",
        allowed_scenes: ["Work"],
        permissions: "read",
        expires_at: "2026-12-04T10:00:00.000Z",
      },
      { now: currentNow },
    );

    const app = createHttpApp({
      adapter,
      now: nowFn,
      allowedOrigins: ["https://allowed.example"],
    });

    // No Origin header -> allowed
    const noOrigin = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${token}` },
      body: MCP_INIT_BODY,
    });
    expect(noOrigin.status).toBe(200);
    expect(noOrigin.headers.get("access-control-allow-origin")).toBeNull();
    expect(noOrigin.headers.get("x-content-type-options")).toBe("nosniff");
    expect(noOrigin.headers.get("cache-control")).toBe("no-store");
    expect(noOrigin.headers.get("x-frame-options")).toBe("DENY");

    // Disallowed Origin -> 403
    const evilOrigin = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        Authorization: `Bearer ${token}`,
        Origin: "https://evil.example",
      },
      body: MCP_INIT_BODY,
    });
    expect(evilOrigin.status).toBe(403);
    expect(evilOrigin.headers.get("access-control-allow-origin")).toBeNull();

    // Allowed Origin -> 200 with exact ACAO and Vary: Origin
    const goodOrigin = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        Authorization: `Bearer ${token}`,
        Origin: "https://allowed.example",
      },
      body: MCP_INIT_BODY,
    });
    expect(goodOrigin.status).toBe(200);
    expect(goodOrigin.headers.get("access-control-allow-origin")).toBe(
      "https://allowed.example",
    );
    expect(goodOrigin.headers.get("vary")).toContain("Origin");

    // Preflight OPTIONS
    const okPreflight = await app.request("http://localhost/mcp", {
      method: "OPTIONS",
      headers: { Origin: "https://allowed.example" },
    });
    expect(okPreflight.status).toBe(204);
    expect(okPreflight.headers.get("access-control-allow-origin")).toBe(
      "https://allowed.example",
    );

    const badPreflight = await app.request("http://localhost/mcp", {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    });
    expect(badPreflight.status).toBe(403);
  });

  it("rate-limits repeated failed authentication attempts per client IP and enforces body size limits", async () => {
    const { token } = await createDeviceToken(
      adapter,
      {
        name: "rate-test",
        allowed_scenes: ["Work"],
        permissions: "read_write",
        expires_at: "2026-12-04T10:00:00.000Z",
      },
      { now: currentNow },
    );

    let currentIp = "10.0.0.1";
    const app = createHttpApp({
      adapter,
      now: nowFn,
      maxBodyBytes: 512,
      rateLimiter: new InMemoryAuthRateLimiter({
        maxFailures: 10,
        windowMs: 60_000,
      }),
      getClientKey: () => currentIp,
    });

    // 10 failed attempts -> 401
    for (let i = 0; i < 10; i++) {
      const res = await app.request("http://localhost/mcp", {
        method: "POST",
        headers: { ...MCP_HEADERS, Authorization: "Bearer bad_token" },
        body: MCP_INIT_BODY,
      });
      expect(res.status).toBe(401);
    }

    // Valid token from the SAME IP MUST still succeed (200) so shared NAT / proxy users are never locked out
    const validAfterFailures = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${token}` },
      body: MCP_INIT_BODY,
    });
    expect(validAfterFailures.status).toBe(200);

    // 11th failed attempt from the SAME IP -> 429 with Retry-After
    const blocked = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: "Bearer bad_token" },
      body: MCP_INIT_BODY,
    });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);

    // Different IP is not affected by 10.0.0.1's failed attempts
    currentIp = "10.0.0.2";
    const otherIpBad = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: "Bearer bad_token" },
      body: MCP_INIT_BODY,
    });
    expect(otherIpBad.status).toBe(401);

    // Advance past rate-limit window -> failed attempt from 10.0.0.1 returns 401 again (no longer 429)
    currentIp = "10.0.0.1";
    currentNow = new Date("2026-12-03T10:02:00.000Z");
    const recovered = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: "Bearer bad_token" },
      body: MCP_INIT_BODY,
    });
    expect(recovered.status).toBe(401);

    // Oversized body with Content-Length -> 413
    const hugePayload = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "remember", arguments: { content: "x".repeat(1000) } },
    });
    const tooBigDeclared = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        Authorization: `Bearer ${token}`,
        "Content-Length": String(Buffer.byteLength(hugePayload)),
      },
      body: hugePayload,
    });
    expect(tooBigDeclared.status).toBe(413);

    // Oversized streamed body without Content-Length -> 413
    const streamedBody = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(hugePayload));
        controller.close();
      },
    });
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${token}` },
      body: streamedBody,
      duplex: "half",
    } as RequestInit);
    const tooBigStreamed = await app.fetch(req);
    expect(tooBigStreamed.status).toBe(413);
  });

  it("logs only error name and code on unexpected errors without leaking memory content, tokens, or stack traces", async () => {
    const { token } = await createDeviceToken(
      adapter,
      {
        name: "err-test",
        allowed_scenes: ["Work"],
        permissions: "read",
        expires_at: "2026-12-04T10:00:00.000Z",
      },
      { now: currentNow },
    );

    const sensitiveDetail = "SENSITIVE_MEMORY_TEXT_XYZ";
    const failingAdapter: StorageAdapter = {
      driver: adapter.driver,
      init: () => adapter.init(),
      close: () => adapter.close(),
      createMemory: (r) => adapter.createMemory(r),
      rememberMemoryAtomic: (i) => adapter.rememberMemoryAtomic(i),
      createMemoriesBatch: (r) => adapter.createMemoriesBatch(r),
      getMemoryById: (id) => adapter.getMemoryById(id),
      getMemoriesByIds: (ids) => adapter.getMemoriesByIds(ids),
      findMemoryByHash: (s, h) => adapter.findMemoryByHash(s, h),
      findMemoriesByHashes: (p) => adapter.findMemoriesByHashes(p),
      listDistinctScenes: () => adapter.listDistinctScenes(),
      resolveCanonicalScene: (s) => adapter.resolveCanonicalScene(s),
      searchMemories: (q) => adapter.searchMemories(q),
      listMemories: (q) => adapter.listMemories(q),
      updateMemory: (id, p) => adapter.updateMemory(id, p),
      deleteMemory: (id) => adapter.deleteMemory(id),
      clearMemories: (s) => adapter.clearMemories(s),
      getMemoryStats: async () => {
        const err = new Error(`Crash while reading ${sensitiveDetail}`) as Error & {
          code?: string;
        };
        err.name = "SqliteBoomError";
        err.code = "SQLITE_IOERR";
        throw err;
      },
      createToken: (r) => adapter.createToken(r),
      getTokenById: (id) => adapter.getTokenById(id),
      getTokenByHash: (h) => adapter.getTokenByHash(h),
      listTokens: () => adapter.listTokens(),
      revokeToken: (id, at) => adapter.revokeToken(id, at),
      touchTokenLastUsed: (id, at) => adapter.touchTokenLastUsed(id, at),
      createWebSession: (r) => adapter.createWebSession(r),
      getWebSessionByHash: (h) => adapter.getWebSessionByHash(h),
      deleteWebSessionByHash: (h) => adapter.deleteWebSessionByHash(h),
      deleteWebSessionsByTokenId: (id) => adapter.deleteWebSessionsByTokenId(id),
      deleteExpiredWebSessions: (at) => adapter.deleteExpiredWebSessions(at),
      getActiveRestoreSession: () => adapter.getActiveRestoreSession(),
      startOrResumeRestoreSession: (input) => adapter.startOrResumeRestoreSession(input),
      applyRestoreChunk: (input) => adapter.applyRestoreChunk(input),
      readRestoreSnapshot: (sessionId) => adapter.readRestoreSnapshot(sessionId),
      completeRestoreSession: (sessionId, finishedAt, options) =>
        adapter.completeRestoreSession(sessionId, finishedAt, options),
      abortRestoreSession: (sessionId, finishedAt) =>
        adapter.abortRestoreSession(sessionId, finishedAt),
      readMergeLookupSnapshot: (input) => adapter.readMergeLookupSnapshot(input),
      publishMergeRecordsAtomic: (input) =>
        adapter.publishMergeRecordsAtomic(input),
    };

    const loggedErrors: string[] = [];
    const app = createHttpApp({
      adapter: failingAdapter,
      now: nowFn,
      onUnexpectedError: (line) => loggedErrors.push(line),
    });

    const callRes = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "memory_status", arguments: {} },
      }),
    });

    expect(callRes.status).toBe(200);
    const bodyText = await callRes.text();
    expect(bodyText).toContain("INTERNAL_ERROR");
    expect(bodyText).not.toContain(sensitiveDetail);
    expect(bodyText).not.toContain(token);
    expect(bodyText).not.toContain("at getMemoryStats");

    expect(loggedErrors.length).toBe(1);
    expect(loggedErrors[0]).toContain("SqliteBoomError");
    expect(loggedErrors[0]).toContain("SQLITE_IOERR");
    expect(loggedErrors[0]).not.toContain(sensitiveDetail);
    expect(loggedErrors[0]).not.toContain(token);

    // Unexpected storage error during auth middleware hits app.onError -> generic 500 without stack/secret
    const authBoomAdapter: StorageAdapter = {
      ...failingAdapter,
      getTokenByHash: async () => {
        const err = new Error(`DB crash with ${token}`) as Error & {
          code?: string;
        };
        err.name = "AuthStorageError";
        err.code = "SQLITE_CORRUPT";
        throw err;
      },
    };
    const httpLoggedErrors: string[] = [];
    const boomApp = createHttpApp({
      adapter: authBoomAdapter,
      now: nowFn,
      onUnexpectedError: (line) => httpLoggedErrors.push(line),
    });
    const boomRes = await boomApp.request("http://localhost/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${token}` },
      body: MCP_INIT_BODY,
    });
    expect(boomRes.status).toBe(500);
    const boomText = await boomRes.text();
    expect(JSON.parse(boomText)).toEqual({ error: "Internal server error" });
    expect(boomText).not.toContain(token);
    expect(httpLoggedErrors).toHaveLength(1);
    expect(httpLoggedErrors[0]).toContain("AuthStorageError");
    expect(httpLoggedErrors[0]).toContain("SQLITE_CORRUPT");
    expect(httpLoggedErrors[0]).not.toContain(token);
  });

  it("serves real MCP StreamableHTTPClientTransport with per-request auth re-validation and strict scene/permission enforcement", async () => {
    // Seed Work and Private memories as admin
    const adminAuth = createLocalStdioAuthContext();
    await rememberTool(
      { adapter, auth: adminAuth, now: nowFn },
      { content: "Đường dẫn dự án Work trên máy công ty", scene: "Work" },
    );
    await rememberTool(
      { adapter, auth: adminAuth, now: nowFn },
      { content: "Bí mật cá nhân trong Private", scene: "Private" },
    );

    const { token: workToken, record: workTokenRecord } =
      await createDeviceToken(
        adapter,
        {
          name: "work-laptop",
          allowed_scenes: ["Work"],
          permissions: "read_write",
          expires_at: "2026-12-03T11:00:00.000Z",
        },
        { now: currentNow },
      );

    const { token: expiringToken } = await createDeviceToken(
      adapter,
      {
        name: "short-lived",
        allowed_scenes: ["Work"],
        permissions: "read",
        expires_at: "2026-12-03T10:05:00.000Z",
      },
      { now: currentNow },
    );

    const app = createHttpApp({
      adapter,
      now: nowFn,
      rateLimiter: new InMemoryAuthRateLimiter({
        maxFailures: 50,
        windowMs: 60_000,
      }),
    });
    const appFetch: typeof fetch = (input, init) =>
      Promise.resolve(app.fetch(new Request(input, init)));

    // 1. Unauthenticated MCP client is rejected with 401
    const unauthClient = new Client({ name: "unauth", version: "1.0.0" });
    const unauthTransport = new StreamableHTTPClientTransport(
      new URL("http://localhost/mcp"),
      { fetch: appFetch },
    );
    await expect(unauthClient.connect(unauthTransport)).rejects.toThrow();

    // 2. Valid scoped token connects, sees Work only, cannot clear_memory or access Private
    const workClient = new Client({ name: "work-client", version: "1.0.0" });
    const workTransport = new StreamableHTTPClientTransport(
      new URL("http://localhost/mcp"),
      {
        fetch: appFetch,
        requestInit: {
          headers: { Authorization: `Bearer ${workToken}` },
        },
      },
    );
    await workClient.connect(workTransport);

    try {
      const { tools } = await workClient.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([...MCP_TOOL_NAMES].sort());

      const status = parseToolJson<{ total: number; by_scene: Record<string, number> }>(
        (await workClient.callTool({
          name: "memory_status",
          arguments: {},
        })) as never,
      );
      expect(status.total).toBe(1);
      expect(status.by_scene).toEqual({ Work: 1 });

      const recalled = parseToolJson<{ items: Array<{ scene: string; content: string }> }>(
        (await workClient.callTool({
          name: "recall",
          arguments: { query: "duong dan" },
        })) as never,
      );
      expect(recalled.items).toHaveLength(1);
      expect(recalled.items[0]?.scene).toBe("Work");

      const privateAttempt = (await workClient.callTool({
        name: "recall",
        arguments: { query: "bi mat", scene: "Private" },
      })) as { isError?: boolean; content: Array<{ text?: string }> };
      expect(privateAttempt.isError).toBe(true);
      expect(privateAttempt.content[0]?.text).toContain("FORBIDDEN_SCENE");

      const clearAttempt = (await workClient.callTool({
        name: "clear_memory",
        arguments: { confirm: true },
      })) as { isError?: boolean; content: Array<{ text?: string }> };
      expect(clearAttempt.isError).toBe(true);
      expect(clearAttempt.content[0]?.text).toContain("FORBIDDEN_PERMISSION");

      // Revoke the token mid-session -> NEXT request on the SAME client MUST fail immediately!
      await adapter.revokeToken(workTokenRecord.id, currentNow.toISOString());
      await expect(
        workClient.callTool({ name: "memory_status", arguments: {} }),
      ).rejects.toThrow();
    } finally {
      await workClient.close().catch(() => {});
    }

    // 3. Token expiring mid-session -> NEXT request MUST fail immediately!
    const expClient = new Client({ name: "exp-client", version: "1.0.0" });
    const expTransport = new StreamableHTTPClientTransport(
      new URL("http://localhost/mcp"),
      {
        fetch: appFetch,
        requestInit: {
          headers: { Authorization: `Bearer ${expiringToken}` },
        },
      },
    );
    await expClient.connect(expTransport);

    try {
      const beforeExpiry = parseToolJson<{ total: number }>(
        (await expClient.callTool({
          name: "memory_status",
          arguments: {},
        })) as never,
      );
      expect(beforeExpiry.total).toBe(1);

      currentNow = new Date("2026-12-03T10:06:00.000Z");
      await expect(
        expClient.callTool({ name: "memory_status", arguments: {} }),
      ).rejects.toThrow();
    } finally {
      await expClient.close().catch(() => {});
    }
  });
});

describe("ownbrain start CLI command", () => {
  it("listens on 127.0.0.1 by default, hints token create without auto-creating tokens, warns on OWNBRAIN_PUBLIC, and serves live HTTP MCP", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-http-cli-"));
    const dbPath = join(tempDir, "brain.db");
    const abortController = new AbortController();

    let stdout = "";
    let stderr = "";
    let startedUrl = "";
    let resolveStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });

    const cliPromise = runCli(["start", "--port", "0", "--db", dbPath], {
      io: {
        stdout: (c) => {
          stdout += c;
        },
        stderr: (c) => {
          stderr += c;
        },
      },
      env: { OWNBRAIN_LANG: "vi", OWNBRAIN_PUBLIC: "1" },
      signal: abortController.signal,
      onHttpServerStarted: ({ host, port }) => {
        startedUrl = `http://${host}:${port}/mcp`;
        expect(host).toBe("127.0.0.1");
        resolveStarted();
      },
    });

    try {
      await startedPromise;

      // Must guide user to run `ownbrain token create`, warn about public mode, and NOT auto-create tokens
      expect(stderr).toContain("ownbrain token create");
      expect(stderr).toMatch(/internet|công khai|public/i);
      expect(stdout).toContain(startedUrl);

      const checkDb = new SQLiteAdapter(dbPath);
      await checkDb.init();
      let liveToken = "";
      try {
        expect(await checkDb.listTokens()).toHaveLength(0);

        const created = await createDeviceToken(checkDb, {
          name: "live-http-test",
          allowed_scenes: ["OwnBrain"],
          permissions: "read_write",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
        liveToken = created.token;
      } finally {
        await checkDb.close();
      }

      // Connect real StreamableHTTPClientTransport over localhost TCP!
      const client = new Client({ name: "live-http-client", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(startedUrl), {
        requestInit: {
          headers: { Authorization: `Bearer ${liveToken}` },
        },
      });
      await client.connect(transport);
      try {
        const saved = parseToolJson<{ id: string }>(
          (await client.callTool({
            name: "remember",
            arguments: {
              content: "Kiểm thử HTTP server thực qua 127.0.0.1",
              scene: "OwnBrain",
            },
          })) as never,
        );
        const found = parseToolJson<{ items: Array<{ id: string }> }>(
          (await client.callTool({
            name: "recall",
            arguments: { query: "kiem thu http server" },
          })) as never,
        );
        expect(found.items[0]?.id).toBe(saved.id);
      } finally {
        await client.close();
      }
    } finally {
      abortController.abort();
      const exitCode = await cliPromise;
      expect(exitCode).toBe(0);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("validates --port and supports --help on ownbrain start", async () => {
    let stdout = "";
    let stderr = "";
    const badPortCode = await runCli(["start", "--port", "not-a-port"], {
      io: {
        stdout: (c) => {
          stdout += c;
        },
        stderr: (c) => {
          stderr += c;
        },
      },
      env: { OWNBRAIN_LANG: "vi" },
    });
    expect(badPortCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("not-a-port");

    stdout = "";
    stderr = "";
    const badPublicUrlCode = await runCli(
      ["start", "--public-url", "ftp://invalid.example"],
      {
        io: {
          stdout: (c) => {
            stdout += c;
          },
          stderr: (c) => {
            stderr += c;
          },
        },
        env: { OWNBRAIN_LANG: "vi" },
      },
    );
    expect(badPublicUrlCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("ftp://invalid.example");

    stdout = "";
    stderr = "";
    const helpCode = await runCli(["start", "--help"], {
      io: {
        stdout: (c) => {
          stdout += c;
        },
        stderr: (c) => {
          stderr += c;
        },
      },
      env: { OWNBRAIN_LANG: "en" },
    });
    expect(helpCode).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("ownbrain start");
    expect(stdout).toContain("--public-url");
  });
});
