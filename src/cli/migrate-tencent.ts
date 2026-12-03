import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { getDefaultDbPath, SQLiteAdapter } from "../adapters/sqlite.js";
import {
  checkSecret,
  computeContentHash,
  createMemoryId,
  DEFAULT_PRIORITY,
  DEFAULT_SCENE,
  DuplicateMemoryError,
  normalizeForSearch,
  WILDCARD_SCENE,
  type MemoryType,
} from "../core/index.js";
import { formatMessage, type Messages } from "../i18n/index.js";
import type { CliIo } from "./token.js";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/g;
const MAX_CONTENT_LENGTH = 10_000;
const MAX_SCENE_LENGTH = 100;

export interface MigrateTencentCommandDeps {
  io: CliIo;
  messages: Messages;
  env: Record<string, string | undefined>;
  now: () => Date;
  defaultDbPath?: string;
}

export interface MigrateTencentOptions {
  sourcePath: string;
  targetDbPath: string;
  dryRun: boolean;
  now?: () => Date;
}

export interface MigrateSceneStat {
  scene: string;
  total: number;
  imported: number;
  duplicates: number;
  blocked: number;
}

export interface MigrateBlockedRecord {
  id: string;
  scene: string;
  reason: string;
}

export interface MigrateTencentResult {
  sourcePath: string;
  targetDbPath: string;
  dryRun: boolean;
  total: number;
  imported: number;
  duplicates: number;
  blocked: number;
  scenes: MigrateSceneStat[];
  blockedRecords: MigrateBlockedRecord[];
  mappedTypeCounts: Record<string, number>;
}

interface LegacyL1Row {
  record_id: unknown;
  content: unknown;
  type: unknown;
  priority: unknown;
  scene_name: unknown;
  created_time: unknown;
  updated_time: unknown;
  timestamp_str: unknown;
  timestamp_start: unknown;
}

function mapLegacyType(rawType: unknown): {
  mapped: MemoryType;
  legacyLabel: string | null;
} {
  const normalized =
    typeof rawType === "string" ? rawType.trim().toLowerCase() : "";
  if (
    normalized === "fact" ||
    normalized === "decision" ||
    normalized === "persona" ||
    normalized === "project"
  ) {
    return { mapped: normalized, legacyLabel: null };
  }
  if (normalized === "milestone") {
    return { mapped: "project", legacyLabel: "milestone->project" };
  }
  if (normalized === "convention") {
    return { mapped: "decision", legacyLabel: "convention->decision" };
  }
  return {
    mapped: "fact",
    legacyLabel: normalized ? `${normalized}->fact` : "(empty)->fact",
  };
}

function mapLegacyScene(rawScene: unknown): string {
  if (typeof rawScene !== "string") {
    return DEFAULT_SCENE;
  }
  const cleaned = rawScene
    .replace(CONTROL_CHAR_PATTERN, "")
    .normalize("NFC")
    .trim()
    .slice(0, MAX_SCENE_LENGTH);
  if (cleaned.length === 0 || cleaned === WILDCARD_SCENE) {
    return DEFAULT_SCENE;
  }
  return cleaned;
}

function mapLegacyPriority(rawPriority: unknown): number {
  const numeric =
    typeof rawPriority === "number"
      ? rawPriority
      : typeof rawPriority === "string" && rawPriority.trim().length > 0
        ? Number(rawPriority)
        : Number.NaN;
  if (!Number.isFinite(numeric)) {
    return DEFAULT_PRIORITY;
  }
  return Math.min(100, Math.max(1, Math.round(numeric)));
}

function parseIsoOrNull(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date.toISOString();
}

function loadExistingTargetHashesReadOnly(targetDbPath: string): Set<string> {
  const existing = new Set<string>();
  if (!existsSync(targetDbPath)) {
    return existing;
  }
  const db = new DatabaseSync(targetDbPath, { readOnly: true });
  try {
    const hasTable = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories'",
      )
      .get();
    if (!hasTable) {
      return existing;
    }
    const rows = db
      .prepare("SELECT scene, content_hash FROM memories")
      .all() as Array<{ scene?: unknown; content_hash?: unknown }>;
    for (const row of rows) {
      if (
        typeof row.scene === "string" &&
        typeof row.content_hash === "string"
      ) {
        existing.add(`${row.scene}\u0000${row.content_hash}`);
      }
    }
    return existing;
  } finally {
    db.close();
  }
}

