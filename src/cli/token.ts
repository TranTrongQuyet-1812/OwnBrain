import { parseArgs } from "node:util";
import { ZodError } from "zod";
import { getDefaultDbPath, SQLiteAdapter } from "../adapters/sqlite.js";
import {
  AuthError,
  createDeviceToken,
  isoDateTimeSchema,
  MAX_TOKEN_LIFETIME_MS,
  sanitizeTokenForDisplay,
  SecretDetectedError,
  TOKEN_PERMISSIONS,
  type CreateDeviceTokenRecord,
  type PublicDeviceToken,
  type StorageAdapter,
  type TokenPermission,
} from "../core/index.js";
import { formatMessage, type Messages } from "../i18n/index.js";

export interface CliIo {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
}

export interface TokenCommandDeps {
  io: CliIo;
  messages: Messages;
  env: Record<string, string | undefined>;
  now: () => Date;
  defaultDbPath?: string;
}

const DURATION_PATTERN = /^(\d+)([mhd])$/i;
const VALID_PERMISSIONS = new Set<string>(TOKEN_PERMISSIONS);

function parseExpiryValue(raw: string, now: Date): string | null {
  const trimmed = raw.trim();
  const durationMatch = DURATION_PATTERN.exec(trimmed);
  if (durationMatch) {
    const amount = Number.parseInt(durationMatch[1] ?? "0", 10);
    const unit = (durationMatch[2] ?? "").toLowerCase();
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      return null;
    }
    const unitMs =
      unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
    const totalMs = amount * unitMs;
    if (totalMs > MAX_TOKEN_LIFETIME_MS) {
      return null;
    }
    return new Date(now.getTime() + totalMs).toISOString();
  }

  const parsedIso = isoDateTimeSchema.safeParse(trimmed);
  return parsedIso.success ? parsedIso.data : null;
}

export function resolveDbPath(
  flagDb: string | undefined,
  defaultDbPath: string | undefined,
  env: Record<string, string | undefined>,
): string {
  if (flagDb && flagDb.trim().length > 0) {
    return flagDb.trim();
  }
  if (defaultDbPath && defaultDbPath.trim().length > 0) {
    return defaultDbPath.trim();
  }
  if (env.OWNBRAIN_DB_PATH && env.OWNBRAIN_DB_PATH.trim().length > 0) {
    return env.OWNBRAIN_DB_PATH.trim();
  }
  return getDefaultDbPath();
}

function formatTokenStatus(
  token: PublicDeviceToken,
  nowMs: number,
  messages: Messages,
): string {
  if (token.revoked_at !== null) {
    return messages.tokenStatusRevoked;
  }
  if (token.expires_at !== null) {
    const expiresMs = Date.parse(token.expires_at);
    if (Number.isNaN(expiresMs) || expiresMs <= nowMs) {
      return messages.tokenStatusExpired;
    }
  }
  return messages.tokenStatusActive;
}

function writeLine(stream: (chunk: string) => void, line: string): void {
  stream(`${line}\n`);
}

function formatParseArgsError(err: unknown, messages: Messages): string {
  if (err instanceof Error) {
    const code = (err as { code?: string }).code;
    if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      const match = /Unknown option '([^']+)'/.exec(err.message);
      if (match?.[1]) {
        return formatMessage(messages.unknownOption, { option: match[1] });
      }
    }
    return formatMessage(messages.invalidArguments, { detail: err.message });
  }
  return formatMessage(messages.invalidArguments, { detail: "unknown error" });
}

function sqlStringLiteral(value: string | null): string {
  if (value === null) {
    return "NULL";
  }
  return `'${value.replace(/'/g, "''")}'`;
}

function buildTokenInsertSql(record: CreateDeviceTokenRecord): string {
  return [
    "INSERT INTO device_tokens (id, name, token_hash, allowed_scenes, permissions, expires_at, revoked_at, last_used_at, created_at)",
    `VALUES (${sqlStringLiteral(record.id)}, ${sqlStringLiteral(record.name)}, ${sqlStringLiteral(record.token_hash)}, ${sqlStringLiteral(JSON.stringify(record.allowed_scenes))}, ${sqlStringLiteral(record.permissions)}, ${sqlStringLiteral(record.expires_at)}, ${sqlStringLiteral(record.revoked_at)}, ${sqlStringLiteral(record.last_used_at)}, ${sqlStringLiteral(record.created_at)});`,
  ].join("\n");
}

