import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { getDefaultDbPath, SQLiteAdapter } from "../adapters/sqlite.js";
import {
  canonicalizeScene,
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
import { reportParseArgsError } from "./args-helper.js";
import type { CliIo } from "./token.js";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/g;
const HAS_CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const MAX_CONTENT_LENGTH = 10_000;
const MAX_SCENE_LENGTH = 100;
const MAX_LEGACY_TYPE_LABEL_LENGTH = 50;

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
  sceneMap?: ReadonlyMap<string, string>;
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
  remappedScenes: number;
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
  // Strip ASCII control chars (ESC, CR, LF, TAB, NUL) before printing legacy type labels.
  const sanitized =
    typeof rawType === "string"
      ? rawType
          .replace(CONTROL_CHAR_PATTERN, "")
          .normalize("NFC")
          .trim()
          .toLowerCase()
          .slice(0, MAX_LEGACY_TYPE_LABEL_LENGTH)
      : "";
  if (
    sanitized === "fact" ||
    sanitized === "decision" ||
    sanitized === "persona" ||
    sanitized === "project"
  ) {
    return { mapped: sanitized, legacyLabel: null };
  }
  if (sanitized === "milestone") {
    return { mapped: "project", legacyLabel: "milestone->project" };
  }
  if (sanitized === "convention") {
    return { mapped: "decision", legacyLabel: "convention->decision" };
  }
  if (sanitized.length === 0) {
    return { mapped: "fact", legacyLabel: "(empty)->fact" };
  }
  const safeLabel = checkSecret(sanitized).allowed
    ? sanitized
    : "<redacted-type>";
  return {
    mapped: "fact",
    legacyLabel: `${safeLabel}->fact`,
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

/**
 * Loads and strictly validates a `--scene-map <file.json>` mapping (`{ "OldScene": "NewScene" }`).
 * Rejects control characters, wildcard `"*"`, empty/oversized values, and secret-like target scenes
 * without ever echoing rejected target values.
 */
export function loadSceneMapFile(filePath: string): ReadonlyMap<string, string> {
  const resolvedPath = resolve(filePath);
  if (!existsSync(resolvedPath)) {
    throw new Error(`SCENE_MAP_NOT_FOUND:${resolvedPath}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolvedPath, "utf8"));
  } catch (err) {
    const detail = err instanceof Error ? err.message : "Invalid JSON";
    throw new Error(`SCENE_MAP_INVALID:${detail}`);
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      'SCENE_MAP_INVALID:Scene map must be a JSON object mapping "oldScene": "newScene".',
    );
  }

  const map = new Map<string, string>();
  for (const [rawKey, rawValue] of Object.entries(
    parsed as Record<string, unknown>,
  )) {
    const sourceKey = rawKey
      .replace(CONTROL_CHAR_PATTERN, "")
      .normalize("NFC")
      .trim();
    if (sourceKey.length === 0) {
      throw new Error("SCENE_MAP_INVALID:Source scene key cannot be empty.");
    }
    if (typeof rawValue !== "string") {
      throw new Error(
        `SCENE_MAP_INVALID:Target scene for "${sourceKey}" must be a string.`,
      );
    }
    if (HAS_CONTROL_CHAR_PATTERN.test(rawValue)) {
      throw new Error(
        `SCENE_MAP_INVALID:Target scene for "${sourceKey}" cannot contain control characters.`,
      );
    }
    const targetScene = rawValue.normalize("NFC").trim();
    if (targetScene.length === 0 || targetScene.length > MAX_SCENE_LENGTH) {
      throw new Error(
        `SCENE_MAP_INVALID:Target scene for "${sourceKey}" must be 1-${MAX_SCENE_LENGTH} characters.`,
      );
    }
    if (targetScene === WILDCARD_SCENE) {
      throw new Error(
        `SCENE_MAP_INVALID:Target scene for "${sourceKey}" cannot be "*".`,
      );
    }
    if (!checkSecret(targetScene).allowed) {
      // Never echo the rejected target value in the error message.
      throw new Error(
        `SCENE_MAP_INVALID:Target scene for "${sourceKey}" was rejected by Secret Guard.`,
      );
    }
    map.set(sourceKey, targetScene);
  }

  return map;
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

function loadExistingTargetReadOnly(targetDbPath: string): {
  hashes: Set<string>;
  scenes: string[];
} {
  const hashes = new Set<string>();
  const scenes: string[] = [];
  if (!existsSync(targetDbPath)) {
    return { hashes, scenes };
  }
  const db = new DatabaseSync(targetDbPath, { readOnly: true });
  try {
    const hasTable = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories'",
      )
      .get();
    if (!hasTable) {
      return { hashes, scenes };
    }
    const rows = db
      .prepare("SELECT scene, content_hash FROM memories ORDER BY row_id ASC")
      .all() as Array<{ scene?: unknown; content_hash?: unknown }>;
    const seenSceneNames = new Set<string>();
    for (const row of rows) {
      if (
        typeof row.scene === "string" &&
        typeof row.content_hash === "string"
      ) {
        hashes.add(`${canonicalizeScene(row.scene)}\u0000${row.content_hash}`);
        if (!seenSceneNames.has(row.scene)) {
          seenSceneNames.add(row.scene);
          scenes.push(row.scene);
        }
      }
    }
    return { hashes, scenes };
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

function normalizePathForCompare(filePath: string): string {
  const resolved = resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSameFilePath(sourcePath: string, targetPath: string): boolean {
  if (
    normalizePathForCompare(sourcePath) === normalizePathForCompare(targetPath)
  ) {
    return true;
  }

  let sourceReal = sourcePath;
  try {
    sourceReal = realpathSync.native(sourcePath);
  } catch {
    // Fall back to resolved sourcePath if realpath is unavailable.
  }

  if (existsSync(targetPath)) {
    try {
      const targetReal = realpathSync.native(targetPath);
      if (
        normalizePathForCompare(sourceReal) ===
        normalizePathForCompare(targetReal)
      ) {
        return true;
      }
    } catch {
      // Continue to device/inode comparison below.
    }

    try {
      const srcStat = statSync(sourcePath, { bigint: true });
      const dstStat = statSync(targetPath, { bigint: true });
      if (
        srcStat.dev === dstStat.dev &&
        srcStat.ino === dstStat.ino &&
        srcStat.ino !== 0n
      ) {
        return true;
      }
    } catch {
      // Ignore stat errors on filesystems without stable inode support.
    }
  } else {
    try {
      const parentReal = realpathSync.native(dirname(targetPath));
      const canonicalTarget = join(parentReal, basename(targetPath));
      if (
        normalizePathForCompare(sourceReal) ===
        normalizePathForCompare(canonicalTarget)
      ) {
        return true;
      }
    } catch {
      // Parent directory does not exist yet.
    }
  }

  return false;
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
  if (isSameFilePath(sourcePath, targetDbPath)) {
    throw new Error(`SAME_SOURCE_AND_TARGET:${targetDbPath}`);
  }

  const rows = readLegacyL1Rows(sourcePath);

  const preloaded = options.dryRun
    ? loadExistingTargetReadOnly(targetDbPath)
    : { hashes: new Set<string>(), scenes: [] as string[] };
  const seenKeys = preloaded.hashes;

  const adapter = options.dryRun ? null : new SQLiteAdapter(targetDbPath);
  if (adapter) {
    await adapter.init();
  }

  const canonicalSceneByKey = new Map<string, string>([
    [canonicalizeScene(DEFAULT_SCENE), DEFAULT_SCENE],
  ]);
  const existingScenes = adapter
    ? await adapter.listDistinctScenes()
    : preloaded.scenes;
  for (const existingScene of existingScenes) {
    const key = canonicalizeScene(existingScene);
    if (!canonicalSceneByKey.has(key)) {
      canonicalSceneByKey.set(key, existingScene);
    }
  }

  const sceneStatsMap = new Map<string, MigrateSceneStat>();
  const getSceneStat = (sceneLabel: string): MigrateSceneStat => {
    let stat = sceneStatsMap.get(sceneLabel);
    if (!stat) {
      stat = {
        scene: sceneLabel,
        total: 0,
        imported: 0,
        duplicates: 0,
        blocked: 0,
      };
      sceneStatsMap.set(sceneLabel, stat);
    }
    return stat;
  };

  // Stable masked labels for secret-like scene names so raw secrets never appear in output.
  const redactedSceneLabels = new Map<string, string>();
  const getRedactedSceneLabel = (secretScene: string): string => {
    let label = redactedSceneLabels.get(secretScene);
    if (!label) {
      label = `<redacted-scene-#${redactedSceneLabels.size + 1}>`;
      redactedSceneLabels.set(secretScene, label);
    }
    return label;
  };

  const blockedRecords: MigrateBlockedRecord[] = [];
  const mappedTypeCounts: Record<string, number> = {};
  let imported = 0;
  let duplicates = 0;
  let blocked = 0;
  let remappedScenes = 0;

  try {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const recordId =
        typeof row.record_id === "string" && row.record_id.trim().length > 0
          ? row.record_id.replace(CONTROL_CHAR_PATTERN, "").trim()
          : `row_${i + 1}`;
      const baseScene = mapLegacyScene(row.scene_name);
      const mappedScene = options.sceneMap?.get(baseScene);
      const rawScene = mappedScene ?? baseScene;
      if (mappedScene !== undefined && mappedScene !== baseScene) {
        remappedScenes++;
      }

      // Check Secret Guard on scene BEFORE recording it in scene stats or blocked list
      // so secret-like scene names are ALWAYS masked and never printed.
      const sceneVerdict = checkSecret(rawScene);
      if (!sceneVerdict.allowed) {
        const maskedScene = getRedactedSceneLabel(rawScene);
        const sceneStat = getSceneStat(maskedScene);
        sceneStat.total++;
        sceneStat.blocked++;
        blocked++;
        blockedRecords.push({
          id: recordId,
          scene: maskedScene,
          reason: sceneVerdict.reason,
        });
        continue;
      }

      const sceneKey = canonicalizeScene(rawScene);
      let scene = canonicalSceneByKey.get(sceneKey);
      if (scene === undefined) {
        scene = rawScene;
        canonicalSceneByKey.set(sceneKey, scene);
      }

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

      const contentHash = await computeContentHash(content);
      const dedupKey = `${sceneKey}\u0000${contentHash}`;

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

  const scenes = Array.from(sceneStatsMap.values()).sort((a, b) => {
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
    remappedScenes,
    scenes,
    blockedRecords,
    mappedTypeCounts,
  };
}

export async function runMigrateTencentCommand(
  args: string[],
  deps: MigrateTencentCommandDeps,
): Promise<number> {
  let values: {
    "dry-run"?: boolean;
    "scene-map"?: string;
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
        "scene-map": { type: "string" },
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
    reportParseArgsError(err, deps.io, deps.messages);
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

  let sceneMap: ReadonlyMap<string, string> | undefined;
  const rawSceneMapPath = values["scene-map"]?.trim();
  if (rawSceneMapPath) {
    try {
      sceneMap = loadSceneMapFile(rawSceneMapPath);
    } catch (err) {
      const raw = err instanceof Error ? err.message : "Invalid scene map";
      if (raw.startsWith("SCENE_MAP_NOT_FOUND:")) {
        deps.io.stderr(
          `${formatMessage(deps.messages.migrateTencentSceneMapNotFound, {
            path: raw.slice("SCENE_MAP_NOT_FOUND:".length),
          })}\n`,
        );
      } else if (raw.startsWith("SCENE_MAP_INVALID:")) {
        deps.io.stderr(
          `${formatMessage(deps.messages.migrateTencentSceneMapInvalid, {
            detail: raw.slice("SCENE_MAP_INVALID:".length),
          })}\n`,
        );
      } else {
        deps.io.stderr(
          `${formatMessage(deps.messages.migrateTencentSceneMapInvalid, {
            detail: raw,
          })}\n`,
        );
      }
      return 1;
    }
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
      sceneMap,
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
    } else if (raw.startsWith("SAME_SOURCE_AND_TARGET:")) {
      deps.io.stderr(
        `${formatMessage(deps.messages.migrateTencentSameSourceTarget, {
          path: raw.slice("SAME_SOURCE_AND_TARGET:".length),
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

  if (result.remappedScenes > 0) {
    deps.io.stdout(
      `${formatMessage(deps.messages.migrateTencentRemappedScenes, {
        count: String(result.remappedScenes),
      })}\n`,
    );
  }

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
    // Never print memory content or secret values; output ID, masked/safe scene, and reason code only.
    for (const item of result.blockedRecords) {
      deps.io.stdout(
        `  - ${item.id} (scene: ${item.scene}, reason: ${item.reason})\n`,
      );
    }
  }

  return 0;
}
