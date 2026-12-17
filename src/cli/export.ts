import {
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  computeSnapshotFingerprint,
  restoreFileSchema,
  type ExportMemoryResult,
} from "../core/index.js";
import { formatMessage, type Messages } from "../i18n/index.js";
import { reportParseArgsError } from "./args-helper.js";
import {
  fetchRemoteExport,
  normalizeServerUrl,
  type RemoteClientConfig,
} from "./http-client.js";
import {
  areSameFilePath,
  readOwnBrainSqliteReadOnly,
} from "./sqlite-readonly.js";
import { resolveDbPath, type CliIo } from "./token.js";

export interface ExportCommandDeps {
  io: CliIo;
  messages: Messages;
  env: Record<string, string | undefined>;
  now: () => Date;
  defaultDbPath?: string;
  fetchImpl?: typeof fetch;
}

function publishStagedExportAtomically(
  stagedPath: string,
  outPath: string,
): void {
  try {
    linkSync(stagedPath, outPath);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (
      code === "EXDEV" ||
      code === "ENOTSUP" ||
      code === "ENOSYS" ||
      code === "EOPNOTSUPP" ||
      code === "EPERM"
    ) {
      // Filesystems without hard-link support (e.g. macOS/BSD EOPNOTSUPP, Linux FAT32/exFAT EPERM,
      // or cross-device/network mounts) fall back to exclusive copy (`COPYFILE_EXCL`) so
      // pre-existing output files are still never overwritten.
      copyFileSync(stagedPath, outPath, fsConstants.COPYFILE_EXCL);
      if (process.platform !== "win32") {
        chmodSync(outPath, 0o600);
      }
      return;
    }
    throw err;
  }
}