function readLegacyL1Rows(sourcePath: string): LegacyL1Row[] {
  // Always open legacy vectors.db strictly read-only so source bytes & hash never change.
  const sourceDb = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    const hasTable = sourceDb
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'l1_records'",
      )
      .get();
    if (!hasTable) {
      throw new Error(
        "Source SQLite database does not contain an `l1_records` table.",
      );
    }

    return sourceDb
      .prepare(
        `SELECT
          record_id,
          content,
          type,
          priority,
          scene_name,
          created_time,
          updated_time,
          timestamp_str,
          timestamp_start
        FROM l1_records
        ORDER BY created_time ASC, record_id ASC`,
      )
      .all() as unknown as LegacyL1Row[];
  } finally {
    sourceDb.close();
  }
}

/**
 * Migrates `l1_records` from a legacy Tencent Memory `vectors.db` into OwnBrain SQLite.
 * Opens the source DB strictly read-only; in `dryRun` mode, never writes to or creates the target DB.
 */
export async function migrateTencentDatabase(
  options: MigrateTencentOptions,
): Promise<MigrateTencentResult> {
  const now = options.now ?? (() => new Date());
  const sourcePath = resolve(options.sourcePath);
  const targetDbPath = resolve(options.targetDbPath);

  if (!existsSync(sourcePath)) {
    throw new Error(`SOURCE_NOT_FOUND:${sourcePath}`);
  }

  const rows = readLegacyL1Rows(sourcePath);

  const seenKeys = options.dryRun
    ? loadExistingTargetHashesReadOnly(targetDbPath)
    : new Set<string>();

  const adapter = options.dryRun ? null : new SQLiteAdapter(targetDbPath);
  if (adapter) {
    await adapter.init();
  }

  const sceneMap = new Map<string, MigrateSceneStat>();
  const getSceneStat = (scene: string): MigrateSceneStat => {
    let stat = sceneMap.get(scene);
    if (!stat) {
      stat = { scene, total: 0, imported: 0, duplicates: 0, blocked: 0 };
      sceneMap.set(scene, stat);
    }
    return stat;
  };

  const blockedRecords: MigrateBlockedRecord[] = [];
  const mappedTypeCounts: Record<string, number> = {};
  let imported = 0;
  let duplicates = 0;
  let blocked = 0;

  try {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const recordId =
        typeof row.record_id === "string" && row.record_id.trim().length > 0
          ? row.record_id.trim()
          : `row_${i + 1}`;
      const scene = mapLegacyScene(row.scene_name);
      const sceneStat = getSceneStat(scene);
      sceneStat.total++;

      const content =
        typeof row.content === "string"
          ? row.content.normalize("NFC").trim()
          : "";
      if (content.length === 0 || content.length > MAX_CONTENT_LENGTH) {
        blocked++;
        sceneStat.blocked++;
        blockedRecords.push({
          id: recordId,
          scene,
          reason:
            content.length === 0 ? "empty_content" : "content_too_long",
        });
        continue;
      }

      const contentVerdict = checkSecret(content);
      if (!contentVerdict.allowed) {
        blocked++;
        sceneStat.blocked++;
        blockedRecords.push({
          id: recordId,
          scene,
          reason: contentVerdict.reason,
        });
        continue;
      }

      const sceneVerdict = checkSecret(scene);
      if (!sceneVerdict.allowed) {
        blocked++;
        sceneStat.blocked++;
        blockedRecords.push({
          id: recordId,
          scene,
          reason: sceneVerdict.reason,
        });
        continue;
      }

      const contentHash = await computeContentHash(content);
      const dedupKey = `${scene}\u0000${contentHash}`;

      let isDuplicate = seenKeys.has(dedupKey);
      if (!isDuplicate && adapter) {
        const existing = await adapter.findMemoryByHash(scene, contentHash);
        isDuplicate = existing !== null;
      }

      if (isDuplicate) {
        seenKeys.add(dedupKey);
        duplicates++;
        sceneStat.duplicates++;
        continue;
      }

      const { mapped: type, legacyLabel } = mapLegacyType(row.type);
      if (legacyLabel) {
        mappedTypeCounts[legacyLabel] =
          (mappedTypeCounts[legacyLabel] ?? 0) + 1;
      }

      const priority = mapLegacyPriority(row.priority);
      const createdAt =
        parseIsoOrNull(row.created_time) ??
        parseIsoOrNull(row.timestamp_str) ??
        parseIsoOrNull(row.timestamp_start) ??
        now().toISOString();
      const updatedAt = parseIsoOrNull(row.updated_time) ?? createdAt;

      if (adapter) {
        try {
          await adapter.createMemory({
            id: createMemoryId(),
            content,
            type,
            scene,
            priority,
            device: null,
            client: null,
            content_normalized: normalizeForSearch(content),
            content_hash: contentHash,
            created_at: createdAt,
            updated_at: updatedAt,
          });
        } catch (err) {
          if (err instanceof DuplicateMemoryError) {
            seenKeys.add(dedupKey);
            duplicates++;
            sceneStat.duplicates++;
            continue;
          }
          throw err;
        }
      }

      seenKeys.add(dedupKey);
      imported++;
      sceneStat.imported++;
    }
  } finally {
    if (adapter) {
      await adapter.close();
    }
  }

  const scenes = Array.from(sceneMap.values()).sort((a, b) => {
    if (b.total !== a.total) {
      return b.total - a.total;
    }
    return a.scene.localeCompare(b.scene);
  });

  return {
    sourcePath,
    targetDbPath,
    dryRun: options.dryRun,
    total: rows.length,
    imported,
    duplicates,
    blocked,
    scenes,
    blockedRecords,
    mappedTypeCounts,
  };
}

