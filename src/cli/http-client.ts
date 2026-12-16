import {
  RestoreConflictError,
  RestoreFileInvalidError,
  RestoreInProgressError,
  RestoreTargetNotEmptyError,
  type ApplyRestoreChunkResult,
  type ExportMemoryResult,
  type RestoreAbortResult,
  type RestoreCompleteResult,
  type RestoreStartResult,
  type RestoreStatusResult,
  type RestoreTargetTransport,
  type RestoreVerificationResult,
  type SnapshotFingerprint,
  type SourceFingerprintTransport,
} from "../core/index.js";

export interface RemoteClientConfig {
  url: string;
  token: string;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
  fetchImpl?: typeof fetch;
}

export class RemoteApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "RemoteApiError";
    this.status = status;
    this.code = code;
  }
}

export class RemoteUnreachableError extends Error {
  readonly code = "REMOTE_UNREACHABLE";

  constructor(message: string) {
    super(message);
    this.name = "RemoteUnreachableError";
  }
}

export function normalizeServerUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`URL must use http:// or https://: ${rawUrl}`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Server URL must not contain query parameters or fragments");
  }
  return parsed.toString().replace(/\/+$/, "");
}

function buildHeaders(
  config: RemoteClientConfig,
  hasJsonBody: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.token}`,
    Accept: "application/json",
  };
  if (hasJsonBody) {
    headers["Content-Type"] = "application/json";
  }
  if (config.cfAccessClientId && config.cfAccessClientSecret) {
    headers["CF-Access-Client-Id"] = config.cfAccessClientId;
    headers["CF-Access-Client-Secret"] = config.cfAccessClientSecret;
  }
  return headers;
}

async function requestJson<T>(
  config: RemoteClientConfig,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<T> {
  const baseUrl = normalizeServerUrl(config.url);
  const fetchFn = config.fetchImpl ?? fetch;
  const fullUrl = `${baseUrl}${path}`;

  let res: Response;
  try {
    res = await fetchFn(fullUrl, {
      method,
      headers: buildHeaders(config, body !== undefined),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new RemoteUnreachableError(
      `Cannot reach OwnBrain server (${baseUrl}): ${detail}`,
    );
  }

  let parsed: unknown = null;
  let jsonParseFailed = false;
  const text = await res.text();
  const trimmed = text.trim();
  if (trimmed.length > 0) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = null;
      jsonParseFailed = true;
    }
  }

  if (!res.ok) {
    const errObj =
      parsed && typeof parsed === "object"
        ? (parsed as { code?: unknown; error?: unknown })
        : {};
    const code =
      typeof errObj.code === "string" && errObj.code.length > 0
        ? errObj.code
        : `HTTP_${res.status}`;
    const message =
      typeof errObj.error === "string" && errObj.error.length > 0
        ? errObj.error
        : `Server returned HTTP ${res.status}`;

    if (code === "RESTORE_IN_PROGRESS") {
      throw new RestoreInProgressError(message);
    }
    if (code === "RESTORE_TARGET_NOT_EMPTY") {
      throw new RestoreTargetNotEmptyError(message);
    }
    if (code === "RESTORE_FILE_INVALID") {
      throw new RestoreFileInvalidError(message, [message]);
    }
    if (
      code === "RESTORE_IN_PROGRESS_DIFFERENT_FILE" ||
      code === "RESTORE_BATCH_OUT_OF_ORDER" ||
      code === "RESTORE_SESSION_NOT_ACTIVE" ||
      code === "RESTORE_DEPENDENCY_MISSING" ||
      code === "RESTORE_VERIFICATION_FAILED" ||
      code === "RESTORE_SOURCE_CHECK_REQUIRED" ||
      code === "RESTORE_SOURCE_SCOPE_MISMATCH"
    ) {
      throw new RestoreConflictError(code, message);
    }
    throw new RemoteApiError(res.status, code, message);
  }

  // Strictly reject empty bodies, HTML proxy/login pages, or non-object payloads on HTTP 2xx
  // so unconfirmed remote responses are never mistaken for successful OwnBrain API responses.
  if (trimmed.length === 0) {
    throw new RemoteApiError(
      res.status,
      "INVALID_RESPONSE",
      `Unconfirmed remote response on ${path}: server returned HTTP ${res.status} with an empty body`,
    );
  }
  if (jsonParseFailed) {
    throw new RemoteApiError(
      res.status,
      "INVALID_RESPONSE",
      `Unconfirmed remote response on ${path}: server returned non-JSON HTTP ${res.status} (possible proxy/auth intercept)`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new RemoteApiError(
      res.status,
      "INVALID_RESPONSE",
      `Unconfirmed remote response on ${path}: server returned an unexpected JSON payload`,
    );
  }

  return parsed as T;
}

export async function fetchRemoteExport(
  config: RemoteClientConfig,
  scene?: string,
): Promise<ExportMemoryResult> {
  const params = new URLSearchParams({ format: "json" });
  if (scene) {
    params.set("scene", scene);
  }
  return requestJson<ExportMemoryResult>(
    config,
    "GET",
    `/api/export?${params.toString()}`,
  );
}

export function createRemoteRestoreTransport(
  config: RemoteClientConfig,
): RestoreTargetTransport {
  return {
    getStatus: () =>
      requestJson<RestoreStatusResult>(config, "GET", "/api/restore/status"),
    startOrResume: (input) =>
      requestJson<RestoreStartResult>(
        config,
        "POST",
        "/api/restore/start",
        input,
      ),
    applyChunk: (input) =>
      requestJson<ApplyRestoreChunkResult>(
        config,
        "POST",
        "/api/restore/chunk",
        input,
      ),
    verify: (sessionId) =>
      requestJson<RestoreVerificationResult>(
        config,
        "POST",
        "/api/restore/verify",
        { session_id: sessionId },
      ),
    complete: (input) =>
      requestJson<RestoreCompleteResult>(
        config,
        "POST",
        "/api/restore/complete",
        input,
      ),
    abort: (sessionId) =>
      requestJson<RestoreAbortResult>(config, "POST", "/api/restore/abort", {
        confirm: true,
        session_id: sessionId,
      }),
  };
}

export function createRemoteSourceFingerprintTransport(
  config: RemoteClientConfig,
): SourceFingerprintTransport {
  return {
    getFingerprint: (scene) => {
      const query = scene ? `?scene=${encodeURIComponent(scene)}` : "";
      return requestJson<SnapshotFingerprint>(
        config,
        "GET",
        `/api/snapshot-fingerprint${query}`,
      );
    },
  };
}
