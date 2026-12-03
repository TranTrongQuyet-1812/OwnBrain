import { D1Adapter, type D1DatabaseLike } from "./adapters/d1.js";
import { detectLanguage, getMessages } from "./i18n/index.js";
import { createHttpApp } from "./server/http-app.js";
import type { AuthRateLimiter, RateLimitStatus } from "./server/rate-limit.js";
import type { UnexpectedErrorSink } from "./server/error-log.js";

/**
 * Minimal structural type for Cloudflare's native Workers Rate Limiting binding (`[[ratelimits]]`).
 */
export interface CloudflareRateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface WorkerEnv {
  DB: D1DatabaseLike;
  AUTH_RATE_LIMITER?: CloudflareRateLimitBinding;
  OWNBRAIN_PUBLIC?: string;
  OWNBRAIN_LANG?: string;
  OWNBRAIN_ALLOWED_ORIGINS?: string;
}

export interface CreateWorkerHandlerOptions {
  now?: () => Date;
  onPublicWarning?: (message: string) => void;
  onUnexpectedError?: UnexpectedErrorSink;
}

/**
 * AuthRateLimiter backed by Cloudflare Workers' native `[[ratelimits]]` binding.
 * Because `createHttpApp` only calls `check()` + `recordFailure()` when authentication
 * has already failed (valid Bearer tokens never enter `rejectFailedAuth`), each `check()`
 * atomically records one failed attempt via `binding.limit({ key })` without using isolate RAM.
 */
export class CloudflareAuthRateLimiter implements AuthRateLimiter {
  private readonly binding: CloudflareRateLimitBinding;
  private readonly periodSeconds: number;

  constructor(binding: CloudflareRateLimitBinding, periodSeconds = 60) {
    this.binding = binding;
    this.periodSeconds = periodSeconds;
  }

  async check(key: string, _nowMs?: number): Promise<RateLimitStatus> {
    const result = await this.binding.limit({ key });
    if (!result.success) {
      return {
        limited: true,
        retryAfterSeconds: this.periodSeconds,
      };
    }
    return { limited: false };
  }

  recordFailure(_key?: string, _nowMs?: number): void {
    // Already counted atomically inside `check()` via Cloudflare `limit({ key })`.
  }
}

function parseAllowedOrigins(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * Creates the Cloudflare Workers fetch handler backed by `D1Adapter`,
 * Cloudflare's native Rate Limiting binding, and the shared Hono HTTP app.
 */
export function createWorkerHandler(options?: CreateWorkerHandlerOptions): {
  fetch(request: Request, env: WorkerEnv): Promise<Response>;
} {
  let initPromise: Promise<void> | null = null;
  let warnedPublic = false;

  const emitPublicWarning =
    options?.onPublicWarning ?? ((msg: string) => console.warn(msg));

  return {
    async fetch(request: Request, env: WorkerEnv): Promise<Response> {
      const adapter = new D1Adapter(env.DB);
      if (!initPromise) {
        initPromise = adapter.init().catch((err) => {
          initPromise = null;
          throw err;
        });
      }
      await initPromise;

      const isPublic = (env.OWNBRAIN_PUBLIC ?? "").trim().toLowerCase() === "true";
      if (isPublic && !warnedPublic) {
        warnedPublic = true;
        const lang = detectLanguage({ OWNBRAIN_LANG: env.OWNBRAIN_LANG });
        const messages = getMessages(lang);
        emitPublicWarning(messages.startPublicWarning);
      }

      const rateLimiter: AuthRateLimiter | undefined = env.AUTH_RATE_LIMITER
        ? new CloudflareAuthRateLimiter(env.AUTH_RATE_LIMITER, 60)
        : undefined;

      const app = createHttpApp({
        adapter,
        now: options?.now,
        allowedOrigins: parseAllowedOrigins(env.OWNBRAIN_ALLOWED_ORIGINS),
        rateLimiter,
        getClientKey: (c) =>
          c.req.header("cf-connecting-ip")?.trim() ||
          c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
          "unknown",
        onUnexpectedError: options?.onUnexpectedError,
      });

      return app.fetch(request);
    },
  };
}

export default createWorkerHandler();
