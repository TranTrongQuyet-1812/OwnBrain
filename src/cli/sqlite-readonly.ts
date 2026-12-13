import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  canonicalizeScene,
  RestoreInProgressError,
  type Memory,
  type MemoryType,
} from "../core/index.js";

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

function canonicalPathForComparison(rawPath: string): string {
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
