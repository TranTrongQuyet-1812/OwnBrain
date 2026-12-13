import type { Context, Hono } from "hono";
import { ZodError } from "zod";
import {
  abortRestoreTool,
  applyRestoreChunkTool,
  assertTokenManagementPermission,
  assertToolPermission,
  authenticateToken,
  AuthError,
  AuthorizationError,
  clearMemoryTool,
  completeRestoreTool,
  createDeviceToken,
  createTokenInputSchema,
  DuplicateMemoryError,
  ExportConflictError,
  exportMemoryTool,
  forgetMemoryTool,
  getPersonaTool,
  getRestoreStatusTool,
  importMemoryTool,
  InvalidSupersedeError,
  listMemoriesTool,
  MemoryNotFoundError,
  memoryStatusTool,
  MergeConflictRetryError,
  MergeStagingIncompleteError,
  recallTool,
  rememberTool,
  RestoreConflictError,
  RestoreFileInvalidError,
  RestoreInProgressError,
  RestoreTargetNotEmptyError,
  sanitizeTokenForDisplay,
  SecretDetectedError,
  snapshotFingerprintTool,
  startRestoreTool,
  updateMemoryTool,
  verifyRestoreTool,
  type AuthContext,
  type StorageAdapter,
} from "../core/index.js";
import { logUnexpectedError, type UnexpectedErrorSink } from "./error-log.js";
import type { AuthRateLimiter } from "./rate-limit.js";
import {
  buildClearSessionCookieHeader,
  constantTimeEqual,
  createWebSessionCookie,
  DEFAULT_SESSION_TTL_SECONDS,
  extractCookie,
  revokeWebSession,
  SESSION_COOKIE_NAME,
  verifySessionCookie,
} from "./session.js";

export interface RestApiDeps {
  adapter: StorageAdapter;
  now: () => Date;
  allowedOriginSet: ReadonlySet<string>;
  publicOrigin: string | null;
  maxBodyBytes: number;
  importMaxBodyBytes?: number;
  restoreChunkMaxBodyBytes?: number;
  rateLimiter: AuthRateLimiter;
  getClientKey: (c: Context) => string;
  onUnexpectedError?: UnexpectedErrorSink;
  sessionTtlSeconds?: number;
  normalizeOrigin: (origin: string) => string | null;
  hasTokenInUrl: (rawUrl: string) => boolean;
  extractBearerToken: (authHeader: string | undefined) => string | null;
  readBoundedBodyText: (
    req: Request,
    maxBodyBytes: number,
  ) => Promise<{ ok: true; text: string } | { ok: false; tooLarge: true }>;
  withResponseHeaders: (
    response: Response,
    allowedOrigin: string | null,
    allowCredentials?: boolean,
  ) => Response;
}

interface AuthenticatedRestRequest {
  auth: AuthContext;
  authType: "bearer" | "cookie";
  csrfToken?: string;
  sessionExpiresAt?: string;
}

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });
}