export async function runExportCommand(
  argv: string[],
  deps: ExportCommandDeps,
): Promise<number> {
  const { io, messages } = deps;

  if (argv.includes("-h") || argv.includes("--help")) {
    io.stdout(`${messages.exportUsage}\n`);
    return 0;
  }

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        out: { type: "string" },
        db: { type: "string" },
        url: { type: "string" },
        token: { type: "string" },
        scene: { type: "string" },
        "cf-access-client-id": { type: "string" },
        "cf-access-client-secret": { type: "string" },
        lang: { type: "string" },
      },
    });
  } catch (err) {
    reportParseArgsError(err, io, messages);
    io.stderr(`${messages.exportUsage}\n`);
    return 1;
  }

  const rawOut = parsed.values.out as string | undefined;
  const explicitDb = parsed.values.db as string | undefined;
  const rawUrl = parsed.values.url as string | undefined;
  const rawToken =
    (parsed.values.token as string | undefined) ?? deps.env.OWNBRAIN_TOKEN;
  const scene = (parsed.values.scene as string | undefined)?.trim() || undefined;
  const cfAccessClientId =
    (parsed.values["cf-access-client-id"] as string | undefined) ??
    deps.env.OWNBRAIN_CF_ACCESS_CLIENT_ID;
  const cfAccessClientSecret =
    (parsed.values["cf-access-client-secret"] as string | undefined) ??
    deps.env.OWNBRAIN_CF_ACCESS_CLIENT_SECRET;

  if (!rawOut || rawOut.trim().length === 0) {
    io.stderr(
      `${formatMessage(messages.missingRequiredOption, { option: "--out" })}\n${messages.exportUsage}\n`,
    );
    return 1;
  }
  if (explicitDb && rawUrl) {
    io.stderr(`${messages.exportMutuallyExclusiveTarget}\n`);
    return 1;
  }

  const outPath = resolve(rawOut.trim());

  // Check path safety BEFORE opening or creating anything on disk:
  // 1) Never allow exporting onto the source SQLite database (including default/env/relative/symlink paths).
  // 2) Refuse overwriting any pre-existing output file by default so a good snapshot is never clobbered.
  let localDbPath: string | null = null;
  if (!rawUrl) {
    localDbPath = resolveDbPath(explicitDb, deps.defaultDbPath, deps.env);
    if (areSameFilePath(localDbPath, outPath)) {
      io.stderr(
        `${formatMessage(messages.exportSameAsSourceDb, { path: outPath })}\n`,
      );
      return 1;
    }
  }
  if (existsSync(outPath)) {
    io.stderr(
      `${formatMessage(messages.exportOutputExists, { path: outPath })}\n`,
    );
    return 1;
  }

  let exportResult: ExportMemoryResult;
  try {
    if (rawUrl) {
      if (!rawToken || rawToken.trim().length === 0) {
        io.stderr(`${messages.remoteTokenRequired}\n`);
        return 1;
      }
      const normalizedUrl = normalizeServerUrl(rawUrl);
      const clientConfig: RemoteClientConfig = {
        url: normalizedUrl,
        token: rawToken.trim(),
        cfAccessClientId,
        cfAccessClientSecret,
        fetchImpl: deps.fetchImpl,
      };
      exportResult = await fetchRemoteExport(clientConfig, scene);
    } else {
      const dbPath = localDbPath!;
      if (!existsSync(dbPath)) {
        io.stderr(
          `${formatMessage(messages.backupSourceNotFound, { path: dbPath })}\n`,
        );
        return 1;
      }
      // Strictly read-only: NEVER creates tables, alters schema, or touches source DB bytes.
      const records = readOwnBrainSqliteReadOnly(dbPath, { scene });
      const exportedAt = deps.now().toISOString();
      const payload = {
        version: 1,
        exported_at: exportedAt,
        memories: records.map((m) => ({
          id: m.id,
          content: m.content,
          type: m.type,
          scene: m.scene,
          priority: m.priority,
          device: m.device,
          client: m.client,
          superseded_by: m.superseded_by,
          created_at: m.created_at,
          updated_at: m.updated_at,
        })),
      };
      exportResult = {
        format: "json",
        count: records.length,
        content: JSON.stringify(payload, null, 2),
      };
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    io.stderr(`${formatMessage(messages.exportFailed, { detail })}\n`);
    return 1;
  }

  // Stage in a private 0700 temp dir, verify read-back integrity on the STAGED file FIRST,
  // and only then publish via atomic no-overwrite hard-link (`linkSync`) so failures NEVER
  // create a broken output file or clobber any pre-existing file.
  const parentDir = dirname(outPath);
  const parentExisted = existsSync(parentDir);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  if (!parentExisted && process.platform !== "win32") {
    chmodSync(parentDir, 0o700);
  }

  const stageDir = mkdtempSync(join(parentDir, ".ownbrain-exp-"));
  const stagedPath = join(stageDir, "export.json");
  let readBackParsed: ReturnType<typeof restoreFileSchema.parse>;
  let snapshotHash: string;
  let activeCount: number;
  let supersededCount: number;
  let danglingCrossSceneLinks = 0;

  try {
    if (process.platform !== "win32") {
      chmodSync(stageDir, 0o700);
    }
    writeFileSync(stagedPath, exportResult.content, {
      encoding: "utf8",
      mode: 0o600,
    });
    if (process.platform !== "win32") {
      chmodSync(stagedPath, 0o600);
    }

    // Read back and verify staged JSON BEFORE publishing to `outPath`.
    const writtenText = readFileSync(stagedPath, "utf8");
    const jsonObj: unknown = JSON.parse(writtenText);
    readBackParsed = restoreFileSchema.parse(jsonObj);

    const idSet = new Set<string>();
    for (const item of readBackParsed.memories) {
      if (item.id) {
        idSet.add(item.id);
      }
    }
    for (const item of readBackParsed.memories) {
      if (item.superseded_by && !idSet.has(item.superseded_by)) {
        danglingCrossSceneLinks++;
      }
    }
    const fallbackNow = readBackParsed.exported_at ?? deps.now().toISOString();
    const fp = await computeSnapshotFingerprint(
      readBackParsed.memories.map((m) => ({
        id: m.id,
        content: m.content,
        type: m.type,
        scene: m.scene,
        priority: m.priority,
        device: m.device ?? null,
        client: m.client ?? null,
        superseded_by: m.superseded_by ?? null,
        created_at: m.created_at ?? fallbackNow,
        updated_at: m.updated_at ?? m.created_at ?? fallbackNow,
      })),
      scene ?? null,
    );
    snapshotHash = fp.snapshot_hash;
    activeCount = fp.active;
    supersededCount = fp.superseded;

    // Atomic publish that fails with EEXIST if `outPath` appeared concurrently
    // (or falls back to exclusive copy on filesystems without hard-link support).
    publishStagedExportAtomically(stagedPath, outPath);
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code)
        : "";
    if (code === "EEXIST") {
      io.stderr(
        `${formatMessage(messages.exportOutputExists, { path: outPath })}\n`,
      );
      return 1;
    }
    const baseDetail = err instanceof Error ? err.message : String(err);
    const detail =
      code === "EROFS" || code === "EACCES" || code === "EPERM" || code === "ENOTSUP"
        ? `${baseDetail} — choose a writable local filesystem directory for --out (${dirname(outPath)}).`
        : baseDetail;
    io.stderr(`${formatMessage(messages.exportVerifyFailed, { detail })}\n`);
    return 1;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }

  io.stdout(
    `${formatMessage(messages.exportComplete, {
      path: outPath,
      total: readBackParsed.memories.length,
      active: activeCount,
      superseded: supersededCount,
      hash: snapshotHash,
    })}\n`,
  );
  if (danglingCrossSceneLinks > 0) {
    io.stderr(
      `${formatMessage(messages.exportCrossSceneLinkWarning, {
        count: danglingCrossSceneLinks,
      })}\n`,
    );
  }
  io.stdout(`${messages.exportPlaintextWarning}\n`);
  return 0;
}
