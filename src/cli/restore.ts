import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { SQLiteAdapter } from "../adapters/sqlite.js";
import {
  abortRestoreTool,
  applyRestoreChunkTool,
  assertRestoreScopeMatches,
  assertValidRestoreCompleteResult,
  completeRestoreTool,
  computeSnapshotFingerprint,
  getRestoreStatusTool,
  prepareRestorePlan,
  RestoreConflictError,
  RestoreFileInvalidError,
  runRestoreFlow,
  startRestoreTool,
  verifyRestoreTool,
  type AuthContext,
  type RestoreTargetTransport,
  type SourceFingerprintTransport,
} from "../core/index.js";
import { formatMessage, type Messages } from "../i18n/index.js";
import { reportParseArgsError } from "./args-helper.js";
import {
  createRemoteRestoreTransport,
  createRemoteSourceFingerprintTransport,
  normalizeServerUrl,
  type RemoteClientConfig,
} from "./http-client.js";
import {
  areSameFilePath,
  assertValidRestoreTargetSqlite,
  readOwnBrainSqliteReadOnly,
} from "./sqlite-readonly.js";
import { resolveDbPath, type CliIo } from "./token.js";

export interface RestoreCommandDeps {
  io: CliIo;
  messages: Messages;
  env: Record<string, string | undefined>;
  now: () => Date;
  defaultDbPath?: string;
  fetchImpl?: typeof fetch;
}

const LOCAL_ADMIN_AUTH: AuthContext = {
  tokenId: "cli-local",
  name: "cli-local",
  allowedScenes: ["*"],
  permissions: "admin",
  isLocalStdio: true,
};

function createLocalRestoreTransport(
  adapter: SQLiteAdapter,
  now: () => Date,
): RestoreTargetTransport {
  const ctx = { adapter, auth: LOCAL_ADMIN_AUTH, now };
  return {
    getStatus: () => getRestoreStatusTool(ctx),
    startOrResume: (input) => startRestoreTool(ctx, input),
    applyChunk: (input) => applyRestoreChunkTool(ctx, input),
    verify: (sessionId) => verifyRestoreTool(ctx, { session_id: sessionId }),
    complete: (input) => completeRestoreTool(ctx, input),
    abort: (sessionId) =>
      abortRestoreTool(ctx, {
        confirm: true,
        session_id: sessionId,
      }),
  };
}

function createLocalReadOnlySourceFingerprintTransport(
  dbPath: string,
): SourceFingerprintTransport {
  return {
    getFingerprint: async (scene) => {
      // Strictly read-only inspection: NEVER runs SQLiteAdapter.init() or alters schema on source DB!
      const records = readOwnBrainSqliteReadOnly(dbPath, { scene });
      return computeSnapshotFingerprint(records, scene ?? null);
    },
  };
}

function parsePositiveIntOption(
  raw: string | undefined,
  optionName: string,
): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${optionName} value: ${raw}`);
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid ${optionName} value: ${raw}`);
  }
  return value;
}

interface ResolvedTarget {
  transport: RestoreTargetTransport;
  close: () => Promise<void>;
}

interface ResolvedSource {
  transport: SourceFingerprintTransport;
  close: () => Promise<void>;
}

async function resolveTargetTransport(
  opts: {
    explicitDb?: string;
    defaultDbPath?: string;
    rawUrl?: string;
    rawToken?: string;
    cfAccessClientId?: string;
    cfAccessClientSecret?: string;
    sourceDb?: string;
    restoreFilePath?: string;
  },
  deps: RestoreCommandDeps,
): Promise<ResolvedTarget> {
  if (opts.explicitDb && opts.rawUrl) {
    throw new Error(deps.messages.exportMutuallyExclusiveTarget);
  }
  if (opts.rawUrl) {
    const token = opts.rawToken?.trim() ?? "";
    if (!token) {
      throw new Error(deps.messages.remoteTokenRequired);
    }
    const config: RemoteClientConfig = {
      url: normalizeServerUrl(opts.rawUrl),
      token,
      cfAccessClientId: opts.cfAccessClientId,
      cfAccessClientSecret: opts.cfAccessClientSecret,
      fetchImpl: deps.fetchImpl,
    };
    return {
      transport: createRemoteRestoreTransport(config),
      close: async () => {},
    };
  }
  const dbPath = resolveDbPath(opts.explicitDb, opts.defaultDbPath, deps.env);
  // Refuse BEFORE opening for write whenever target resolves to the same file as --source-db
  // (including default DB path, OWNBRAIN_DB_PATH, --db, relative paths, and symlink/hardlink aliases)
  // or the restore JSON file itself.
  if (opts.sourceDb) {
    const resolvedSource = resolve(opts.sourceDb.trim());
    if (areSameFilePath(dbPath, resolvedSource)) {
      throw new Error(
        formatMessage(deps.messages.restoreSameSourceTarget, { path: dbPath }),
      );
    }
  }
  if (opts.restoreFilePath && areSameFilePath(dbPath, opts.restoreFilePath)) {
    throw new Error(
      formatMessage(deps.messages.restoreSameSourceTarget, { path: dbPath }),
    );
  }
  // Never open or mutate an existing foreign/non-OwnBrain SQLite file as a restore target.
  assertValidRestoreTargetSqlite(dbPath);
  const adapter = new SQLiteAdapter(dbPath);
  await adapter.init();
  return {
    transport: createLocalRestoreTransport(adapter, deps.now),
    close: () => adapter.close(),
  };
}

