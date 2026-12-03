#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { detectLanguage, formatMessage, getMessages } from "../i18n/index.js";
import { runTokenCommand, type CliIo } from "./token.js";

export interface RunCliOptions {
  io?: CliIo;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  systemLocale?: string;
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

  if (command === "token") {
    return runTokenCommand(leading.rest.slice(1), {
      io,
      messages,
      env,
      now,
      defaultDbPath: leading.db,
    });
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
