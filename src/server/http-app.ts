import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono, type Context } from "hono";
import {
  authenticateToken,
  AuthError,
  TOKEN_PREFIX,
  type StorageAdapter,
} from "../core/index.js";
import { logUnexpectedError, type UnexpectedErrorSink } from "./error-log.js";
import { createOwnBrainMcpServer } from "./mcp-server.js";
import {
  InMemoryAuthRateLimiter,
  type AuthRateLimiter,
} from "./rate-limit.js";
import { registerRestApiRoutes } from "./rest-api.js";
import { registerWebUiRoutes } from "./web-ui.js";
import type { Language } from "../i18n/index.js";

export const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_IMPORT_MAX_BODY_BYTES = 32 * 1024 * 1024; // 32 MiB (admin-only /api/import)
export const DEFAULT_RESTORE_CHUNK_MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB (admin-only /api/restore/chunk)

const URL_TOKEN_PARAM_NAMES = new Set([
  "token",
  "access_token",
  "api_key",
  "apikey",
  "auth",
  "authorization",
  "bearer",
  "key",
]);

const BEARER_HEADER_PATTERN = /^Bearer\s+(\S+)$/i;

export interface HttpAppOptions {
  adapter: StorageAdapter;
  now?: () => Date;
  allowedOrigins?: readonly string[];
  /**
   * Explicit external origin when OwnBrain runs behind a TLS-terminating reverse proxy
   * (e.g. `https://brain.tailnet.ts.net` for Tailscale serve / cloudflared / nginx).
   * Treated as same-origin for Web UI requests without ever trusting `X-Forwarded-*` headers.
   */
  publicUrl?: string;
  /** Whether `OWNBRAIN_PUBLIC=true` is enabled (displays bilingual security warning in Web UI). */
  isPublic?: boolean;
  /** Default UI language (`"en"` | `"vi"`). */
  defaultLang?: Language;
  maxBodyBytes?: number;
  importMaxBodyBytes?: number;
  restoreChunkMaxBodyBytes?: number;
  rateLimiter?: AuthRateLimiter;
  getClientKey?: (c: Context) => string;
  onUnexpectedError?: UnexpectedErrorSink;
}

