import type { AuthContext, DeviceToken, StorageAdapter } from "../core/index.js";

export const SESSION_COOKIE_NAME = "ownbrain_session";
export const SESSION_ID_PREFIX = "obs_";
export const DEFAULT_SESSION_TTL_SECONDS = 3600; // 1 hour

const SESSION_RANDOM_BYTES = 32; // 256-bit entropy
const SESSION_ROW_ID_BYTES = 12;
const RAW_SESSION_PATTERN = /^obs_[A-Za-z0-9_-]{43}$/;
const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const textEncoder = new TextEncoder();

export interface IssuedWebSession {
  cookieValue: string;
  csrfToken: string;
  expiresAt: string;
  setCookieHeader: string;
}

export interface VerifiedSession {
  auth: AuthContext;
  csrfToken: string;
  expiresAt: string;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return hex;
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

function generateRawSessionId(): string {
  const bytes = new Uint8Array(SESSION_RANDOM_BYTES);
  crypto.getRandomValues(bytes);
  return `${SESSION_ID_PREFIX}${bytesToBase64Url(bytes)}`;
}

function generateSessionRowId(): string {
  const bytes = new Uint8Array(SESSION_ROW_ID_BYTES);
  crypto.getRandomValues(bytes);
  return `ses_${bytesToHex(bytes)}`;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(input));
  return bytesToHex(new Uint8Array(digest));
}

async function deriveCsrfToken(rawSessionId: string): Promise<string> {
  // Derived with domain separation from the raw cookie secret (never stored in DB),
  // so reading the DB yields neither the cookie nor a valid CSRF token.
  return sha256Hex(`csrf:${rawSessionId}`);
}

/**
 * Constant-time string comparison for fixed-format hex digests / CSRF tokens.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const aBytes = textEncoder.encode(a);
  const bBytes = textEncoder.encode(b);
  if (aBytes.length !== bBytes.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i]! ^ bBytes[i]!;
  }
  return diff === 0;
}

export function extractCookie(
  cookieHeader: string | undefined,
  name: string,
): string | null {
  if (!cookieHeader) {
    return null;
  }
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === name) {
      return part.slice(eqIdx + 1).trim();
    }
  }
  return null;
}

export function buildClearSessionCookieHeader(): string {
  return `${SESSION_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Strict; Path=/api; Max-Age=0`;
}

/**
 * Issues a short-lived server-backed session (`HttpOnly; Secure; SameSite=Strict; Path=/api`).
 * Generates a 256-bit cryptographically random session secret and persists ONLY its SHA-256 hash
 * in `web_sessions` — so read-only access to the database or backups can never forge a session.
 */
export async function createWebSessionCookie(
  adapter: StorageAdapter,
  tokenRecord: DeviceToken,
  now: Date,
  ttlSeconds = DEFAULT_SESSION_TTL_SECONDS,
): Promise<IssuedWebSession> {
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();

  // Opportunistically sweep expired sessions so the table stays bounded.
  await adapter.deleteExpiredWebSessions(nowIso);

  const rawSessionId = generateRawSessionId();
  const sessionHash = await sha256Hex(rawSessionId);
  const csrfToken = await deriveCsrfToken(rawSessionId);

  await adapter.createWebSession({
    id: generateSessionRowId(),
    session_hash: sessionHash,
    token_id: tokenRecord.id,
    expires_at: expiresAt,
    created_at: nowIso,
  });

  const setCookieHeader = `${SESSION_COOKIE_NAME}=${rawSessionId}; HttpOnly; Secure; SameSite=Strict; Path=/api; Max-Age=${ttlSeconds}`;

  return {
    cookieValue: rawSessionId,
    csrfToken,
    expiresAt,
    setCookieHeader,
  };
}

/**
 * Invalidates a session server-side so copied cookies cannot be replayed after logout.
 */
export async function revokeWebSession(
  adapter: StorageAdapter,
  cookieValue: string,
): Promise<boolean> {
  if (!RAW_SESSION_PATTERN.test(cookieValue)) {
    return false;
  }
  const sessionHash = await sha256Hex(cookieValue);
  return adapter.deleteWebSessionByHash(sessionHash);
}

/**
 * Verifies a session cookie against `web_sessions` AND live `device_tokens` on EVERY request:
 * - Rejects malformed, unknown, logged-out, or expired cookies.
 * - Rejects immediately if the backing `device_tokens` row was revoked or expired.
 * - Returns a fresh `AuthContext` matching the backing token's live permissions & scenes.
 */
export async function verifySessionCookie(
  adapter: StorageAdapter,
  cookieValue: string,
  now: Date,
): Promise<VerifiedSession | null> {
  if (!RAW_SESSION_PATTERN.test(cookieValue)) {
    return null;
  }

  const sessionHash = await sha256Hex(cookieValue);
  const sessionRow = await adapter.getWebSessionByHash(sessionHash);
  if (!sessionRow) {
    return null;
  }
  if (!constantTimeEqual(sessionRow.session_hash, sessionHash)) {
    return null;
  }

  const sessionExpMs = Date.parse(sessionRow.expires_at);
  if (Number.isNaN(sessionExpMs) || sessionExpMs <= now.getTime()) {
    await adapter.deleteWebSessionByHash(sessionHash);
    return null;
  }

  const tokens = await adapter.listTokens();
  const tokenRecord = tokens.find((t) => t.id === sessionRow.token_id);
  if (!tokenRecord) {
    return null;
  }
  if (tokenRecord.revoked_at !== null) {
    await adapter.deleteWebSessionsByTokenId(tokenRecord.id);
    return null;
  }
  if (tokenRecord.allowed_scenes.length === 0) {
    return null;
  }
  if (
    tokenRecord.permissions === "admin" &&
    (tokenRecord.allowed_scenes.length !== 1 ||
      tokenRecord.allowed_scenes[0] !== "*")
  ) {
    return null;
  }
  if (tokenRecord.permissions !== "admin" && tokenRecord.expires_at === null) {
    return null;
  }
  if (tokenRecord.expires_at !== null) {
    const tokenExpMs = Date.parse(tokenRecord.expires_at);
    if (Number.isNaN(tokenExpMs) || tokenExpMs <= now.getTime()) {
      return null;
    }
  }

  const csrfToken = await deriveCsrfToken(cookieValue);
  const auth: AuthContext = {
    tokenId: tokenRecord.id,
    name: tokenRecord.name,
    allowedScenes: [...tokenRecord.allowed_scenes],
    permissions: tokenRecord.permissions,
    isLocalStdio: false,
  };

  return {
    auth,
    csrfToken,
    expiresAt: sessionRow.expires_at,
  };
}