function mapCoreErrorToResponse(
  err: unknown,
  onUnexpectedError?: UnexpectedErrorSink,
): Response {
  if (err instanceof AuthorizationError) {
    return jsonResponse(403, { error: err.message, code: err.code });
  }
  if (err instanceof SecretDetectedError) {
    return jsonResponse(400, { error: err.message, code: err.code });
  }
  if (err instanceof DuplicateMemoryError) {
    return jsonResponse(409, { error: err.message, code: err.code });
  }
  if (err instanceof ExportConflictError) {
    return jsonResponse(409, { error: err.message, code: err.code });
  }
  if (err instanceof RestoreInProgressError) {
    return jsonResponse(503, { error: err.message, code: err.code });
  }
  if (err instanceof RestoreTargetNotEmptyError) {
    return jsonResponse(409, { error: err.message, code: err.code });
  }
  if (err instanceof RestoreConflictError) {
    return jsonResponse(409, { error: err.message, code: err.code });
  }
  if (err instanceof RestoreFileInvalidError) {
    return jsonResponse(400, { error: err.message, code: err.code });
  }
  if (err instanceof MergeConflictRetryError) {
    return jsonResponse(409, { error: err.message, code: err.code });
  }
  if (err instanceof MergeStagingIncompleteError) {
    return jsonResponse(409, { error: err.message, code: err.code });
  }
  if (err instanceof MemoryNotFoundError) {
    return jsonResponse(404, { error: err.message, code: err.code });
  }
  if (err instanceof InvalidSupersedeError) {
    return jsonResponse(400, { error: err.message, code: err.code });
  }
  if (err instanceof AuthError) {
    return jsonResponse(400, { error: err.message, code: err.code });
  }
  if (err instanceof ZodError) {
    const summary = err.issues
      .map((issue) =>
        issue.path.length > 0
          ? `${issue.path.join(".")}: ${issue.message}`
          : issue.message,
      )
      .join("; ");
    return jsonResponse(400, { error: summary, code: "VALIDATION_ERROR" });
  }

  logUnexpectedError(err, onUnexpectedError);
  return jsonResponse(500, {
    error: "Internal server error",
    code: "INTERNAL_ERROR",
  });
}