function extractUnknownOption(message: string): string | null {
  const match = /Unknown option ['"]([^'"]+)['"]/i.exec(message);
  return match?.[1] ?? null;
}

function extractMissingOptionArg(message: string): string | null {
  const match = /Option ['"]([^'"]+)['"].*requires an argument/i.exec(message);
  return match?.[1] ?? null;
}

export async function runMigrateTencentCommand(
  args: string[],
  deps: MigrateTencentCommandDeps,
): Promise<number> {
  let values: {
    "dry-run"?: boolean;
    db?: string;
    lang?: string;
    help?: boolean;
  };
  let positionals: string[];

  try {
    const parsed = parseArgs({
      args,
      options: {
        "dry-run": { type: "boolean" },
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
    deps.io.stdout(`${deps.messages.migrateTencentUsage}\n`);
    return 0;
  }

  const rawSourcePath = positionals[0]?.trim();
  if (!rawSourcePath || positionals.length > 1) {
    deps.io.stderr(`${deps.messages.migrateTencentMissingSource}\n`);
    deps.io.stderr(`${deps.messages.migrateTencentUsage}\n`);
    return 1;
  }

  const targetDbPath =
    values.db?.trim() ||
    deps.defaultDbPath?.trim() ||
    deps.env.OWNBRAIN_DB_PATH?.trim() ||
    getDefaultDbPath();
  const dryRun = Boolean(values["dry-run"]);

  let result: MigrateTencentResult;
  try {
    result = await migrateTencentDatabase({
      sourcePath: rawSourcePath,
      targetDbPath,
      dryRun,
      now: deps.now,
    });
  } catch (err) {
    const raw = err instanceof Error ? err.message : "Migration failed";
    if (raw.startsWith("SOURCE_NOT_FOUND:")) {
      deps.io.stderr(
        `${formatMessage(deps.messages.migrateTencentSourceNotFound, {
          path: raw.slice("SOURCE_NOT_FOUND:".length),
        })}\n`,
      );
    } else {
      deps.io.stderr(
        `${formatMessage(deps.messages.migrateTencentInvalidSource, {
          detail: raw,
        })}\n`,
      );
    }
    return 1;
  }

  const header = result.dryRun
    ? deps.messages.migrateTencentDryRunHeader
    : deps.messages.migrateTencentCompleteHeader;
  const summaryTemplate = result.dryRun
    ? deps.messages.migrateTencentSummaryDryRun
    : deps.messages.migrateTencentSummaryApplied;

  deps.io.stdout(`${header}\n`);
  deps.io.stdout(
    `${formatMessage(deps.messages.migrateTencentPaths, {
      source: result.sourcePath,
      target: result.targetDbPath,
    })}\n`,
  );
  deps.io.stdout(
    `${formatMessage(summaryTemplate, {
      total: String(result.total),
      imported: String(result.imported),
      duplicates: String(result.duplicates),
      blocked: String(result.blocked),
    })}\n`,
  );

  deps.io.stdout(`${deps.messages.migrateTencentScenesHeader}\n`);
  for (const s of result.scenes) {
    deps.io.stdout(
      `  - ${s.scene}: ${s.total} (import: ${s.imported}, dup: ${s.duplicates}, blocked: ${s.blocked})\n`,
    );
  }

  const mappedEntries = Object.entries(result.mappedTypeCounts);
  if (mappedEntries.length > 0) {
    const mappingText = mappedEntries
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}: ${v}`)
      .join(", ");
    deps.io.stdout(
      `${formatMessage(deps.messages.migrateTencentMappedTypes, {
        mappings: mappingText,
      })}\n`,
    );
  }

  if (result.blockedRecords.length > 0) {
    deps.io.stdout(`${deps.messages.migrateTencentBlockedHeader}\n`);
    // Never print memory content or secret text; output ID, scene, and reason code only.
    for (const item of result.blockedRecords) {
      deps.io.stdout(`  - ${item.id} (scene: ${item.scene}, reason: ${item.reason})\n`);
    }
  }

  return 0;
}
