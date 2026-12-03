import type { Readable, Writable } from "node:stream";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SQLiteAdapter } from "../adapters/sqlite.js";
import { createLocalStdioAuthContext } from "../core/index.js";
import { formatMessage, type Messages } from "../i18n/index.js";
import { createOwnBrainMcpServer } from "../server/mcp-server.js";
import { resolveDbPath, type CliIo } from "./token.js";

export interface StdioStreams {
  stdin: Readable;
  stdout: Writable;
}

export interface StdioCommandDeps {
  io: CliIo;
  messages: Messages;
  env: Record<string, string | undefined>;
  now: () => Date;
  defaultDbPath?: string;
  stdioStreams?: StdioStreams;
}

function extractUnknownOption(message: string): string | null {
  const match = /Unknown option ['"]([^'"]+)['"]/i.exec(message);
  return match?.[1] ?? null;
}

function extractMissingOptionArg(message: string): string | null {
  const match = /Option ['"]([^'"]+)['"].*requires an argument/i.exec(message);
  return match?.[1] ?? null;
}

export async function runStdioCommand(
  args: string[],
  deps: StdioCommandDeps,
): Promise<number> {
  let values: { db?: string; lang?: string; help?: boolean };
  let positionals: string[];

  try {
    const parsed = parseArgs({
      args,
      options: {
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
    deps.io.stdout(`${deps.messages.stdioUsage}\n`);
    return 0;
  }

  if (positionals.length > 0) {
    deps.io.stderr(
      `${formatMessage(deps.messages.unknownCommand, { command: positionals[0]! })}\n`,
    );
    deps.io.stderr(`${deps.messages.stdioUsage}\n`);
    return 1;
  }

  const dbPath = resolveDbPath(values.db, deps.defaultDbPath, deps.env);
  const adapter = new SQLiteAdapter(dbPath);
  await adapter.init();

  const mcpServer = createOwnBrainMcpServer({
    adapter,
    auth: createLocalStdioAuthContext(),
    now: deps.now,
  });

  const stdin = deps.stdioStreams?.stdin ?? process.stdin;
  const stdout = deps.stdioStreams?.stdout ?? process.stdout;
  const transport = new StdioServerTransport(stdin, stdout);

  try {
    await mcpServer.connect(transport);
  } catch (err) {
    await adapter.close().catch(() => {});
    throw err;
  }

  // Wait until stdin closes, transport closes, or a termination signal arrives,
  // then close the server and SQLite adapter cleanly without writing to stdout.
  return new Promise<number>((resolve) => {
    let settled = false;

    const cleanup = () => {
      stdin.off("end", onShutdown);
      stdin.off("close", onShutdown);
      if (!deps.stdioStreams) {
        process.off("SIGINT", onShutdown);
        process.off("SIGTERM", onShutdown);
      }
    };

    const onShutdown = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      Promise.resolve()
        .then(() => mcpServer.close())
        .catch(() => {})
        .then(() => adapter.close())
        .catch(() => {})
        .finally(() => resolve(0));
    };

    const prevOnClose = transport.onclose;
    transport.onclose = () => {
      prevOnClose?.();
      onShutdown();
    };

    stdin.once("end", onShutdown);
    stdin.once("close", onShutdown);
    if (!deps.stdioStreams) {
      process.once("SIGINT", onShutdown);
      process.once("SIGTERM", onShutdown);
    }
  });
}