async function resolveSourceTransport(
  opts: {
    sourceDb?: string;
    sourceUrl?: string;
    sourceToken?: string;
    cfAccessClientId?: string;
    cfAccessClientSecret?: string;
  },
  deps: RestoreCommandDeps,
): Promise<ResolvedSource | null> {
  if (opts.sourceDb && opts.sourceUrl) {
    throw new Error(deps.messages.restoreMutuallyExclusiveSource);
  }
  if (opts.sourceUrl) {
    const token = opts.sourceToken?.trim() ?? "";
    if (!token) {
      throw new Error(deps.messages.restoreSourceTokenRequired);
    }
    const config: RemoteClientConfig = {
      url: normalizeServerUrl(opts.sourceUrl),
      token,
      cfAccessClientId: opts.cfAccessClientId,
      cfAccessClientSecret: opts.cfAccessClientSecret,
      fetchImpl: deps.fetchImpl,
    };
    return {
      transport: createRemoteSourceFingerprintTransport(config),
      close: async () => {},
    };
  }
  if (opts.sourceDb) {
    const dbPath = resolve(opts.sourceDb.trim());
    // Never create or mutate a source SQLite file; read strictly read-only when checking fingerprint.
    return {
      transport: createLocalReadOnlySourceFingerprintTransport(dbPath),
      close: async () => {},
    };
  }
  return null;
}

