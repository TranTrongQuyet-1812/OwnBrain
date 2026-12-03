import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { parseArgs } from "node:util";
import { SQLiteAdapter } from "../adapters/sqlite.js";
import { formatMessage, type Language, type Messages } from "../i18n/index.js";
import { createHttpApp } from "../server/http-app.js";
import { InMemoryAuthRateLimiter } from "../server/rate-limit.js";
import { resolveDbPath, type CliIo } from "./token.js";

export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const DEFAULT_HTTP_PORT = 3777;

export interface HttpServerStartedInfo {
  host: string;
  port: number;
}

export interface StartCommandDeps {
  io: CliIo;
  messages: Messages;
  lang?: Language;
  env: Record<string, string | undefined>;
  now: () => Date;
  defaultDbPath?: string;
  signal?: AbortSignal;
  onHttpServerStarted?: (info: HttpServerStartedInfo) => void;
}

function extractUnknownOption(message: string): string | null {
  const match = /Unknown option ['"]([^'"]+)['"]/i.exec(message);
  return match?.[1] ?? null;
}

function extractMissingOptionArg(message: string): string | null {
  const match = /Option ['"]([^'"]+)['"].*requires an argument/i.exec(message);
  return match?.[1] ?? null;
}

function parsePort(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim().length === 0) {
    return DEFAULT_HTTP_PORT;
  }
  if (!/^\d+$/.test(raw.trim())) {
    return null;
  }
  const num = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(num) || num < 0 || num > 65535) {
    return null;
  }
  return num;
}

function parseAllowedOrigins(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parsePublicUrl(raw: string | undefined): string | null | undefined {
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function isTruthyFlag(raw: string | undefined): boolean {
  if (!raw) {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export async function runStartCommand(
  args: string[],
  deps: StartCommandDeps,
): Promise<number> {
  let values: {
    host?: string;
    port?: string;
    "public-url"?: string;
    origins?: string;
    db?: string;
    lang?: string;
    help?: boolean;
  };
  let positionals: string[];

  try {
    const parsed = parseArgs({
      args,
      options: {
        host: { type: "string" },
        port: { type: "string" },
        "public-url": { type: "string" },
        origins: { type: "string" },
        db: { type: "string" },
        lang: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (err) {
    const raw = err instanceof Error ? err.message : "Invalid arguments";
    const unknown = extractUnknownOption(raw);
    const missing = extractMissingOptionArg(raw);
    if (unknown) {
      deps.io.stderr(
        `${formatMessage(deps.messages.unknownOption, { option: unknown })}\n`,
      );
    } else if (missing) {
      deps.io.stderr(
        `${formatMessage(deps.messages.missingRequiredOption, { option: missing })}\n`,
      );
    } else {
      deps.io.stderr(
        `${formatMessage(deps.messages.invalidArguments, { detail: raw })}\n`,
      );
    }
    return 1;
  }

  if (values.help) {
    deps.io.stdout(`${deps.messages.startUsage}\n`);
    return 0;
  }

  if (positionals.length > 0) {
    deps.io.stderr(
      `${formatMessage(deps.messages.unknownCommand, { command: positionals[0]! })}\n`,
    );
    deps.io.stderr(`${deps.messages.startUsage}\n`);
    return 1;
  }

  const host =
    values.host?.trim() ||
    deps.env.OWNBRAIN_HOST?.trim() ||
    DEFAULT_HTTP_HOST;
  const rawPort = values.port ?? deps.env.OWNBRAIN_PORT;
  const port = parsePort(rawPort);
  if (port === null) {
    deps.io.stderr(
      `${formatMessage(deps.messages.invalidPort, { port: rawPort ?? "" })}\n`,
    );
    return 1;
  }

  const allowedOrigins = parseAllowedOrigins(
    values.origins ?? deps.env.OWNBRAIN_ALLOWED_ORIGINS,
  );
  const rawPublicUrl = values["public-url"] ?? deps.env.OWNBRAIN_PUBLIC_URL;
  const publicUrl = parsePublicUrl(rawPublicUrl);
  if (publicUrl === null) {
    deps.io.stderr(
      `${formatMessage(deps.messages.invalidPublicUrl, { url: rawPublicUrl ?? "" })}\n`,
    );
    return 1;
  }
  const dbPath = resolveDbPath(values.db, deps.defaultDbPath, deps.env);

  const adapter = new SQLiteAdapter(dbPath);
  await adapter.init();

  // Guide user to create a token if none are active; never auto-create tokens silently.
  const tokens = await adapter.listTokens();
  const nowMs = deps.now().getTime();
  const hasActiveToken = tokens.some(
    (t) =>
      t.revoked_at === null &&
      (t.expires_at === null || new Date(t.expires_at).getTime() > nowMs),
  );
  if (!hasActiveToken) {
    deps.io.stderr(`${deps.messages.startNoTokensHint}\n`);
  }

  const isPublic = isTruthyFlag(deps.env.OWNBRAIN_PUBLIC);
  // Public exposure warning is explicitly triggered by OWNBRAIN_PUBLIC, never guessed from host.
  if (isPublic) {
    deps.io.stderr(`${deps.messages.startPublicWarning}\n`);
  }

  const app = createHttpApp({
    adapter,
    now: deps.now,
    allowedOrigins,
    publicUrl,
    isPublic,
    defaultLang: deps.lang ?? "en",
    rateLimiter: new InMemoryAuthRateLimiter(),
    getClientKey: (c) => {
      try {
        return getConnInfo(c).remote.address ?? "unknown";
      } catch {
        return "unknown";
      }
    },
    onUnexpectedError: (line) => deps.io.stderr(line),
  });

  return new Promise<number>((resolve, reject) => {
    let settled = false;
    let server: ReturnType<typeof serve> | undefined;

    const cleanupSignals = () => {
      if (!deps.signal) {
        process.off("SIGINT", onShutdown);
        process.off("SIGTERM", onShutdown);
      } else {
        deps.signal.removeEventListener("abort", onShutdown);
      }
    };

    const onShutdown = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupSignals();

      const closeServer = () =>
        new Promise<void>((done) => {
          if (!server) {
            done();
            return;
          }
          server.close(() => done());
          (server as { closeIdleConnections?: () => void }).closeIdleConnections?.();
        });

      closeServer()
        .catch(() => {})
        .then(() => adapter.close())
        .catch(() => {})
        .finally(() => resolve(0));
    };

    try {
      server = serve(
        {
          fetch: app.fetch,
          hostname: host,
          port,
        },
        (info) => {
          const boundPort = info.port;
          deps.io.stdout(
            `${formatMessage(deps.messages.startListening, { host, port: boundPort })}\n`,
          );
          deps.onHttpServerStarted?.({ host, port: boundPort });
        },
      );
    } catch (err) {
      cleanupSignals();
      adapter
        .close()
        .catch(() => {})
        .finally(() => reject(err));
      return;
    }

    server.on("error", (err) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupSignals();
      adapter
        .close()
        .catch(() => {})
        .finally(() => reject(err));
    });

    if (deps.signal) {
      if (deps.signal.aborted) {
        onShutdown();
      } else {
        deps.signal.addEventListener("abort", onShutdown, { once: true });
      }
    } else {
      process.once("SIGINT", onShutdown);
      process.once("SIGTERM", onShutdown);
    }
  });
}