function parseOptionalIntQuery(
  raw: string | undefined,
): number | undefined | "invalid" {
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  if (!/^-?\d+$/.test(raw.trim())) {
    return "invalid";
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(parsed) ? parsed : "invalid";
}

function parseOptionalBoolQuery(
  raw: string | undefined,
): boolean | undefined | "invalid" {
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  const lower = raw.trim().toLowerCase();
  if (lower === "true" || lower === "1") {
    return true;
  }
  if (lower === "false" || lower === "0") {
    return false;
  }
  return "invalid";
}

/**
 * Registers Web UI REST endpoints (`/api/*`) on the shared Hono app.
 * Reuses `src/core/` tools & permission checks directly without duplicating auth rules.
 */
export function registerRestApiRoutes(app: Hono, deps: RestApiDeps): void {
  const sessionTtlSeconds =
    deps.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS;

  const checkOrigin = (
    c: Context,
  ):
    | { ok: true; corsOrigin: string | null }
    | { ok: false; response: Response } => {
    const rawOrigin = c.req.header("origin");
    if (rawOrigin === undefined) {
      return { ok: true, corsOrigin: null };
    }
    const normalized = deps.normalizeOrigin(rawOrigin);
    const requestOrigin = deps.normalizeOrigin(c.req.url);
    if (!normalized) {
      return {
        ok: false,
        response: deps.withResponseHeaders(
          jsonResponse(403, { error: "Origin not allowed" }),
          null,
        ),
      };
    }
    if (
      (requestOrigin && normalized === requestOrigin) ||
      (deps.publicOrigin && normalized === deps.publicOrigin)
    ) {
      // Same-origin browser requests (direct or via explicitly configured TLS reverse proxy publicUrl)
      // are allowed without emitting cross-origin CORS headers. Never trust X-Forwarded-* headers.
      return { ok: true, corsOrigin: null };
    }
    if (deps.allowedOriginSet.has(normalized)) {
      return { ok: true, corsOrigin: normalized };
    }
    return {
      ok: false,
      response: deps.withResponseHeaders(
        jsonResponse(403, { error: "Origin not allowed" }),
        null,
      ),
    };
  };

  const rejectFailedAuth = async (
    c: Context,
    corsOrigin: string | null,
  ): Promise<Response> => {
    const nowMs = deps.now().getTime();
    const clientKey = deps.getClientKey(c);
    const limitStatus = await deps.rateLimiter.check(clientKey, nowMs);
    if (limitStatus.limited) {
      return deps.withResponseHeaders(
        jsonResponse(
          429,
          { error: "Too many authentication attempts" },
          { "Retry-After": String(limitStatus.retryAfterSeconds ?? 60) },
        ),
        corsOrigin,
        corsOrigin !== null,
      );
    }
    await deps.rateLimiter.recordFailure(clientKey, nowMs);
    return deps.withResponseHeaders(
      jsonResponse(401, { error: "Unauthorized" }, { "WWW-Authenticate": "Bearer" }),
      corsOrigin,
      corsOrigin !== null,
    );
  };

  const readJsonBody = async (
    c: Context,
    corsOrigin: string | null,
    limitBytes = deps.maxBodyBytes,
  ): Promise<{ ok: true; data: unknown } | { ok: false; response: Response }> => {
    const bodyResult = await deps.readBoundedBodyText(c.req.raw, limitBytes);
    if (!bodyResult.ok) {
      return {
        ok: false,
        response: deps.withResponseHeaders(
          jsonResponse(413, { error: "Payload too large" }),
          corsOrigin,
          corsOrigin !== null,
        ),
      };
    }
    try {
      const parsed: unknown = JSON.parse(bodyResult.text);
      return { ok: true, data: parsed };
    } catch {
      return {
        ok: false,
        response: deps.withResponseHeaders(
          jsonResponse(400, { error: "Invalid JSON body", code: "INVALID_JSON" }),
          corsOrigin,
          corsOrigin !== null,
        ),
      };
    }
  };

  const authenticateRest = async (
    c: Context,
    corsOrigin: string | null,
  ): Promise<
    | { ok: true; principal: AuthenticatedRestRequest }
    | { ok: false; response: Response }
  > => {
    if (deps.hasTokenInUrl(c.req.url)) {
      return { ok: false, response: await rejectFailedAuth(c, corsOrigin) };
    }

    const currentDate = deps.now();

    // 1. Bearer header takes precedence when present
    const rawBearer = deps.extractBearerToken(c.req.header("authorization"));
    if (rawBearer !== null) {
      try {
        const auth = await authenticateToken(deps.adapter, rawBearer, {
          now: currentDate,
        });
        return { ok: true, principal: { auth, authType: "bearer" } };
      } catch (err) {
        if (err instanceof AuthError) {
          return { ok: false, response: await rejectFailedAuth(c, corsOrigin) };
        }
        throw err;
      }
    }

    // 2. Otherwise check short-lived Q6 session cookie (re-validated against DB on EVERY request)
    const rawCookie = extractCookie(c.req.header("cookie"), SESSION_COOKIE_NAME);
    if (rawCookie) {
      const verified = await verifySessionCookie(
        deps.adapter,
        rawCookie,
        currentDate,
      );
      if (verified) {
        // CSRF protection for cookie-authenticated state-changing requests
        if (STATE_CHANGING_METHODS.has(c.req.method.toUpperCase())) {
          const fetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase();
          if (fetchSite === "cross-site") {
            return {
              ok: false,
              response: deps.withResponseHeaders(
                jsonResponse(403, {
                  error: "Cross-site request blocked",
                  code: "CSRF_FAILED",
                }),
                corsOrigin,
                corsOrigin !== null,
              ),
            };
          }
          const providedCsrf = c.req.header("x-csrf-token")?.trim() ?? "";
          if (
            providedCsrf.length === 0 ||
            !constantTimeEqual(verified.csrfToken, providedCsrf)
          ) {
            return {
              ok: false,
              response: deps.withResponseHeaders(
                jsonResponse(403, {
                  error: "Invalid or missing CSRF token",
                  code: "CSRF_FAILED",
                }),
                corsOrigin,
                corsOrigin !== null,
              ),
            };
          }
        }
        return {
          ok: true,
          principal: {
            auth: verified.auth,
            authType: "cookie",
            csrfToken: verified.csrfToken,
            sessionExpiresAt: verified.expiresAt,
          },
        };
      }
    }

    return { ok: false, response: await rejectFailedAuth(c, corsOrigin) };
  };

  const withRestHandler = (
    handler: (
      c: Context,
      principal: AuthenticatedRestRequest,
      corsOrigin: string | null,
    ) => Promise<Response>,
  ) => {
    return async (c: Context): Promise<Response> => {
      const originCheck = checkOrigin(c);
      if (!originCheck.ok) {
        return originCheck.response;
      }
      const authCheck = await authenticateRest(c, originCheck.corsOrigin);
      if (!authCheck.ok) {
        return authCheck.response;
      }
      try {
        const res = await handler(
          c,
          authCheck.principal,
          originCheck.corsOrigin,
        );
        return deps.withResponseHeaders(
          res,
          originCheck.corsOrigin,
          originCheck.corsOrigin !== null,
        );
      } catch (err) {
        return deps.withResponseHeaders(
          mapCoreErrorToResponse(err, deps.onUnexpectedError),
          originCheck.corsOrigin,
          originCheck.corsOrigin !== null,
        );
      }
    };
  };

  // Preflight for /api/*
  app.options("/api/*", (c) => {
    const originCheck = checkOrigin(c);
    if (!originCheck.ok) {
      return originCheck.response;
    }
    const headers = new Headers({
      "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers":
        "Authorization, Content-Type, X-CSRF-Token",
    });
    return deps.withResponseHeaders(
      new Response(null, { status: 204, headers }),
      originCheck.corsOrigin,
      originCheck.corsOrigin !== null,
    );
  });

  // POST /api/auth/login — exchange valid token once for short-lived HttpOnly/Secure/SameSite=Strict cookie
  app.post("/api/auth/login", async (c) => {
    const originCheck = checkOrigin(c);
    if (!originCheck.ok) {
      return originCheck.response;
    }
    if (deps.hasTokenInUrl(c.req.url)) {
      return rejectFailedAuth(c, originCheck.corsOrigin);
    }
    const fetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase();
    if (fetchSite === "cross-site") {
      return deps.withResponseHeaders(
        jsonResponse(403, {
          error: "Cross-site login blocked",
          code: "CSRF_FAILED",
        }),
        originCheck.corsOrigin,
        originCheck.corsOrigin !== null,
      );
    }
    const contentType = c.req.header("content-type")?.toLowerCase() ?? "";
    if (!contentType.includes("application/json")) {
      return deps.withResponseHeaders(
        jsonResponse(415, { error: "Content-Type must be application/json" }),
        originCheck.corsOrigin,
        originCheck.corsOrigin !== null,
      );
    }

    const bodyCheck = await readJsonBody(c, originCheck.corsOrigin);
    if (!bodyCheck.ok) {
      return bodyCheck.response;
    }
    const rawToken =
      bodyCheck.data &&
      typeof bodyCheck.data === "object" &&
      typeof (bodyCheck.data as { token?: unknown }).token === "string"
        ? (bodyCheck.data as { token: string }).token.trim()
        : "";
    if (!rawToken) {
      return rejectFailedAuth(c, originCheck.corsOrigin);
    }

    const currentDate = deps.now();
    let auth: AuthContext;
    try {
      auth = await authenticateToken(deps.adapter, rawToken, {
        now: currentDate,
      });
    } catch (err) {
      if (err instanceof AuthError) {
        return rejectFailedAuth(c, originCheck.corsOrigin);
      }
      throw err;
    }

    const tokens = await deps.adapter.listTokens();
    const tokenRecord = tokens.find((t) => t.id === auth.tokenId);
    if (!tokenRecord) {
      return rejectFailedAuth(c, originCheck.corsOrigin);
    }

    const signed = await createWebSessionCookie(
      deps.adapter,
      tokenRecord,
      currentDate,
      sessionTtlSeconds,
    );

    return deps.withResponseHeaders(
      jsonResponse(
        200,
        {
          authenticated: true,
          csrf_token: signed.csrfToken,
          expires_at: signed.expiresAt,
          token: {
            id: auth.tokenId,
            name: auth.name,
            permissions: auth.permissions,
            allowed_scenes: auth.allowedScenes,
          },
        },
        { "Set-Cookie": signed.setCookieHeader },
      ),
      originCheck.corsOrigin,
      originCheck.corsOrigin !== null,
    );
  });

  // POST /api/auth/logout — clears the session cookie (enforces CSRF if cookie is active)
  app.post("/api/auth/logout", async (c) => {
    const originCheck = checkOrigin(c);
    if (!originCheck.ok) {
      return originCheck.response;
    }
    const rawCookie = extractCookie(c.req.header("cookie"), SESSION_COOKIE_NAME);
    if (rawCookie) {
      const verified = await verifySessionCookie(
        deps.adapter,
        rawCookie,
        deps.now(),
      );
      if (verified) {
        const fetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase();
        const providedCsrf = c.req.header("x-csrf-token")?.trim() ?? "";
        if (
          fetchSite === "cross-site" ||
          providedCsrf.length === 0 ||
          !constantTimeEqual(verified.csrfToken, providedCsrf)
        ) {
          return deps.withResponseHeaders(
            jsonResponse(403, {
              error: "Invalid or missing CSRF token",
              code: "CSRF_FAILED",
            }),
            originCheck.corsOrigin,
            originCheck.corsOrigin !== null,
          );
        }
        // Invalidate the session row server-side so copied cookies cannot be replayed.
        await revokeWebSession(deps.adapter, rawCookie);
      }
    }
    return deps.withResponseHeaders(
      jsonResponse(
        200,
        { authenticated: false },
        { "Set-Cookie": buildClearSessionCookieHeader() },
      ),
      originCheck.corsOrigin,
      originCheck.corsOrigin !== null,
    );
  });

  // GET /api/auth/session — inspect current session + CSRF token
  app.get(
    "/api/auth/session",
    withRestHandler(async (_c, principal) => {
      return jsonResponse(200, {
        authenticated: true,
        auth_type: principal.authType,
        ...(principal.csrfToken ? { csrf_token: principal.csrfToken } : {}),
        ...(principal.sessionExpiresAt
          ? { expires_at: principal.sessionExpiresAt }
          : {}),
        token: {
          id: principal.auth.tokenId,
          name: principal.auth.name,
          permissions: principal.auth.permissions,
          allowed_scenes: principal.auth.allowedScenes,
        },
      });
    }),
  );

  // GET /api/status — memory stats within token scope
  app.get(
    "/api/status",
    withRestHandler(async (_c, principal) => {
      const res = await memoryStatusTool(
        { adapter: deps.adapter, auth: principal.auth, now: deps.now },
        {},
      );
      return jsonResponse(200, res);
    }),
  );

  // GET /api/persona — deduplicated persona entries within token scope
  app.get(
    "/api/persona",
    withRestHandler(async (c, principal) => {
      const includeSuperseded = parseOptionalBoolQuery(
        c.req.query("include_superseded"),
      );
      if (includeSuperseded === "invalid") {
        return jsonResponse(400, {
          error: "include_superseded must be true or false",
          code: "VALIDATION_ERROR",
        });
      }
      const input: Record<string, unknown> = {};
      const scene = c.req.query("scene");
      if (scene) input.scene = scene;
      if (includeSuperseded !== undefined) {
        input.include_superseded = includeSuperseded;
      }
      const res = await getPersonaTool(
        { adapter: deps.adapter, auth: principal.auth, now: deps.now },
        input,
      );
      return jsonResponse(200, res);
    }),
  );

  // GET /api/memories — timeline & filters
  app.get(
    "/api/memories",
    withRestHandler(async (c, principal) => {
      const limit = parseOptionalIntQuery(c.req.query("limit"));
      const offset = parseOptionalIntQuery(c.req.query("offset"));
      const includeSuperseded = parseOptionalBoolQuery(
        c.req.query("include_superseded"),
      );
      if (limit === "invalid" || offset === "invalid") {
        return jsonResponse(400, {
          error: "limit and offset must be integers",
          code: "VALIDATION_ERROR",
        });
      }
      if (includeSuperseded === "invalid") {
        return jsonResponse(400, {
          error: "include_superseded must be true or false",
          code: "VALIDATION_ERROR",
        });
      }
      const input: Record<string, unknown> = {};
      const scene = c.req.query("scene");
      const type = c.req.query("type");
      const device = c.req.query("device");
      if (scene) input.scene = scene;
      if (type) input.type = type;
      if (device) input.device = device;
      if (includeSuperseded !== undefined) {
        input.include_superseded = includeSuperseded;
      }
      if (limit !== undefined) input.limit = limit;
      if (offset !== undefined) input.offset = offset;

      const res = await listMemoriesTool(
        { adapter: deps.adapter, auth: principal.auth, now: deps.now },
        input,
      );
      return jsonResponse(200, res);
    }),
  );

  // GET /api/memories/search — Vietnamese/English keyword search with current_scene boost
  app.get(
    "/api/memories/search",
    withRestHandler(async (c, principal) => {
      const limit = parseOptionalIntQuery(c.req.query("limit"));
      const includeSuperseded = parseOptionalBoolQuery(
        c.req.query("include_superseded"),
      );
      if (limit === "invalid") {
        return jsonResponse(400, {
          error: "limit must be an integer",
          code: "VALIDATION_ERROR",
        });
      }
      if (includeSuperseded === "invalid") {
        return jsonResponse(400, {
          error: "include_superseded must be true or false",
          code: "VALIDATION_ERROR",
        });
      }
      const input: Record<string, unknown> = {
        query: c.req.query("q") ?? "",
      };
      const scene = c.req.query("scene");
      const currentScene = c.req.query("current_scene");
      const type = c.req.query("type");
      const device = c.req.query("device");
      if (scene) input.scene = scene;
      if (currentScene) input.current_scene = currentScene;
      if (type) input.type = type;
      if (device) input.device = device;
      if (includeSuperseded !== undefined) {
        input.include_superseded = includeSuperseded;
      }
      if (limit !== undefined) input.limit = limit;

      const res = await recallTool(
        { adapter: deps.adapter, auth: principal.auth, now: deps.now },
        input,
      );
      return jsonResponse(200, res);
    }),
  );

  // POST /api/memories — create memory (with Secret Guard & dedup)
  app.post(
    "/api/memories",
    withRestHandler(async (c, principal, corsOrigin) => {
      const bodyCheck = await readJsonBody(c, corsOrigin);
      if (!bodyCheck.ok) {
        return bodyCheck.response;
      }
      const res = await rememberTool(
        { adapter: deps.adapter, auth: principal.auth, now: deps.now },
        bodyCheck.data,
      );
      return jsonResponse(res.duplicate ? 200 : 201, res);
    }),
  );

  // POST /api/memories/clear — admin-only full reset (confirm: true)
  app.post(
    "/api/memories/clear",
    withRestHandler(async (c, principal, corsOrigin) => {
      const bodyCheck = await readJsonBody(c, corsOrigin);
      if (!bodyCheck.ok) {
        return bodyCheck.response;
      }
      const res = await clearMemoryTool(
        { adapter: deps.adapter, auth: principal.auth, now: deps.now },
        bodyCheck.data,
      );
      return jsonResponse(200, res);
    }),
  );

  // PATCH /api/memories/:id — update memory by ID
  app.patch(
    "/api/memories/:id",
    withRestHandler(async (c, principal, corsOrigin) => {
      const bodyCheck = await readJsonBody(c, corsOrigin);
      if (!bodyCheck.ok) {
        return bodyCheck.response;
      }
      if (
        !bodyCheck.data ||
        typeof bodyCheck.data !== "object" ||
        Array.isArray(bodyCheck.data)
      ) {
        return jsonResponse(400, {
          error: "Request body must be a JSON object",
          code: "VALIDATION_ERROR",
        });
      }
      const res = await updateMemoryTool(
        { adapter: deps.adapter, auth: principal.auth, now: deps.now },
        { ...(bodyCheck.data as Record<string, unknown>), id: c.req.param("id") },
      );
      return jsonResponse(200, res);
    }),
  );

  // DELETE /api/memories/:id — delete memory by exact ID
  app.delete(
    "/api/memories/:id",
    withRestHandler(async (c, principal) => {
      const res = await forgetMemoryTool(
        { adapter: deps.adapter, auth: principal.auth, now: deps.now },
        { id: c.req.param("id") },
      );
      return jsonResponse(200, res);
    }),
  );

  // GET /api/export — inline JSON or Markdown export within token scope
  app.get(
    "/api/export",
    withRestHandler(async (c, principal) => {
      const input: Record<string, unknown> = {};
      const format = c.req.query("format");
      const scene = c.req.query("scene");
      if (format) input.format = format;
      if (scene) input.scene = scene;

      const res = await exportMemoryTool(
        { adapter: deps.adapter, auth: principal.auth, now: deps.now },
        input,
      );
      return jsonResponse(200, res);
    }),
  );

  // POST /api/import — admin-only JSON bulk import (checks admin permission BEFORE reading large body)
  app.post(
    "/api/import",
    withRestHandler(async (c, principal, corsOrigin) => {
      assertToolPermission(principal.auth, "import_memory");
      const bodyCheck = await readJsonBody(
        c,
        corsOrigin,
        deps.importMaxBodyBytes ?? deps.maxBodyBytes,
      );
      if (!bodyCheck.ok) {
        return bodyCheck.response;
      }
      const res = await importMemoryTool(
        { adapter: deps.adapter, auth: principal.auth, now: deps.now },
        bodyCheck.data,
      );
      return jsonResponse(200, res);
    }),
  );

  // GET /api/snapshot-fingerprint — admin-only canonical snapshot hash for source-change verification (Q11.8)
  app.get(
    "/api/snapshot-fingerprint",
    withRestHandler(async (c, principal) => {
      const scene = c.req.query("scene");
      const res = await snapshotFingerprintTool(
        { adapter: deps.adapter, auth: principal.auth, now: deps.now },
        scene ? { scene } : {},
      );
      return jsonResponse(200, res);
    }),
  );

  // GET /api/restore/status — admin-only active restore session inspection
  app.get(
    "/api/restore/status",
    withRestHandler(async (_c, principal) => {
      const res = await getRestoreStatusTool({
        adapter: deps.adapter,
        auth: principal.auth,
        now: deps.now,
      });
      return jsonResponse(200, res);
    }),
  );

  // POST /api/restore/start — admin-only start or resume locked restore session (Q11)
  app.post(
    "/api/restore/start",
    withRestHandler(async (c, principal, corsOrigin) => {
      assertToolPermission(principal.auth, "import_memory");
      const bodyCheck = await readJsonBody(c, corsOrigin);
      if (!bodyCheck.ok) {
        return bodyCheck.response;
      }
      const res = await startRestoreTool(
        { adapter: deps.adapter, auth: principal.auth, now: deps.now },
        bodyCheck.data,
      );
      return jsonResponse(200, res);
    }),
  );

  // POST /api/restore/chunk — admin-only apply one bounded restore batch atomically (Q11)
  app.post(
    "/api/restore/chunk",
    withRestHandler(async (c, principal, corsOrigin) => {
      assertToolPermission(principal.auth, "import_memory");
      const bodyCheck = await readJsonBody(
        c,
        corsOrigin,
        deps.restoreChunkMaxBodyBytes ?? deps.maxBodyBytes,
      );
      if (!bodyCheck.ok) {
        return bodyCheck.response;
      }
      const res = await applyRestoreChunkTool(
        { adapter: deps.adapter, auth: principal.auth, now: deps.now },
        bodyCheck.data,
      );
      return jsonResponse(200, res);
    }),
  );

  // POST /api/restore/verify — admin-only verify locked target matches restore manifest
  app.post(
    "/api/restore/verify",
    withRestHandler(async (c, principal, corsOrigin) => {
      assertToolPermission(principal.auth, "import_memory");
      const bodyCheck = await readJsonBody(c, corsOrigin);
      if (!bodyCheck.ok) {
        return bodyCheck.response;
      }
      const res = await verifyRestoreTool(
        { adapter: deps.adapter, auth: principal.auth, now: deps.now },
        bodyCheck.data,
      );
      return jsonResponse(200, res);
    }),
  );

  // POST /api/restore/complete — admin-only unlock target after verify & source check
  app.post(
    "/api/restore/complete",
    withRestHandler(async (c, principal, corsOrigin) => {
      assertToolPermission(principal.auth, "import_memory");
      const bodyCheck = await readJsonBody(c, corsOrigin);
      if (!bodyCheck.ok) {
        return bodyCheck.response;
      }
      const res = await completeRestoreTool(
        { adapter: deps.adapter, auth: principal.auth, now: deps.now },
        bodyCheck.data,
      );
      return jsonResponse(200, res);
    }),
  );

  // POST /api/restore/abort — admin-only rollback active restore and clear partial memories
  app.post(
    "/api/restore/abort",
    withRestHandler(async (c, principal, corsOrigin) => {
      assertToolPermission(principal.auth, "import_memory");
      const bodyCheck = await readJsonBody(c, corsOrigin);
      if (!bodyCheck.ok) {
        return bodyCheck.response;
      }
      const res = await abortRestoreTool(
        { adapter: deps.adapter, auth: principal.auth, now: deps.now },
        bodyCheck.data,
      );
      return jsonResponse(200, res);
    }),
  );

  // GET /api/tokens — admin-only token list (sanitized; never exposes token_hash)
  app.get(
    "/api/tokens",
    withRestHandler(async (_c, principal) => {
      assertTokenManagementPermission(principal.auth);
      const tokens = (await deps.adapter.listTokens()).map(
        sanitizeTokenForDisplay,
      );
      return jsonResponse(200, { items: tokens });
    }),
  );

  // POST /api/tokens — admin-only token creation (raw token returned once)
  app.post(
    "/api/tokens",
    withRestHandler(async (c, principal, corsOrigin) => {
      assertTokenManagementPermission(principal.auth);
      const bodyCheck = await readJsonBody(c, corsOrigin);
      if (!bodyCheck.ok) {
        return bodyCheck.response;
      }
      const parsed = createTokenInputSchema.parse(bodyCheck.data);
      const created = await createDeviceToken(deps.adapter, parsed, {
        now: deps.now(),
      });
      return jsonResponse(201, {
        token: created.token,
        record: created.record,
      });
    }),
  );

  // DELETE /api/tokens/:id — admin-only token revocation
  app.delete(
    "/api/tokens/:id",
    withRestHandler(async (c, principal) => {
      assertTokenManagementPermission(principal.auth);
      const id = c.req.param("id")?.trim() ?? "";
      if (!id) {
        return jsonResponse(400, {
          error: "Missing token ID",
          code: "VALIDATION_ERROR",
        });
      }
      const revoked = await deps.adapter.revokeToken(
        id,
        deps.now().toISOString(),
      );
      if (!revoked) {
        return jsonResponse(404, {
          error: "Token not found or already revoked",
          code: "TOKEN_NOT_FOUND",
        });
      }
      return jsonResponse(200, { revoked: true, id });
    }),
  );
}