function printCreatedToken(
  stream: (chunk: string) => void,
  record: PublicDeviceToken,
  token: string,
  messages: Messages,
): void {
  writeLine(stream, messages.tokenCreatedHeader);
  writeLine(stream, `  ${messages.tokenFieldId}: ${record.id}`);
  writeLine(stream, `  ${messages.tokenFieldName}: ${record.name}`);
  writeLine(
    stream,
    `  ${messages.tokenFieldPermissions}: ${record.permissions}`,
  );
  writeLine(
    stream,
    `  ${messages.tokenFieldScenes}: ${record.allowed_scenes.join(", ")}`,
  );
  writeLine(
    stream,
    `  ${messages.tokenFieldExpires}: ${record.expires_at ?? messages.tokenNoExpiry}`,
  );
  writeLine(stream, `  ${messages.tokenFieldToken}: ${token}`);
  writeLine(stream, "");
  writeLine(stream, messages.tokenCreatedWarning);
}

function handleTokenCreateError(
  err: unknown,
  permissions: TokenPermission,
  io: CliIo,
  messages: Messages,
): boolean {
  if (err instanceof SecretDetectedError) {
    writeLine(io.stderr, messages.tokenNameContainsSecret);
    return true;
  }
  if (err instanceof AuthError) {
    if (err.code === "INVALID_EXPIRY") {
      writeLine(io.stderr, messages.expiryMustBeFuture);
    } else if (err.code === "INVALID_TOKEN_SCOPE") {
      writeLine(io.stderr, messages.adminRequiresWildcardScenes);
    } else {
      writeLine(
        io.stderr,
        formatMessage(messages.validationFailed, { detail: err.message }),
      );
    }
    return true;
  }
  if (err instanceof ZodError) {
    const firstIssue = err.issues[0];
    const field = firstIssue?.path[0];
    if (field === "expires_at") {
      writeLine(io.stderr, messages.nonAdminRequiresExpiry);
    } else if (field === "permissions") {
      writeLine(io.stderr, messages.invalidPermissions);
    } else if (field === "allowed_scenes" && permissions === "admin") {
      writeLine(io.stderr, messages.adminRequiresWildcardScenes);
    } else if (field === "allowed_scenes") {
      writeLine(io.stderr, messages.emptyScenes);
    } else {
      writeLine(
        io.stderr,
        formatMessage(messages.validationFailed, {
          detail: firstIssue?.message ?? "invalid input",
        }),
      );
    }
    return true;
  }
  return false;
}

