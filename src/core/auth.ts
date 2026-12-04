import { canonicalizeScene } from "./normalize.js";
import { createTokenInputSchema, type CreateTokenInput } from "./schemas.js";
import { assertNoSecret } from "./secret-guard.js";
import type { StorageAdapter } from "./storage.js";
import {
  WILDCARD_SCENE,
  type AuthContext,
  type DeviceToken,
  type McpToolName,
  type TokenPermission,
} from "./types.js";

export const TOKEN_PREFIX = "ob_";
export const MAX_TOKEN_LIFETIME_DAYS = 3650;
export const MAX_TOKEN_LIFETIME_MS =
  MAX_TOKEN_LIFETIME_DAYS * 24 * 60 * 60 * 1000;
const TOKEN_RANDOM_BYTES = 32; // 256-bit entropy
const TOKEN_ID_RANDOM_BYTES = 12;
const RAW_TOKEN_PATTERN = /^ob_[A-Za-z0-9_-]{32,128}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;
const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export type AuthErrorCode =
  | "INVALID_TOKEN"
  | "TOKEN_EXPIRED"
  | "TOKEN_REVOKED"
  | "INVALID_TOKEN_SCOPE"
  | "INVALID_EXPIRY";

export class AuthError extends Error {
  readonly code: AuthErrorCode;

  constructor(code: AuthErrorCode, message: string) {
    super(message);
    this.name = "AuthError";
    this.code = code;
  }
}

export type AuthorizationErrorCode = "FORBIDDEN_PERMISSION" | "FORBIDDEN_SCENE";

export class AuthorizationError extends Error {
  readonly code: AuthorizationErrorCode;

  constructor(code: AuthorizationErrorCode, message: string) {
    super(message);
    this.name = "AuthorizationError";
    this.code = code;
  }
}

export type PublicDeviceToken = Omit<DeviceToken, "token_hash">;

export interface CreatedDeviceToken {
  /** Plaintext token shown exactly once at creation time. */
  token: string;
  /** Stored metadata with `token_hash` omitted. */
  record: PublicDeviceToken;
}

/**
 * Q2 permission matrix: single source of truth for all 10 MCP tools.
 */
export const TOOL_REQUIRED_PERMISSION: Readonly<
  Record<McpToolName, TokenPermission>
> = {
  recall: "read",
  list_memories: "read",
  get_persona: "read",
  memory_status: "read",
  export_memory: "read",
  remember: "read_write",
  update_memory: "read_write",
  forget_memory: "read_write",
  import_memory: "admin",
  clear_memory: "admin",
};

const PERMISSION_RANK: Readonly<Record<TokenPermission, number>> = {
  read: 1,
  read_write: 2,
  admin: 3,
};

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return hex;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!SHA256_HEX_PATTERN.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const remaining = bytes.length - i;

    out += BASE64URL_ALPHABET[b0 >> 2];
    out += BASE64URL_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    if (remaining > 1) {
      out += BASE64URL_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)];
    }
    if (remaining > 2) {
      out += BASE64URL_ALPHABET[b2 & 0x3f];
    }
  }
  return out;
}

function isExactAdminWildcardScope(scenes: readonly string[]): boolean {
  return scenes.length === 1 && scenes[0] === WILDCARD_SCENE;
}

function isValidAuthContextScope(auth: AuthContext): boolean {
  if (auth.allowedScenes.length === 0) {
    return false;
  }
  if (auth.permissions === "admin") {
    return isExactAdminWildcardScope(auth.allowedScenes);
  }
  return true;
}

/**
 * Generates a 256-bit cryptographically random OwnBrain token (`ob_<base64url>`).
 * Uses Web Crypto so it works identically on Node 22.16+ and Cloudflare Workers.
 */
export function generateRawToken(): string {
  const bytes = new Uint8Array(TOKEN_RANDOM_BYTES);
  crypto.getRandomValues(bytes);
  return `${TOKEN_PREFIX}${bytesToBase64Url(bytes)}`;
}

function generateTokenId(): string {
  const bytes = new Uint8Array(TOKEN_ID_RANDOM_BYTES);
  crypto.getRandomValues(bytes);
  return `tok_${bytesToHex(bytes)}`;
}

/**
 * Computes the canonical lowercase hex SHA-256 digest of a raw token.
 */
