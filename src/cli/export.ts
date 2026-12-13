import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SQLiteAdapter } from "../adapters/sqlite.js";
import {
  computeSnapshotFingerprint,
  exportMemoryTool,
  restoreFileSchema,
  type AuthContext,
  type ExportMemoryResult,
} from "../core/index.js";
import { formatMessage, type Messages } from "../i18n/index.js";
import { reportParseArgsError } from "./args-helper.js";
import {
  fetchRemoteExport,
  normalizeServerUrl,
  type RemoteClientConfig,
} from "./http-client.js";
import { resolveDbPath, type CliIo } from "./token.js";

export interface ExportCommandDeps {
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

function writeFileAtomically0600(outPath: string, content: string): void {
  const parentDir = dirname(outPath);
  const parentExisted = existsSync(parentDir);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  if (!parentExisted && process.platform !== "win32") {
    chmodSync(parentDir, 0o700);
  }

  // Stage inside a private 0700 directory on the same filesystem so no other local user
  // can read plaintext memories at any point before chmod 0600 + atomic rename.
  const stageDir = mkdtempSync(join(parentDir, ".ownbrain-exp-"));
  const stagedPath = join(stageDir, "export.json");
  try {
    if (process.platform !== "win32") {
      chmodSync(stageDir, 0o700);
    }
    writeFileSync(stagedPath, content, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      chmodSync(stagedPath, 0o600);
    }
    renameSync(stagedPath, outPath);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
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
      const dbPath = resolveDbPath(
        explicitDb,
        deps.defaultDbPath,
        deps.env,
      );
      if (!existsSync(dbPath)) {
        io.stderr(
          `${formatMessage(messages.backupSourceNotFound, { path: dbPath })}\n`,
        );
        return 1;
      }
      const adapter = new SQLiteAdapter(dbPath);
      await adapter.init();
      try {
        exportResult = await exportMemoryTool(
          { adapter, auth: LOCAL_ADMIN_AUTH, now: deps.now },
          { format: "json", ...(scene ? { scene } : {}) },
        );
      } finally {
        await adapter.close();
      }
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    io.stderr(`${formatMessage(messages.exportFailed, { detail })}\n`);
    return 1;
  }

  const outPath = resolve(rawOut.trim());
  try {
    writeFileAtomically0600(outPath, exportResult.content);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    io.stderr(`${formatMessage(messages.exportFailed, { detail })}\n`);
    return 1;
  }

  // Read back and verify written JSON file integrity before reporting success
  let readBackParsed: ReturnType<typeof restoreFileSchema.parse>;
  let snapshotHash: string;
  let activeCount: number;
  let supersededCount: number;
  let danglingCrossSceneLinks = 0;
  try {
    const writtenText = readFileSync(outPath, "utf8");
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
    const fallbackNow = deps.now().toISOString();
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
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    io.stderr(`${formatMessage(messages.exportVerifyFailed, { detail })}\n`);
    return 1;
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
