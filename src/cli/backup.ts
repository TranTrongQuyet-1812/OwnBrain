import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { formatMessage, type Messages } from "../i18n/index.js";
import { resolveDbPath, type CliIo } from "./token.js";

export const DEFAULT_BACKUP_KEEP = 14;
const BACKUP_FILE_PATTERN = /^ownbrain-backup-\d{8}-\d{6}(?:-\d{2})?\.db$/;

export interface CreateBackupOptions {
  dbPath: string;
  outDir: string;
  keep?: number;
  now?: Date;
}

export interface CreateBackupResult {
  backupPath: string;
  keep: number;
  prunedCount: number;
}

export interface BackupCommandDeps {
  io: CliIo;
  messages: Messages;
  env: Record<string, string | undefined>;
  now: () => Date;
  defaultDbPath?: string;
}

function formatUtcStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  );
}

function chooseBackupPath(outDir: string, now: Date): string {
  const stamp = formatUtcStamp(now);
  const base = join(outDir, `ownbrain-backup-${stamp}.db`);
  if (!existsSync(base)) {
    return base;
  }
  for (let suffix = 1; suffix <= 99; suffix++) {
    const candidate = join(
      outDir,
      `ownbrain-backup-${stamp}-${String(suffix).padStart(2, "0")}.db`,
    );
    if (!existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error("Too many backups created within the same second");
}

/**
 * Creates a self-contained, WAL-safe SQLite snapshot via parameterized `VACUUM INTO ?`,
 * tightens permissions to 0700 (dir) / 0600 (file) on POSIX, and rotates old snapshots.
 */
export async function createBackup(
  options: CreateBackupOptions,
): Promise<CreateBackupResult> {
  const keep = options.keep ?? DEFAULT_BACKUP_KEEP;
  if (!Number.isSafeInteger(keep) || keep < 1) {
    throw new Error(`Invalid keep count: ${String(keep)}`);
  }
  if (!existsSync(options.dbPath)) {
    throw new Error(`Database file not found: ${options.dbPath}`);
  }

  const dirExisted = existsSync(options.outDir);
  mkdirSync(options.outDir, { recursive: true, mode: 0o700 });
  if (!dirExisted && process.platform !== "win32") {
    // Only restrict permissions on directories created by this command;
    // never chmod pre-existing directories (e.g. 0755 folders or /tmp).
    chmodSync(options.outDir, 0o700);
  }

  const backupPath = chooseBackupPath(options.outDir, options.now ?? new Date());
  // Stage the snapshot inside a private 0700 temp directory on the same filesystem,
  // tighten it to 0600, and atomically rename into place so no other local user can
  // read the backup file at any point — even when `outDir` is `/tmp` or `0755`.
  const stageDir = mkdtempSync(join(options.outDir, ".ownbrain-bak-"));
  const stagedPath = join(stageDir, "snapshot.db");
  try {
    if (process.platform !== "win32") {
      chmodSync(stageDir, 0o700);
    }
    const db = new DatabaseSync(options.dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      // VACUUM INTO creates a consistent standalone snapshot safely even while WAL writers are active.
      db.prepare("VACUUM INTO ?").run(stagedPath);
    } finally {
      db.close();
    }

    if (process.platform !== "win32") {
      chmodSync(stagedPath, 0o600);
    }
    renameSync(stagedPath, backupPath);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }

  // Rotate oldest OwnBrain backup files only; never delete unrelated files.
  const existingBackups = readdirSync(options.outDir)
    .filter((name) => BACKUP_FILE_PATTERN.test(name))
    .sort();

  let prunedCount = 0;
  if (existingBackups.length > keep) {
    const toRemove = existingBackups.slice(0, existingBackups.length - keep);
    for (const fileName of toRemove) {
      unlinkSync(join(options.outDir, fileName));
      prunedCount++;
    }
  }

  return { backupPath, keep, prunedCount };
}

function extractUnknownOption(message: string): string | null {
  const match = /Unknown option ['"]([^'"]+)['"]/i.exec(message);
  return match?.[1] ?? null;
}

function extractMissingOptionArg(message: string): string | null {
  const match = /Option ['"]([^'"]+)['"].*requires an argument/i.exec(message);
  return match?.[1] ?? null;
}

export async function runBackupCommand(
  args: string[],
  deps: BackupCommandDeps,
): Promise<number> {
  let values: {
    db?: string;
    out?: string;
    keep?: string;
    lang?: string;
    help?: boolean;
  };
  let positionals: string[];

  try {
    const parsed = parseArgs({
      args,
      options: {
        db: { type: "string" },
        out: { type: "string" },
        keep: { type: "string" },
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
    deps.io.stdout(`${deps.messages.backupUsage}\n`);
    return 0;
  }

  if (positionals.length > 0) {
    deps.io.stderr(
      `${formatMessage(deps.messages.unknownCommand, { command: positionals[0]! })}\n`,
    );
    deps.io.stderr(`${deps.messages.backupUsage}\n`);
    return 1;
  }

  let keep = DEFAULT_BACKUP_KEEP;
  if (values.keep !== undefined) {
    if (!/^\d+$/.test(values.keep.trim())) {
      deps.io.stderr(
        `${formatMessage(deps.messages.invalidKeepCount, { keep: values.keep })}\n`,
      );
      return 1;
    }
    keep = Number.parseInt(values.keep.trim(), 10);
    if (!Number.isSafeInteger(keep) || keep < 1) {
      deps.io.stderr(
        `${formatMessage(deps.messages.invalidKeepCount, { keep: values.keep })}\n`,
      );
      return 1;
    }
  }

  const dbPath = resolveDbPath(values.db, deps.defaultDbPath, deps.env);
  if (!existsSync(dbPath)) {
    deps.io.stderr(
      `${formatMessage(deps.messages.backupSourceNotFound, { path: dbPath })}\n`,
    );
    return 1;
  }

  const outDir = values.out?.trim() || join(dirname(dbPath), "backups");
  const result = await createBackup({
    dbPath,
    outDir,
    keep,
    now: deps.now(),
  });

  deps.io.stdout(
    `${formatMessage(deps.messages.backupCreated, {
      path: result.backupPath,
      keep: result.keep,
      pruned: result.prunedCount,
    })}\n`,
  );
  deps.io.stderr(`${deps.messages.backupPlaintextWarning}\n`);
  return 0;
}