export async function runRestoreCommand(
  argv: string[],
  deps: RestoreCommandDeps,
): Promise<number> {
  const { io, messages } = deps;

  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    io.stdout(`${messages.restoreUsage}\n`);
    return 0;
  }

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        db: { type: "string" },
        url: { type: "string" },
        token: { type: "string" },
        "source-db": { type: "string" },
        "source-url": { type: "string" },
        "source-token": { type: "string" },
        "source-scene": { type: "string" },
        "batch-size": { type: "string" },
        "max-batch-bytes": { type: "string" },
        standalone: { type: "boolean", default: false },
        confirm: { type: "boolean", default: false },
        "cf-access-client-id": { type: "string" },
        "cf-access-client-secret": { type: "string" },
        "source-cf-access-client-id": { type: "string" },
        "source-cf-access-client-secret": { type: "string" },
        lang: { type: "string" },
      },
    });
  } catch (err) {
    reportParseArgsError(err, io, messages);
    io.stderr(`${messages.restoreUsage}\n`);
    return 1;
  }

  const firstPositional = parsed.positionals[0];
  if (!firstPositional) {
    io.stderr(`${messages.restoreUsage}\n`);
    return 1;
  }

  const explicitDb = parsed.values.db as string | undefined;
  const rawUrl = parsed.values.url as string | undefined;
  const rawToken =
    (parsed.values.token as string | undefined) ?? deps.env.OWNBRAIN_TOKEN;
  const sourceDb = parsed.values["source-db"] as string | undefined;
  const sourceUrl = parsed.values["source-url"] as string | undefined;
  const sourceToken =
    (parsed.values["source-token"] as string | undefined) ??
    deps.env.OWNBRAIN_SOURCE_TOKEN;
  const sourceScene =
    (parsed.values["source-scene"] as string | undefined)?.trim() || undefined;
  const standalone = Boolean(parsed.values.standalone);
  const confirm = Boolean(parsed.values.confirm);
  const cfAccessClientId =
    (parsed.values["cf-access-client-id"] as string | undefined) ??
    deps.env.OWNBRAIN_CF_ACCESS_CLIENT_ID;
  const cfAccessClientSecret =
    (parsed.values["cf-access-client-secret"] as string | undefined) ??
    deps.env.OWNBRAIN_CF_ACCESS_CLIENT_SECRET;
  const sourceCfAccessClientId =
    (parsed.values["source-cf-access-client-id"] as string | undefined) ??
    deps.env.OWNBRAIN_SOURCE_CF_ACCESS_CLIENT_ID;
  const sourceCfAccessClientSecret =
    (parsed.values["source-cf-access-client-secret"] as string | undefined) ??
    deps.env.OWNBRAIN_SOURCE_CF_ACCESS_CLIENT_SECRET;

  // Subcommand: `ownbrain restore status`
  if (firstPositional === "status") {
    let target: ResolvedTarget | null = null;
    try {
      target = await resolveTargetTransport(
        {
          explicitDb,
          defaultDbPath: deps.defaultDbPath,
          rawUrl,
          rawToken,
          cfAccessClientId,
          cfAccessClientSecret,
          sourceDb,
        },
        deps,
      );
      const status = await target.transport.getStatus();
      if (!status.active || !status.session) {
        io.stdout(`${messages.restoreStatusNone}\n`);
        return 0;
      }
      const s = status.session;
      io.stdout(
        `${formatMessage(messages.restoreStatusActive, {
          id: s.id,
          next: s.next_batch_index,
          totalBatches: s.total_batches,
          totalItems: s.total_items,
          batchSize: s.batch_size,
          maxBatchBytes: s.max_batch_bytes,
          requireSourceCheck: s.require_source_check ? "yes" : "no",
          updatedAt: s.updated_at,
        })}\n`,
      );
      return 0;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      io.stderr(`${formatMessage(messages.restoreFailed, { detail })}\n`);
      return 1;
    } finally {
      if (target) {
        await target.close().catch(() => {});
      }
    }
  }

  // Subcommand: `ownbrain restore abort --confirm`
  if (firstPositional === "abort") {
    if (!confirm) {
      io.stderr(`${messages.restoreAbortNeedsConfirm}\n`);
      return 1;
    }
    let target: ResolvedTarget | null = null;
    try {
      target = await resolveTargetTransport(
        {
          explicitDb,
          defaultDbPath: deps.defaultDbPath,
          rawUrl,
          rawToken,
          cfAccessClientId,
          cfAccessClientSecret,
          sourceDb,
        },
        deps,
      );
      const status = await target.transport.getStatus();
      if (!status.active || !status.session) {
        io.stderr(`${messages.restoreStatusNone}\n`);
        return 1;
      }
      const res = await target.transport.abort(status.session.id);
      io.stdout(
        `${formatMessage(messages.restoreAborted, { id: res.session_id })}\n`,
      );
      return 0;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      io.stderr(`${formatMessage(messages.restoreFailed, { detail })}\n`);
      return 1;
    } finally {
      if (target) {
        await target.close().catch(() => {});
      }
    }
  }

  // Subcommand: `ownbrain restore finalize [--standalone | --source-db ... | --source-url ...]`
  if (firstPositional === "finalize") {
    let target: ResolvedTarget | null = null;
    let source: ResolvedSource | null = null;
    try {
      target = await resolveTargetTransport(
        {
          explicitDb,
          defaultDbPath: deps.defaultDbPath,
          rawUrl,
          rawToken,
          cfAccessClientId,
          cfAccessClientSecret,
          sourceDb,
        },
        deps,
      );
      const status = await target.transport.getStatus();
      if (!status.active || !status.session) {
        io.stderr(`${messages.restoreStatusNone}\n`);
        return 1;
      }
      const session = status.session;
      const verified = await target.transport.verify(session.id);
      if (!verified.ok) {
        io.stderr(
          `${formatMessage(messages.restoreVerifyMismatch, {
            reasons: verified.errors.join("; "),
          })}\n`,
        );
        return 1;
      }

      // Reject any attempt to narrow or widen the session's persisted source verification scope.
      if (sourceScene !== undefined) {
        assertRestoreScopeMatches(session.source_scope_scene, sourceScene);
      }

      if (standalone) {
        const rawDone = await target.transport.complete({
          session_id: session.id,
          standalone: true,
        });
        const done = assertValidRestoreCompleteResult(rawDone, {
          sessionId: session.id,
          totalItems: session.total_items,
          snapshotHash: verified.actual.snapshot_hash,
          mode: "standalone",
        });
        io.stdout(
          `${formatMessage(messages.restoreCompleteStandalone, {
            total: done.total_items,
            hash: done.snapshot_hash,
          })}\n`,
        );
        return 0;
      }

      source = await resolveSourceTransport(
        {
          sourceDb,
          sourceUrl,
          sourceToken,
          cfAccessClientId: sourceCfAccessClientId,
          cfAccessClientSecret: sourceCfAccessClientSecret,
        },
        deps,
      );

      if (!source) {
        if (session.require_source_check) {
          io.stderr(`${messages.restoreLockedSourceRequired}\n`);
          return 2;
        }
        // User omitted both `--source-*` and `--standalone`: do NOT fabricate `standalone: true`
        // so a concurrent command adding source verification keeps the store locked.
        let rawDone;
        try {
          rawDone = await target.transport.complete({
            session_id: session.id,
          });
        } catch (err) {
          if (
            err instanceof RestoreConflictError &&
            err.code === "RESTORE_SOURCE_CHECK_REQUIRED"
          ) {
            io.stderr(`${messages.restoreLockedSourceRequired}\n`);
            return 2;
          }
          throw err;
        }
        const done = assertValidRestoreCompleteResult(rawDone, {
          sessionId: session.id,
          totalItems: session.total_items,
          snapshotHash: verified.actual.snapshot_hash,
          mode: "standalone",
        });
        io.stdout(
          `${formatMessage(messages.restoreCompleteStandalone, {
            total: done.total_items,
            hash: done.snapshot_hash,
          })}\n`,
        );
        return 0;
      }

      // If source verification is introduced for the first time at `finalize`, persist
      // `require_source_check = true` on the active session BEFORE contacting the source so
      // a subsequent omitted-source finalize cannot unlock the store after drift/unreachability.
      if (!session.require_source_check) {
        const upgraded = await target.transport.startOrResume({
          file_fingerprint: session.file_fingerprint,
          batch_size: session.batch_size,
          max_batch_bytes: session.max_batch_bytes,
          total_items: session.total_items,
          total_batches: session.total_batches,
          expected_active_count: session.expected_active_count,
          expected_links_count: session.expected_links_count,
          expected_manifest_hash: session.expected_manifest_hash,
          require_source_check: true,
          source_scope_scene: session.source_scope_scene,
          fallback_timestamp: session.started_at,
        });
        if (
          !upgraded.resumed ||
          upgraded.session.id !== session.id ||
          !upgraded.session.require_source_check
        ) {
          if (!upgraded.resumed) {
            await target.transport.abort(upgraded.session.id).catch(() => {});
          }
          throw new RestoreConflictError(
            "RESTORE_SESSION_NOT_ACTIVE",
            "Restore session state changed concurrently while persisting source verification requirement",
          );
        }
      }

      // Strictly query the persisted session scope (null = full store), NEVER an overridden CLI flag.
      let sourceFp;
      try {
        sourceFp = await source.transport.getFingerprint(
          session.source_scope_scene ?? undefined,
        );
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        io.stderr(
          `${formatMessage(messages.restoreLockedSourceUnreachable, { detail })}\n`,
        );
        return 2;
      }

      if (sourceFp.snapshot_hash !== session.expected_manifest_hash) {
        io.stderr(
          `${formatMessage(messages.restoreLockedSourceChanged, {
            expected: session.expected_manifest_hash,
            actual: sourceFp.snapshot_hash,
          })}\n`,
        );
        return 2;
      }

      const rawDone = await target.transport.complete({
        session_id: session.id,
        source_verified: true,
      });
      const done = assertValidRestoreCompleteResult(rawDone, {
        sessionId: session.id,
        totalItems: session.total_items,
        snapshotHash: verified.actual.snapshot_hash,
        mode: "source_verified",
      });
      const scopeLabel =
        session.source_scope_scene === null
          ? messages.restoreScopeFullStore
          : formatMessage(messages.restoreScopeScene, {
              scene: session.source_scope_scene,
            });
      io.stdout(
        `${formatMessage(messages.restoreCompleteSourceVerified, {
          total: done.total_items,
          hash: done.snapshot_hash,
          scope: scopeLabel,
          checkedAt: deps.now().toISOString(),
        })}\n`,
      );
      return 0;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      io.stderr(`${formatMessage(messages.restoreFailed, { detail })}\n`);
      return 1;
    } finally {
      if (source) {
        await source.close().catch(() => {});
      }
      if (target) {
        await target.close().catch(() => {});
      }
    }
  }

  // Main command: `ownbrain restore <file.json> ...`
  const filePath = resolve(firstPositional);
  if (!existsSync(filePath)) {
    io.stderr(
      `${formatMessage(messages.restoreFileNotFound, { path: filePath })}\n`,
    );
    return 1;
  }

  let batchSize: number | undefined;
  let maxBatchBytes: number | undefined;
  try {
    batchSize = parsePositiveIntOption(
      parsed.values["batch-size"] as string | undefined,
      "--batch-size",
    );
    maxBatchBytes = parsePositiveIntOption(
      parsed.values["max-batch-bytes"] as string | undefined,
      "--max-batch-bytes",
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    io.stderr(`${detail}\n`);
    return 1;
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    io.stderr(
      `${formatMessage(messages.restoreInvalidJson, { detail })}\n`,
    );
    return 1;
  }

  // Step 1: Pre-check file BEFORE opening/locking target B
  let plan;
  try {
    plan = await prepareRestorePlan(rawJson, {
      batchSize,
      maxBatchBytes,
      fallbackNowIso: deps.now().toISOString(),
    });
  } catch (err) {
    if (err instanceof RestoreFileInvalidError) {
      io.stderr(`${messages.restorePrecheckFailedHeader}\n`);
      for (const detail of err.details) {
        io.stderr(`  - ${detail}\n`);
      }
      return 1;
    }
    const detail = err instanceof Error ? err.message : String(err);
    io.stderr(`${formatMessage(messages.restoreFailed, { detail })}\n`);
    return 1;
  }

  let target: ResolvedTarget | null = null;
  let source: ResolvedSource | null = null;
  try {
    target = await resolveTargetTransport(
      {
        explicitDb,
        defaultDbPath: deps.defaultDbPath,
        rawUrl,
        rawToken,
        cfAccessClientId,
        cfAccessClientSecret,
        sourceDb,
        restoreFilePath: filePath,
      },
      deps,
    );
    source = await resolveSourceTransport(
      {
        sourceDb,
        sourceUrl,
        sourceToken,
        cfAccessClientId: sourceCfAccessClientId,
        cfAccessClientSecret: sourceCfAccessClientSecret,
      },
      deps,
    );

    const requestedScope =
      sourceScene !== undefined ? sourceScene : source ? null : undefined;
    const outcome = await runRestoreFlow({
      plan,
      target: target.transport,
      source: source?.transport,
      allowStandaloneUnlock: standalone,
      sourceScopeScene: requestedScope,
    });

    if (outcome.status === "completed_source_verified") {
      const verifiedScope = outcome.sourceSnapshot?.scope_scene ?? null;
      const scopeLabel =
        verifiedScope === null
          ? messages.restoreScopeFullStore
          : formatMessage(messages.restoreScopeScene, { scene: verifiedScope });
      io.stdout(
        `${formatMessage(messages.restoreCompleteSourceVerified, {
          total: outcome.totalItems,
          hash: outcome.targetSnapshotHash,
          scope: scopeLabel,
          checkedAt: deps.now().toISOString(),
        })}\n`,
      );
      return 0;
    }

    if (outcome.status === "completed_standalone") {
      io.stdout(
        `${formatMessage(messages.restoreCompleteStandalone, {
          total: outcome.totalItems,
          hash: outcome.targetSnapshotHash,
        })}\n`,
      );
      return 0;
    }

    if (outcome.status === "locked_source_changed") {
      io.stderr(
        `${formatMessage(messages.restoreLockedSourceChanged, {
          expected: outcome.expectedManifestHash,
          actual: outcome.sourceSnapshot?.snapshot_hash ?? "unknown",
        })}\n`,
      );
      return 2;
    }

    if (outcome.status === "locked_source_unreachable") {
      io.stderr(
        `${formatMessage(messages.restoreLockedSourceUnreachable, {
          detail: outcome.sourceError ?? "unknown error",
        })}\n`,
      );
      return 2;
    }

    // locked_source_required
    io.stderr(`${messages.restoreLockedSourceRequired}\n`);
    return 2;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    io.stderr(`${formatMessage(messages.restoreFailed, { detail })}\n`);
    return 1;
  } finally {
    if (source) {
      await source.close().catch(() => {});
    }
    if (target) {
      await target.close().catch(() => {});
    }
  }
}