function normalizeOrigin(origin: string): string | null {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function hasTokenInUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    for (const [key, value] of parsed.searchParams.entries()) {
      if (URL_TOKEN_PARAM_NAMES.has(key.toLowerCase())) {
        return true;
      }
      if (value.toLowerCase().startsWith(TOKEN_PREFIX)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) {
    return null;
  }
  const match = BEARER_HEADER_PATTERN.exec(authHeader.trim());
  return match?.[1] ?? null;
}

function unauthorizedResponse(): Response {
  return new Response(JSON.stringify({ error: "Unauthorized" }), {
    status: 401,
    headers: {
      "Content-Type": "application/json",
      "WWW-Authenticate": "Bearer",
    },
  });
}

function withResponseHeaders(
  response: Response,
  allowedOrigin: string | null,
  allowCredentials = false,
): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  if (!headers.has("Content-Security-Policy")) {
    headers.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  }

  if (allowedOrigin) {
    headers.set("Access-Control-Allow-Origin", allowedOrigin);
    if (allowCredentials) {
      headers.set("Access-Control-Allow-Credentials", "true");
    }
    const existingVary = headers.get("Vary");
    if (!existingVary) {
      headers.set("Vary", "Origin");
    } else if (!existingVary.toLowerCase().includes("origin")) {
      headers.set("Vary", `${existingVary}, Origin`);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function readBoundedBodyText(
  req: Request,
  maxBodyBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; tooLarge: true }> {
  const declaredLength = req.headers.get("content-length");
  if (declaredLength !== null) {
    const parsed = Number.parseInt(declaredLength, 10);
    if (Number.isFinite(parsed) && parsed > maxBodyBytes) {
      return { ok: false, tooLarge: true };
    }
  }

  if (!req.body) {
    return { ok: true, text: "" };
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBodyBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder("utf-8").decode(combined) };
}

/**
 * Runtime-agnostic Hono HTTP app serving stateless `POST /mcp` over
 * WebStandardStreamableHTTPServerTransport (works on both Node.js and Cloudflare Workers).
 */
export function createHttpApp(options: HttpAppOptions): Hono {
  const app = new Hono();
  const now = options.now ?? (() => new Date());
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const importMaxBodyBytes =
    options.importMaxBodyBytes ??
    Math.max(maxBodyBytes, DEFAULT_IMPORT_MAX_BODY_BYTES);
  const restoreChunkMaxBodyBytes =
    options.restoreChunkMaxBodyBytes ??
    Math.max(maxBodyBytes, DEFAULT_RESTORE_CHUNK_MAX_BODY_BYTES);
  const rateLimiter = options.rateLimiter ?? new InMemoryAuthRateLimiter();
  const getClientKey = options.getClientKey ?? (() => "unknown");
  const onUnexpectedError = options.onUnexpectedError;

  const allowedOriginSet = new Set<string>();
  for (const rawOrigin of options.allowedOrigins ?? []) {
    const normalized = normalizeOrigin(rawOrigin);
    if (normalized) {
      allowedOriginSet.add(normalized);
    }
  }
  const publicOrigin = options.publicUrl
    ? normalizeOrigin(options.publicUrl)
    : null;

  // Global error handler: never expose stack traces or sensitive values; log only name + code.
  app.onError((err) => {
    logUnexpectedError(err, onUnexpectedError);
    return withResponseHeaders(
      new Response(JSON.stringify({ error: "Internal server error" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }),
      null,
    );
  });

  app.notFound(() =>
    withResponseHeaders(
      new Response(JSON.stringify({ error: "Not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      }),
      null,
    ),
  );

  app.all("/mcp", async (c) => {
    // 1. Origin policy: absent Origin is allowed; present Origin must be explicitly whitelisted.
    const rawOrigin = c.req.header("origin");
    let matchedOrigin: string | null = null;
    if (rawOrigin !== undefined) {
      const normalized = normalizeOrigin(rawOrigin);
      if (!normalized || !allowedOriginSet.has(normalized)) {
        return withResponseHeaders(
          new Response(JSON.stringify({ error: "Origin not allowed" }), {
            status: 403,
            headers: { "Content-Type": "application/json" },
          }),
          null,
        );
      }
      matchedOrigin = normalized;
    }

    if (c.req.method === "OPTIONS") {
      const headers = new Headers({
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers":
          "Authorization, Content-Type, Accept, MCP-Protocol-Version",
      });
      return withResponseHeaders(
        new Response(null, { status: 204, headers }),
        matchedOrigin,
      );
    }

    if (c.req.method !== "POST") {
      const res = new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405,
        headers: {
          "Content-Type": "application/json",
          Allow: "POST, OPTIONS",
        },
      });
      return withResponseHeaders(res, matchedOrigin);
    }

    // 2. Authenticate Bearer token on EVERY request first (never cache AuthContext across requests).
    // Valid tokens always pass through so shared NAT / Tunnel / reverse proxy IPs cannot be locked out;
    // only failed auth attempts are rate-limited (returning 429 once the threshold is exceeded).
    const currentDate = now();
    const nowMs = currentDate.getTime();
    const clientKey = getClientKey(c);

    const rejectFailedAuth = async (): Promise<Response> => {
      const limitStatus = await rateLimiter.check(clientKey, nowMs);
      if (limitStatus.limited) {
        const res = new Response(
          JSON.stringify({ error: "Too many authentication attempts" }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": String(limitStatus.retryAfterSeconds ?? 60),
            },
          },
        );
        return withResponseHeaders(res, matchedOrigin);
      }
      await rateLimiter.recordFailure(clientKey, nowMs);
      return withResponseHeaders(unauthorizedResponse(), matchedOrigin);
    };

    if (hasTokenInUrl(c.req.url)) {
      return rejectFailedAuth();
    }

    const rawToken = extractBearerToken(c.req.header("authorization"));
    if (!rawToken) {
      return rejectFailedAuth();
    }

    let auth;
    try {
      auth = await authenticateToken(options.adapter, rawToken, {
        now: currentDate,
      });
    } catch (err) {
      if (err instanceof AuthError) {
        return rejectFailedAuth();
      }
      throw err;
    }

    // 4. Enforce strict body size limit before parsing JSON (covers both Content-Length and chunked streams).
    const bodyResult = await readBoundedBodyText(c.req.raw, maxBodyBytes);
    if (!bodyResult.ok) {
      const res = new Response(JSON.stringify({ error: "Payload too large" }), {
        status: 413,
        headers: { "Content-Type": "application/json" },
      });
      return withResponseHeaders(res, matchedOrigin);
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(bodyResult.text);
    } catch {
      const res = new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32700, message: "Parse error: Invalid JSON" },
          id: null,
        }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        },
      );
      return withResponseHeaders(res, matchedOrigin);
    }

    // 5. Stateless per-request MCP server & transport (never caches AuthContext across requests).
    const mcpServer = createOwnBrainMcpServer(
      { adapter: options.adapter, auth, now },
      {
        onUnexpectedError,
        defaultClient: c.req.header("user-agent"),
      },
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: maxBodyBytes,
    });

    await mcpServer.connect(transport);
    try {
      const mcpResponse = await transport.handleRequest(c.req.raw, {
        parsedBody,
      });
      return withResponseHeaders(mcpResponse, matchedOrigin);
    } finally {
      await mcpServer.close().catch(() => {});
    }
  });

  registerWebUiRoutes(app, {
    isPublic: Boolean(options.isPublic),
    defaultLang: options.defaultLang ?? "en",
  });

  registerRestApiRoutes(app, {
    adapter: options.adapter,
    now,
    allowedOriginSet,
    publicOrigin,
    maxBodyBytes,
    importMaxBodyBytes,
    restoreChunkMaxBodyBytes,
    rateLimiter,
    getClientKey,
    onUnexpectedError,
    normalizeOrigin,
    hasTokenInUrl,
    extractBearerToken,
    readBoundedBodyText,
    withResponseHeaders,
  });

  return app;
}
