import type { AuthContext, DeviceToken, StorageAdapter } from "../core/index.js";

export const SESSION_COOKIE_NAME = "ownbrain_session";
export const DEFAULT_SESSION_TTL_SECONDS = 3600; // 1 hour

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

interface SessionPayload {
  tid: string;
  exp: number;
  nonce: string;
}

export interface SignedSession {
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

function toBase64Url(input: string): string {
  const bytes = textEncoder.encode(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(input: string): string | null {
  try {
    const padded = input.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (padded.length % 4)) % 4;
    const binary = atob(padded + "=".repeat(padLen));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return textDecoder.decode(bytes);
  } catch {
    return null;
  }
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

async function hmacSha256Hex(keyMaterial: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(keyMaterial),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, textEncoder.encode(data));
  return bytesToHex(new Uint8Array(sig));
}

/**
 * Constant-time string comparison for fixed-format hex MACs / CSRF tokens.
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
 * Issues a short-lived signed session cookie (`HttpOnly; Secure; SameSite=Strict; Path=/api`)
 * keyed by the server-side `token_hash` (never places the raw token or `token_hash` inside
 * the cookie). Because verification re-reads the backing token on every request, revoking
 * the token immediately kills every session derived from it.
 */
export async function signSessionCookie(
  tokenRecord: DeviceToken,
  now: Date,
  ttlSeconds = DEFAULT_SESSION_TTL_SECONDS,
): Promise<SignedSession> {
  const expMs = now.getTime() + ttlSeconds * 1000;
  const payload: SessionPayload = {
    tid: tokenRecord.id,
    exp: expMs,
    nonce: randomHex(16),
  };
  const payloadB64 = toBase64Url(JSON.stringify(payload));
  const sig = await hmacSha256Hex(tokenRecord.token_hash, `sess:${payloadB64}`);
  const csrfToken = await hmacSha256Hex(
    tokenRecord.token_hash,
    `csrf:${payloadB64}`,
  );
  const cookieValue = `${payloadB64}.${sig}`;
  const setCookieHeader = `${SESSION_COOKIE_NAME}=${cookieValue}; HttpOnly; Secure; SameSite=Strict; Path=/api; Max-Age=${ttlSeconds}`;

  return {
    cookieValue,
    csrfToken,
    expiresAt: new Date(expMs).toISOString(),
    setCookieHeader,
  };
}

/**
 * Verifies a session cookie against live storage on EVERY request:
 * - Rejects malformed, tampered, or expired cookies.
 * - Rejects immediately if the backing `device_tokens` row was revoked or expired.
 * - Returns a fresh `AuthContext` matching the backing token's live permissions & scenes.
 */
export async function verifySessionCookie(
  adapter: StorageAdapter,
  cookieValue: string,
  now: Date,
): Promise<VerifiedSession | null> {
  const dotIdx = cookieValue.indexOf(".");
  if (dotIdx <= 0 || dotIdx !== cookieValue.lastIndexOf(".")) {
    return null;
  }
  const payloadB64 = cookieValue.slice(0, dotIdx);
  const providedSig = cookieValue.slice(dotIdx + 1);
  if (!payloadB64 || !providedSig) {
    return null;
  }

  const decodedText = fromBase64Url(payloadB64);
  if (!decodedText) {
    return null;
  }

  let payload: Partial<SessionPayload>;
  try {
    payload = JSON.parse(decodedText) as Partial<SessionPayload>;
  } catch {
    return null;
  }

  if (
    typeof payload.tid !== "string" ||
    typeof payload.exp !== "number" ||
    typeof payload.nonce !== "string"
  ) {
    return null;
  }
  if (!Number.isFinite(payload.exp) || payload.exp <= now.getTime()) {
    return null;
  }

  const tokens = await adapter.listTokens();
  const tokenRecord = tokens.find((t) => t.id === payload.tid);
  if (!tokenRecord) {
    return null;
  }
  if (tokenRecord.revoked_at !== null) {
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

  const expectedSig = await hmacSha256Hex(
    tokenRecord.token_hash,
    `sess:${payloadB64}`,
  );
  if (!constantTimeEqual(expectedSig, providedSig)) {
    return null;
  }

  const csrfToken = await hmacSha256Hex(
    tokenRecord.token_hash,
    `csrf:${payloadB64}`,
  );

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
    expiresAt: new Date(payload.exp).toISOString(),
  };
}
