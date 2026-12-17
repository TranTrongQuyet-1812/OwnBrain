#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { detectLanguage, formatMessage, getMessages } from "../i18n/index.js";
import {
  checkRuntimeSupport,
  type RuntimeCheckOptions,
} from "./runtime-check.js";
import type { HttpServerStartedInfo } from "./start.js";
import type { StdioStreams } from "./stdio.js";
import type { CliIo } from "./token.js";

export interface RunCliOptions {
  io?: CliIo;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  systemLocale?: string;
  homeDir?: string;
  runtimeCheck?: RuntimeCheckOptions;
  stdioStreams?: StdioStreams;
  signal?: AbortSignal;
  onHttpServerStarted?: (info: HttpServerStartedInfo) => void;
  fetchImpl?: typeof fetch;
}

interface LeadingGlobalOptions {
  lang?: string;
  db?: string;
  missingOption?: string;
  rest: string[];
}

function extractLangAnywhere(argv: readonly string[]): string | undefined {
  let lang: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--lang" && i + 1 < argv.length) {
      lang = argv[i + 1];
      i++;
    } else if (arg?.startsWith("--lang=")) {
      lang = arg.slice("--lang=".length);
    }
  }
  return lang;
}

/**
 * Parses global options (`--lang`, `--db`) placed before the subcommand so
 * both `ownbrain --lang vi token list` and `ownbrain token list --lang vi` work.
 */
function parseLeadingGlobalOptions(argv: readonly string[]): LeadingGlobalOptions {
  let lang: string | undefined;
  let db: string | undefined;
  let i = 0;

  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === "--lang") {
      if (i + 1 >= argv.length) {
        return { lang, db, missingOption: "--lang", rest: [] };
      }
      lang = argv[i + 1];
      i += 2;
      continue;
    }
    if (arg.startsWith("--lang=")) {
      lang = arg.slice("--lang=".length);
      i += 1;
      continue;
    }
    if (arg === "--db") {
      if (i + 1 >= argv.length) {
        return { lang, db, missingOption: "--db", rest: [] };
      }
      db = argv[i + 1];
      i += 2;
      continue;
    }
    if (arg.startsWith("--db=")) {
      db = arg.slice("--db=".length);
      i += 1;
      continue;
    }
    break;
  }

  return { lang, db, rest: argv.slice(i) };
}

export async function runCli(
  argv: string[],
  options?: RunCliOptions,
): Promise<number> {
  const io: CliIo = options?.io ?? {
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
  };
  const env = options?.env ?? process.env;
  const now = options?.now ?? (() => new Date());

  const leading = parseLeadingGlobalOptions(argv);
  const langFlag = extractLangAnywhere(argv) ?? leading.lang;
  const lang = detectLanguage(
    langFlag ? { ...env, OWNBRAIN_LANG: langFlag } : env,
    options?.systemLocale,
  );
  const messages = getMessages(lang);

  // Verify Node >=22.16 / >=24 and SQLite FTS5 BEFORE dynamically importing
  // modules that load `node:sqlite`, so older Node runtimes get a localized error.
  const runtime = await checkRuntimeSupport(options?.runtimeCheck);
  if (!runtime.ok) {
    const template =
      runtime.reason === "node_version"
        ? messages.unsupportedNodeVersion
        : messages.missingSqliteFts5;
    io.stderr(`${formatMessage(template, { version: runtime.version })}\n`);
    return 1;
  }

  if (leading.missingOption) {
    io.stderr(
      `${formatMessage(messages.missingRequiredOption, { option: leading.missingOption })}\n`,
    );
    return 1;
  }

  const command = leading.rest[0];
  if (!command || command === "-h" || command === "--help") {
    io.stdout(`${messages.cliUsage}\n`);
    return 0;
  }

  if (command === "start") {
    const { runStartCommand } = await import("./start.js");
    return runStartCommand(leading.rest.slice(1), {
      io,
      messages,
      lang,
      env,
      now,
      defaultDbPath: leading.db,
      signal: options?.signal,
      onHttpServerStarted: options?.onHttpServerStarted,
    });
  }

  if (command === "init-client") {
    const { runInitClientCommand } = await import("./init-client.js");
    return runInitClientCommand(leading.rest.slice(1), {
      io,
      messages,
      lang,
      env,
      defaultDbPath: leading.db,
      homeDir: options?.homeDir,
    });
  }

  if (command === "backup") {
    const { runBackupCommand } = await import("./backup.js");
    return runBackupCommand(leading.rest.slice(1), {
      io,
      messages,
      env,
      now,
      defaultDbPath: leading.db,
    });
  }

  if (command === "export") {
    const { runExportCommand } = await import("./export.js");
    return runExportCommand(leading.rest.slice(1), {
      io,
      messages,
      env,
      now,
      defaultDbPath: leading.db,
      fetchImpl: options?.fetchImpl,
    });
  }

  if (command === "restore") {
    const { runRestoreCommand } = await import("./restore.js");
    return runRestoreCommand(leading.rest.slice(1), {
      io,
      messages,
      env,
      now,
      defaultDbPath: leading.db,
      fetchImpl: options?.fetchImpl,
    });
  }

  if (command === "migrate-tencent") {
    const { runMigrateTencentCommand } = await import("./migrate-tencent.js");
    return runMigrateTencentCommand(leading.rest.slice(1), {
      io,
      messages,
      env,
      now,
      defaultDbPath: leading.db,
    });
  }

  if (command === "stdio") {
    const { runStdioCommand } = await import("./stdio.js");
    return runStdioCommand(leading.rest.slice(1), {
      io,
      messages,
      env,
      now,
      defaultDbPath: leading.db,
      stdioStreams: options?.stdioStreams,
    });
  }

  if (command === "token" || command === "init-admin") {
    const tokenMod = await import("./token.js");
    const deps = {
      io,
      messages,
      env,
      now,
      defaultDbPath: leading.db,
    };
    return command === "init-admin"
      ? tokenMod.runInitAdminCommand(leading.rest.slice(1), deps)
      : tokenMod.runTokenCommand(leading.rest.slice(1), deps);
  }

  io.stderr(`${formatMessage(messages.unknownCommand, { command })}\n`);
  io.stderr(`${messages.cliUsage}\n`);
  return 1;
}

function isDirectCliInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isDirectCliInvocation()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      const detail = err instanceof Error ? err.message : "Unexpected CLI error";
      process.stderr.write(`${detail}\n`);
      process.exitCode = 1;
    },
  );
}