export async function hashToken(rawToken: string): Promise<string> {
  const encoded = new TextEncoder().encode(rawToken);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Constant-time byte array comparison. Uses Cloudflare Workers' native
 * `crypto.subtle.timingSafeEqual` when available and falls back to a
 * branchless XOR accumulation over equal-length buffers.
 */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }

  const subtleWithTse = crypto.subtle as {
    timingSafeEqual?: (left: Uint8Array, right: Uint8Array) => boolean;
  };
  if (typeof subtleWithTse.timingSafeEqual === "function") {
    return subtleWithTse.timingSafeEqual(a, b);
  }

  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

export function sanitizeTokenForDisplay(token: DeviceToken): PublicDeviceToken {
  const { token_hash: _omitted, ...publicRecord } = token;
  return {
    ...publicRecord,
    allowed_scenes: [...publicRecord.allowed_scenes],
  };
}

/**
 * Creates a local stdio auth context with full admin privileges (per Q2).
 */
export function createLocalStdioAuthContext(): AuthContext {
  return {
    tokenId: null,
    name: "local-stdio",
    permissions: "admin",
    allowedScenes: [WILDCARD_SCENE],
    isLocalStdio: true,
  };
}

export async function createDeviceToken(
  adapter: StorageAdapter,
  rawInput: unknown,
  options?: { now?: Date },
): Promise<CreatedDeviceToken> {
  const parsed: CreateTokenInput = createTokenInputSchema.parse(rawInput);
  // Prevent accidental secrets from being stored in plaintext token names.
  assertNoSecret(parsed.name);
  const now = options?.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  const expiresAt = parsed.expires_at ?? null;
  if (expiresAt !== null) {
    const expiresMs = Date.parse(expiresAt);
    if (Number.isNaN(expiresMs) || expiresMs <= nowMs) {
      throw new AuthError(
        "INVALID_EXPIRY",
        "Token expires_at must be in the future",
      );
    }
    if (expiresMs - nowMs > MAX_TOKEN_LIFETIME_MS) {
      throw new AuthError(
        "INVALID_EXPIRY",
        `Token expires_at cannot exceed ${MAX_TOKEN_LIFETIME_DAYS} days`,
      );
    }
  }

  const seenSceneKeys = new Set<string>();
  const uniqueScenes: string[] = [];
  for (const s of parsed.allowed_scenes) {
    const key = s === WILDCARD_SCENE ? WILDCARD_SCENE : canonicalizeScene(s);
    if (!seenSceneKeys.has(key)) {
      seenSceneKeys.add(key);
      uniqueScenes.push(s);
    }
  }
  if (parsed.permissions === "admin" && !isExactAdminWildcardScope(uniqueScenes)) {
    throw new AuthError(
      "INVALID_TOKEN_SCOPE",
      'Admin tokens must have allowed_scenes set to ["*"]',
    );
  }

  const rawToken = generateRawToken();
  const tokenHash = await hashToken(rawToken);
  const saved = await adapter.createToken({
    id: generateTokenId(),
    name: parsed.name,
    token_hash: tokenHash,
    allowed_scenes: uniqueScenes,
    permissions: parsed.permissions,
    expires_at: expiresAt,
    revoked_at: null,
    last_used_at: null,
    created_at: nowIso,
  });

  return {
    token: rawToken,
    record: sanitizeTokenForDisplay(saved),
  };
}

export interface AuthenticateTokenOptions {
  now?: Date;
  compareBytes?: (a: Uint8Array, b: Uint8Array) => boolean;
}

/**
 * Authenticates a plaintext device token against storage using SHA-256 and
 * constant-time comparison. Rejects missing, malformed, revoked, expired,
 * or structurally invalid tokens (including admin tokens without `["*"]`).
 */
