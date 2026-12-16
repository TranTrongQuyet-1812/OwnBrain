import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  canonicalizeScene,
  RestoreInProgressError,
  type Memory,
  type MemoryType,
} from "../core/index.js";

const CORE_MEMORY_COLUMNS = [
  "id",
  "content",
  "type",
  "scene",
  "priority",
  "content_normalized",
  "content_hash",
  "created_at",
  "updated_at",
] as const;

const REQUIRED_TOKEN_COLUMNS = [
  "id",
  "token_hash",
  "allowed_scenes",
  "permissions",
] as const;

const REQUIRED_MEMORY_COLUMNS = [
  "id",
  "content",
  "type",
  "scene",
  "scene_key",
  "priority",
  "device",
  "client",
  "content_normalized",
  "content_hash",
  "superseded_by",
  "created_at",
  "updated_at",
] as const;

const LEGACY_ONLY_MISSING_COLUMNS = new Set(["superseded_by", "scene_key"]);

export function canonicalPathForComparison(rawPath: string): string {
  const abs = resolve(rawPath);
  let resolved = abs;
  try {
    resolved = realpathSync(abs);
  } catch {
    // Path may not exist yet; resolve its existing parent directory to catch symlinked folders.
    try {
      const parentReal = realpathSync(dirname(abs));
      resolved = join(parentReal, abs.slice(dirname(abs).length).replace(/^[/\\]+/, ""));
    } catch {
      resolved = abs;
    }
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Checks whether two filesystem paths refer to the same file (handling relative paths,
 * symlinks, hardlinks, and Windows case-insensitivity) without mutating either path.
 */
export function areSameFilePath(pathA: string, pathB: string): boolean {
  if (canonicalPathForComparison(pathA) === canonicalPathForComparison(pathB)) {
    return true;
  }
  if (existsSync(pathA) && existsSync(pathB)) {
    try {
      const statA = statSync(pathA, { bigint: true });
      const statB = statSync(pathB, { bigint: true });
      if (statA.ino !== 0n && statA.dev === statB.dev && statA.ino === statB.ino) {
        return true;
      }
    } catch {
      // Ignore stat errors and fall back to canonical path comparison above.
    }
  }
  return false;
}

export interface ValidatedOwnBrainSqliteInfo {
  memoryCount: number;
  backupSourceTag: number | null;
}

function getTableColumnsReadOnly(db: DatabaseSync, tableName: string): Set<string> | null {
  const exists = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  if (!exists) {
    return null;
  }
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
    name?: unknown;
  }>;
  return new Set(
    rows
      .map((r) => (typeof r.name === "string" ? r.name : ""))
      .filter((n) => n.length > 0),
  );
}

/**
 * Strictly read-only validation that `dbPath` is a non-empty, readable OwnBrain SQLite
 * database (including valid empty OwnBrain stores with 0 memories).
 * Rejects 0-byte files, corrupt files, and non-OwnBrain SQLite databases without ever
 * mutating `dbPath`.
 */
export function validateOwnBrainSqliteFile(
  dbPath: string,
  options?: { checkQuickIntegrity?: boolean },
): ValidatedOwnBrainSqliteInfo {
  if (!existsSync(dbPath)) {
    throw new Error(`Database file not found: ${dbPath}`);
  }
  const stat = statSync(dbPath);
  if (!stat.isFile()) {
    throw new Error(`Database path is not a regular file: ${dbPath}`);
  }
  if (stat.size === 0) {
    throw new Error(`Not a valid OwnBrain database (0-byte file): ${dbPath}`);
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");

    if (options?.checkQuickIntegrity) {
      const checkRow = db.prepare("PRAGMA quick_check(1)").get() as
        | Record<string, unknown>
        | undefined;
      const checkVal = checkRow ? String(Object.values(checkRow)[0] ?? "") : "";
      if (checkVal.toLowerCase() !== "ok") {
        throw new Error(
          `SQLite integrity check failed (${checkVal || "unknown"}): ${dbPath}`,
        );
      }
    }

    const memCols = getTableColumnsReadOnly(db, "memories");
    if (!memCols) {
      throw new Error(
        `Not a valid OwnBrain database (missing 'memories' table): ${dbPath}`,
      );
    }
    const missingMemCols = CORE_MEMORY_COLUMNS.filter((c) => !memCols.has(c));
    if (missingMemCols.length > 0) {
      throw new Error(
        `Not a valid OwnBrain database (missing memories columns: ${missingMemCols.join(", ")}): ${dbPath}`,
      );
    }

    const tokenCols = getTableColumnsReadOnly(db, "device_tokens");
    if (!tokenCols) {
      throw new Error(
        `Not a valid OwnBrain database (missing 'device_tokens' table): ${dbPath}`,
      );
    }
    const missingTokenCols = REQUIRED_TOKEN_COLUMNS.filter(
      (c) => !tokenCols.has(c),
    );
    if (missingTokenCols.length > 0) {
      throw new Error(
        `Not a valid OwnBrain database (missing device_tokens columns: ${missingTokenCols.join(", ")}): ${dbPath}`,
      );
    }

    const countRow = db
      .prepare("SELECT COUNT(*) AS total FROM memories")
      .get() as { total?: unknown } | undefined;
    const memoryCount = Number(countRow?.total ?? 0);

    let backupSourceTag: number | null = null;
    const metaCols = getTableColumnsReadOnly(db, "storage_meta");
    if (metaCols && metaCols.has("key") && metaCols.has("int_value")) {
      const tagRow = db
        .prepare(
          "SELECT int_value FROM storage_meta WHERE key = 'backup_source_tag'",
        )
        .get() as { int_value?: unknown } | undefined;
      if (tagRow && typeof tagRow.int_value === "number" && Number.isSafeInteger(tagRow.int_value)) {
        backupSourceTag = tagRow.int_value;
      }
    }

    return { memoryCount, backupSourceTag };
  } finally {
    db.close();
  }
}

/**
 * Safely reads the embedded `backup_source_tag` from an existing backup file read-only,
 * returning `null` if the file is untagged, unreadable, or not an OwnBrain backup.
 */
export function readBackupSourceTagSafe(dbPath: string): number | null {
  try {
    return validateOwnBrainSqliteFile(dbPath).backupSourceTag;
  } catch {
    return null;
  }
}

/**
 * Validates a local Restore target SQLite path BEFORE opening it for writing:
 * - Non-existent paths are allowed (a fresh OwnBrain DB will be initialized).
 * - Existing files MUST be valid OwnBrain SQLite databases (never foreign SQLite
 *   databases, 0-byte files, or non-SQLite files) so Restore never mutates unrelated data.
 */
export function assertValidRestoreTargetSqlite(dbPath: string): void {
  if (!existsSync(dbPath)) {
    return;
  }
  const stat = statSync(dbPath);
  if (!stat.isFile()) {
    throw new Error(`Target database path is not a regular file: ${dbPath}`);
  }
  if (stat.size === 0) {
    throw new Error(
      `Refused: existing target file is 0 bytes and not an OwnBrain database (${dbPath}). Choose a new path or an empty OwnBrain database.`,
    );
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");

    const memCols = getTableColumnsReadOnly(db, "memories");
    const tokenCols = getTableColumnsReadOnly(db, "device_tokens");
    if (!memCols || !tokenCols) {
      throw new Error(
        `Refused: target path (${dbPath}) is not an OwnBrain database and was left untouched. Choose a separate target path with --db.`,
      );
    }
    const missingMem = CORE_MEMORY_COLUMNS.filter((c) => !memCols.has(c));
    const missingTok = REQUIRED_TOKEN_COLUMNS.filter((c) => !tokenCols.has(c));
    if (missingMem.length > 0 || missingTok.length > 0) {
      throw new Error(
        `Refused: target path (${dbPath}) does not match OwnBrain schema and was left untouched. Choose a separate target path with --db.`,
      );
    }
  } finally {
    db.close();
  }
}

/**
 * Reads an OwnBrain SQLite database strictly read-only (`readOnly: true` + `PRAGMA query_only = ON`).
 * NEVER creates tables, alters schema, backfills columns, or writes a single byte to the file.
 * Rejects foreign SQLite DBs and older OwnBrain schemas that require an explicit upgrade first.
 */
export function readOwnBrainSqliteReadOnly(
  dbPath: string,
  options?: { scene?: string },
): Memory[] {
  if (!existsSync(dbPath)) {
    throw new Error(`Database file not found: ${dbPath}`);
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");

    const hasMemories = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories'",
      )
      .get();
    if (!hasMemories) {
      throw new Error(
        `Not a valid OwnBrain database (missing 'memories' table): ${dbPath}`,
      );
    }

    const colRows = db.prepare("PRAGMA table_info(memories)").all() as Array<{
      name?: unknown;
    }>;
    const existingCols = new Set(
      colRows
        .map((r) => (typeof r.name === "string" ? r.name : ""))
        .filter((n) => n.length > 0),
    );

    const missingCols = REQUIRED_MEMORY_COLUMNS.filter(
      (col) => !existingCols.has(col),
    );
    if (missingCols.length > 0) {
      const onlyLegacy = missingCols.every((c) => LEGACY_ONLY_MISSING_COLUMNS.has(c));
      if (onlyLegacy) {
        throw new Error(
          `Source database uses an older OwnBrain schema (missing ${missingCols.join(", ")}) and was left untouched. Upgrade it explicitly before exporting or verifying.`,
        );
      }
      throw new Error(
        `Not a valid OwnBrain database (missing memories columns: ${missingCols.join(", ")}): ${dbPath}`,
      );
    }

    const hasRestoreSessions = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'restore_sessions'",
      )
      .get();

    db.exec("BEGIN DEFERRED;");
    try {
      if (hasRestoreSessions) {
        const active = db
          .prepare(
            "SELECT id FROM restore_sessions WHERE status = 'in_progress' LIMIT 1",
          )
          .get() as { id?: unknown } | undefined;
        if (active) {
          throw new RestoreInProgressError(
            undefined,
            typeof active.id === "string" ? active.id : undefined,
          );
        }
      }

      const selectSql = options?.scene
        ? `SELECT id, content, type, scene, priority, device, client, content_normalized, content_hash, superseded_by, created_at, updated_at
           FROM memories
           WHERE scene_key = ?
           ORDER BY created_at DESC, id ASC`
        : `SELECT id, content, type, scene, priority, device, client, content_normalized, content_hash, superseded_by, created_at, updated_at
           FROM memories
           ORDER BY created_at DESC, id ASC`;

      const rows = (
        options?.scene
          ? db.prepare(selectSql).all(canonicalizeScene(options.scene))
          : db.prepare(selectSql).all()
      ) as Array<Record<string, unknown>>;

      db.exec("COMMIT;");

      return rows.map((row) => ({
        id: String(row.id),
        content: String(row.content),
        type: String(row.type) as MemoryType,
        scene: String(row.scene),
        priority: Number(row.priority),
        device: row.device === null || row.device === undefined ? null : String(row.device),
        client: row.client === null || row.client === undefined ? null : String(row.client),
        content_normalized: String(row.content_normalized),
        content_hash: String(row.content_hash),
        superseded_by:
          row.superseded_by === null || row.superseded_by === undefined
            ? null
            : String(row.superseded_by),
        created_at: String(row.created_at),
        updated_at: String(row.updated_at),
      }));
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure if transaction never started.
      }
      throw err;
    }
  } finally {
    db.close();
  }
}
