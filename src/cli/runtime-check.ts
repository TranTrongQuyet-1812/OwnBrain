export interface RuntimeCheckOptions {
  nodeVersion?: string;
  probeFts5?: () => Promise<boolean>;
}

export type RuntimeCheckResult =
  | { ok: true }
  | { ok: false; reason: "node_version" | "sqlite_fts5"; version: string };

const SEMVER_PREFIX = /^v?(\d+)\.(\d+)\.(\d+)/;

/**
 * Matches `engines.node` in package.json: `>=22.16.0 <23.0.0 || >=24.0.0`.
 * Node 22.16.0 introduced built-in SQLite FTS5; Node 23.x is EOL and lacks FTS5.
 */
export function isSupportedNodeVersion(version: string): boolean {
  const match = SEMVER_PREFIX.exec(version.trim());
  if (!match) {
    return false;
  }
  const major = Number.parseInt(match[1] ?? "", 10);
  const minor = Number.parseInt(match[2] ?? "", 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) {
    return false;
  }
  if (major === 22) {
    return minor >= 16;
  }
  return major >= 24;
}

/**
 * Dynamically probes `node:sqlite` and FTS5 availability so older Node
 * runtimes never crash at module-load time before showing a clear error.
 */
export async function probeSqliteFts5(): Promise<boolean> {
  try {
    const sqlite = (await import("node:sqlite")) as {
      DatabaseSync?: new (location: string) => {
        exec: (sql: string) => void;
        close: () => void;
      };
    };
    if (typeof sqlite.DatabaseSync !== "function") {
      return false;
    }
    const db = new sqlite.DatabaseSync(":memory:");
    try {
      db.exec("CREATE VIRTUAL TABLE _ownbrain_fts5_probe USING fts5(content);");
      return true;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

export async function checkRuntimeSupport(
  options?: RuntimeCheckOptions,
): Promise<RuntimeCheckResult> {
  const version = options?.nodeVersion ?? process.versions.node;
  if (!isSupportedNodeVersion(version)) {
    return { ok: false, reason: "node_version", version };
  }

  const probe = options?.probeFts5 ?? probeSqliteFts5;
  const hasFts5 = await probe();
  if (!hasFts5) {
    return { ok: false, reason: "sqlite_fts5", version };
  }

  return { ok: true };
}