export async function authenticateToken(
  adapter: StorageAdapter,
  rawToken: string,
  options?: AuthenticateTokenOptions,
): Promise<AuthContext> {
  if (!RAW_TOKEN_PATTERN.test(rawToken)) {
    throw new AuthError("INVALID_TOKEN", "Invalid or missing device token");
  }

  const computedHash = await hashToken(rawToken);
  const computedBytes = hexToBytes(computedHash);
  const stored = await adapter.getTokenByHash(computedHash);
  if (!stored || !computedBytes) {
    throw new AuthError("INVALID_TOKEN", "Invalid or missing device token");
  }

  const storedBytes = hexToBytes(stored.token_hash);
  const compare = options?.compareBytes ?? timingSafeEqual;
  if (!storedBytes || !compare(computedBytes, storedBytes)) {
    throw new AuthError("INVALID_TOKEN", "Invalid or missing device token");
  }

  if (stored.revoked_at !== null) {
    throw new AuthError("TOKEN_REVOKED", "Device token has been revoked");
  }

  if (stored.allowed_scenes.length === 0) {
    throw new AuthError("INVALID_TOKEN_SCOPE", "Device token has invalid scene scope");
  }

  if (
    stored.permissions === "admin" &&
    !isExactAdminWildcardScope(stored.allowed_scenes)
  ) {
    throw new AuthError(
      "INVALID_TOKEN_SCOPE",
      'Admin token must have allowed_scenes set to ["*"]',
    );
  }

  if (stored.permissions !== "admin" && stored.expires_at === null) {
    throw new AuthError("INVALID_TOKEN", "Non-admin device token is missing expires_at");
  }

  const now = options?.now ?? new Date();
  if (stored.expires_at !== null) {
    const expiresMs = Date.parse(stored.expires_at);
    if (Number.isNaN(expiresMs) || expiresMs <= now.getTime()) {
      throw new AuthError("TOKEN_EXPIRED", "Device token has expired");
    }
  }

  await adapter.touchTokenLastUsed(stored.id, now.toISOString());

  return {
    tokenId: stored.id,
    name: stored.name,
    permissions: stored.permissions,
    allowedScenes: [...stored.allowed_scenes],
    isLocalStdio: false,
  };
}

export function hasPermission(
  auth: AuthContext,
  required: TokenPermission,
): boolean {
  if (!isValidAuthContextScope(auth)) {
    return false;
  }
  return PERMISSION_RANK[auth.permissions] >= PERMISSION_RANK[required];
}

export function assertPermission(
  auth: AuthContext,
  required: TokenPermission,
): void {
  if (!hasPermission(auth, required)) {
    throw new AuthorizationError(
      "FORBIDDEN_PERMISSION",
      `Insufficient permissions: requires "${required}"`,
    );
  }
}

export function assertToolPermission(
  auth: AuthContext,
  tool: McpToolName,
): void {
  assertPermission(auth, TOOL_REQUIRED_PERMISSION[tool]);
}

export function assertTokenManagementPermission(auth: AuthContext): void {
  assertPermission(auth, "admin");
}

/**
 * Checks whether `auth` may access `scene` (per Q1: `General` is NOT
 * implicitly opened and must be explicitly listed or covered by `"*"`).
 */
export function canAccessScene(auth: AuthContext, scene: string): boolean {
  if (!isValidAuthContextScope(auth)) {
    return false;
  }
  if (auth.allowedScenes.includes(WILDCARD_SCENE)) {
    return true;
  }
  const targetKey = canonicalizeScene(scene);
  return auth.allowedScenes.some(
    (allowed) => canonicalizeScene(allowed) === targetKey,
  );
}

export function assertSceneAccess(auth: AuthContext, scene: string): void {
  if (!canAccessScene(auth, scene)) {
    const allowedList = isValidAuthContextScope(auth)
      ? auth.allowedScenes.join(", ")
      : "none";
    // Never echo the requested scene name so secrets passed in `scene` cannot leak into errors/logs.
    throw new AuthorizationError(
      "FORBIDDEN_SCENE",
      `Access to requested scene is forbidden by token scope (allowed scenes: ${allowedList})`,
    );
  }
}

/**
 * Moving a memory from `fromScene` to `toScene` requires access to both scenes.
 */
export function assertSceneMoveAccess(
  auth: AuthContext,
  fromScene: string,
  toScene: string,
): void {
  assertSceneAccess(auth, fromScene);
  assertSceneAccess(auth, toScene);
}

/**
 * Resolves the effective scene scope to pass into `StorageAdapter` queries.
 * When `requestedScene` is specified, verifies access and returns a 1-element
 * array; otherwise returns the token's full `allowedScenes`.
 */
export function resolveAllowedScenes(
  auth: AuthContext,
  requestedScene?: string,
): readonly string[] {
  if (!isValidAuthContextScope(auth)) {
    throw new AuthorizationError(
      "FORBIDDEN_SCENE",
      "Invalid token scene scope",
    );
  }
  if (requestedScene !== undefined) {
    assertSceneAccess(auth, requestedScene);
    return [requestedScene.normalize("NFC")];
  }
  return auth.allowedScenes.map((scene) => scene.normalize("NFC"));
}