async function runTokenCreate(
  args: string[],
  deps: TokenCommandDeps,
): Promise<number> {
  const { io, messages, env, now, defaultDbPath } = deps;

  let parsedArgs;
  try {
    parsedArgs = parseArgs({
      args,
      strict: true,
      allowPositionals: false,
      options: {
        name: { type: "string" },
        scenes: { type: "string" },
        permissions: { type: "string" },
        expires: { type: "string" },
        sql: { type: "boolean" },
        db: { type: "string" },
        lang: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (err) {
    writeLine(io.stderr, formatParseArgsError(err, messages));
    return 1;
  }

  const values = parsedArgs.values;
  if (values.help) {
    writeLine(io.stdout, messages.tokenUsage);
    return 0;
  }

  if (!values.name) {
    writeLine(
      io.stderr,
      formatMessage(messages.missingRequiredOption, { option: "--name" }),
    );
    return 1;
  }
  if (!values.scenes) {
    writeLine(
      io.stderr,
      formatMessage(messages.missingRequiredOption, { option: "--scenes" }),
    );
    return 1;
  }
  if (!values.permissions) {
    writeLine(
      io.stderr,
      formatMessage(messages.missingRequiredOption, { option: "--permissions" }),
    );
    return 1;
  }

  if (!VALID_PERMISSIONS.has(values.permissions)) {
    writeLine(io.stderr, messages.invalidPermissions);
    return 1;
  }
  const permissions = values.permissions as TokenPermission;

  const allowedScenes = values.scenes
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (allowedScenes.length === 0) {
    writeLine(io.stderr, messages.emptyScenes);
    return 1;
  }

  const currentNow = now();
  let expiresAt: string | null = null;
  if (values.expires !== undefined) {
    const resolved = parseExpiryValue(values.expires, currentNow);
    if (resolved === null) {
      writeLine(io.stderr, messages.invalidExpiryFormat);
      return 1;
    }
    expiresAt = resolved;
  } else if (permissions !== "admin") {
    writeLine(io.stderr, messages.nonAdminRequiresExpiry);
    return 1;
  }

  if (values.sql) {
    let capturedRecord: CreateDeviceTokenRecord | null = null;
    const captureAdapter = {
      createToken: async (record: CreateDeviceTokenRecord) => {
        capturedRecord = record;
        return { ...record, allowed_scenes: [...record.allowed_scenes] };
      },
    } as unknown as StorageAdapter;

    try {
      const { token, record } = await createDeviceToken(
        captureAdapter,
        {
          name: values.name,
          allowed_scenes: allowedScenes,
          permissions,
          expires_at: expiresAt,
        },
        { now: currentNow },
      );
      if (!capturedRecord) {
        throw new Error("Failed to build token record");
      }
      // Write ONLY the hash-only SQL statement to stdout so redirecting `> init-admin.sql`
      // never writes the raw token to disk; print the one-time raw token to stderr.
      writeLine(io.stdout, buildTokenInsertSql(capturedRecord));
      printCreatedToken(io.stderr, record, token, messages);
      return 0;
    } catch (err) {
      if (handleTokenCreateError(err, permissions, io, messages)) {
        return 1;
      }
      throw err;
    }
  }

  const dbPath = resolveDbPath(values.db, defaultDbPath, env);
  const adapter = new SQLiteAdapter(dbPath);
  try {
    await adapter.init();
    const created = await createDeviceToken(
      adapter,
      {
        name: values.name,
        allowed_scenes: allowedScenes,
        permissions,
        expires_at: expiresAt,
      },
      { now: currentNow },
    );

    printCreatedToken(io.stdout, created.record, created.token, messages);
    return 0;
  } catch (err) {
    if (handleTokenCreateError(err, permissions, io, messages)) {
      return 1;
    }
    throw err;
  } finally {
    await adapter.close();
  }
}

async function runTokenList(
  args: string[],
  deps: TokenCommandDeps,
): Promise<number> {
  const { io, messages, env, now, defaultDbPath } = deps;

  let parsedArgs;
  try {
    parsedArgs = parseArgs({
      args,
      strict: true,
      allowPositionals: false,
      options: {
        db: { type: "string" },
        lang: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (err) {
    writeLine(io.stderr, formatParseArgsError(err, messages));
    return 1;
  }

  if (parsedArgs.values.help) {
    writeLine(io.stdout, messages.tokenUsage);
    return 0;
  }

  const dbPath = resolveDbPath(parsedArgs.values.db, defaultDbPath, env);
  const adapter = new SQLiteAdapter(dbPath);
  try {
    await adapter.init();
    const rawTokens = await adapter.listTokens();
    if (rawTokens.length === 0) {
      writeLine(io.stdout, messages.tokenListEmpty);
      return 0;
    }

    const nowMs = now().getTime();
    for (const raw of rawTokens) {
      // Strip token_hash explicitly so hashes can never leak into CLI output.
      const token = sanitizeTokenForDisplay(raw);
      const status = formatTokenStatus(token, nowMs, messages);
      writeLine(
        io.stdout,
        [
          `${messages.tokenFieldId}: ${token.id}`,
          `${messages.tokenFieldName}: ${token.name}`,
          `${messages.tokenFieldPermissions}: ${token.permissions}`,
          `${messages.tokenFieldScenes}: ${token.allowed_scenes.join(",")}`,
          `${messages.tokenFieldStatus}: ${status}`,
          `${messages.tokenFieldExpires}: ${token.expires_at ?? messages.tokenNoExpiry}`,
          `${messages.tokenFieldLastUsed}: ${token.last_used_at ?? messages.tokenNeverUsed}`,
        ].join(" | "),
      );
    }
    return 0;
  } finally {
    await adapter.close();
  }
}

async function runTokenRevoke(
  args: string[],
  deps: TokenCommandDeps,
): Promise<number> {
  const { io, messages, env, now, defaultDbPath } = deps;

  let parsedArgs;
  try {
    parsedArgs = parseArgs({
      args,
      strict: true,
      allowPositionals: true,
      options: {
        db: { type: "string" },
        lang: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (err) {
    writeLine(io.stderr, formatParseArgsError(err, messages));
    return 1;
  }

  if (parsedArgs.values.help) {
    writeLine(io.stdout, messages.tokenUsage);
    return 0;
  }

  const tokenId = parsedArgs.positionals[0]?.trim();
  if (!tokenId) {
    writeLine(io.stderr, messages.missingTokenId);
    return 1;
  }

  const dbPath = resolveDbPath(parsedArgs.values.db, defaultDbPath, env);
  const adapter = new SQLiteAdapter(dbPath);
  try {
    await adapter.init();
    const revoked = await adapter.revokeToken(tokenId, now().toISOString());
    if (!revoked) {
      writeLine(
        io.stderr,
        formatMessage(messages.tokenRevokeNotFound, { id: tokenId }),
      );
      return 1;
    }
    writeLine(
      io.stdout,
      formatMessage(messages.tokenRevokedSuccess, { id: tokenId }),
    );
    return 0;
  } finally {
    await adapter.close();
  }
}

export async function runInitAdminCommand(
  args: string[],
  deps: TokenCommandDeps,
): Promise<number> {
  const { io, messages, env, now, defaultDbPath } = deps;

  let parsedArgs;
  try {
    parsedArgs = parseArgs({
      args,
      strict: true,
      allowPositionals: false,
      options: {
        name: { type: "string" },
        expires: { type: "string" },
        db: { type: "string" },
        lang: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (err) {
    writeLine(io.stderr, formatParseArgsError(err, messages));
    return 1;
  }

  const values = parsedArgs.values;
  if (values.help) {
    writeLine(io.stdout, messages.initAdminUsage);
    return 0;
  }

  const currentNow = now();
  const nowMs = currentNow.getTime();
  const tokenName = (values.name ?? "admin").trim() || "admin";

  let expiresAt: string | null = null;
  if (values.expires !== undefined) {
    const resolved = parseExpiryValue(values.expires, currentNow);
    if (resolved === null) {
      writeLine(io.stderr, messages.invalidExpiryFormat);
      return 1;
    }
    expiresAt = resolved;
  }

  const dbPath = resolveDbPath(values.db, defaultDbPath, env);
  const adapter = new SQLiteAdapter(dbPath);
  try {
    await adapter.init();
    const existingTokens = await adapter.listTokens();
    const activeAdmin = existingTokens.find((tok) => {
      if (tok.permissions !== "admin" || tok.revoked_at !== null) {
        return false;
      }
      if (tok.expires_at === null) {
        return true;
      }
      const expMs = Date.parse(tok.expires_at);
      return !Number.isNaN(expMs) && expMs > nowMs;
    });

    if (activeAdmin) {
      writeLine(
        io.stderr,
        formatMessage(messages.initAdminAlreadyExists, {
          id: activeAdmin.id,
          name: activeAdmin.name,
        }),
      );
      return 1;
    }

    const created = await createDeviceToken(
      adapter,
      {
        name: tokenName,
        allowed_scenes: ["*"],
        permissions: "admin",
        expires_at: expiresAt,
      },
      { now: currentNow },
    );

    printCreatedToken(io.stdout, created.record, created.token, messages);
    return 0;
  } catch (err) {
    if (handleTokenCreateError(err, "admin", io, messages)) {
      return 1;
    }
    throw err;
  } finally {
    await adapter.close();
  }
}

export async function runTokenCommand(
  args: string[],
  deps: TokenCommandDeps,
): Promise<number> {
  const { io, messages } = deps;
  const subcommand = args[0];

  if (!subcommand || subcommand === "-h" || subcommand === "--help") {
    writeLine(io.stdout, messages.tokenUsage);
    return 0;
  }

  const rest = args.slice(1);
  if (subcommand === "create") {
    return runTokenCreate(rest, deps);
  }
  if (subcommand === "list") {
    return runTokenList(rest, deps);
  }
  if (subcommand === "revoke") {
    return runTokenRevoke(rest, deps);
  }

  writeLine(
    io.stderr,
    formatMessage(messages.unknownSubcommand, { subcommand }),
  );
  writeLine(io.stderr, messages.tokenUsage);
  return 1;
}
