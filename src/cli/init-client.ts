import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { formatMessage, type Messages } from "../i18n/index.js";
import type { CliIo } from "./token.js";

export type SupportedClient = "antigravity" | "claude-code" | "cursor";
export type ClientTargetArg = SupportedClient | "all";
export type TransportMode = "stdio" | "http";

export interface InitClientCommandDeps {
  io: CliIo;
  messages: Messages;
  env: Record<string, string | undefined>;
  defaultDbPath?: string;
  nodeExecPath?: string;
  cliEntryPath?: string;
}

const CLIENT_TARGETS: readonly SupportedClient[] = [
  "antigravity",
  "claude-code",
  "cursor",
];

const DEFAULT_HTTP_URL = "http://127.0.0.1:3777/mcp";

/**
 * Resolves the absolute path to the local compiled CLI entry (`dist/cli/index.js`),
 * avoiding `npx ownbrain` because the package is unpublished (`private: true`).
 */
function resolveCliEntryPath(): string {
  const siblingJs = fileURLToPath(new URL("./index.js", import.meta.url));
  if (existsSync(siblingJs)) {
    try {
      return realpathSync(siblingJs);
    } catch {
      return resolve(siblingJs);
    }
  }
  return resolve(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "dist",
    "cli",
    "index.js",
  );
}

function targetRelativePath(client: SupportedClient): string {
  switch (client) {
    case "claude-code":
      return ".mcp.json";
    case "cursor":
      return join(".cursor", "mcp.json");
    case "antigravity":
      return join(".agents", "mcp_config.json");
  }
}

function buildOwnBrainServerEntry(
  client: SupportedClient,
  mode: TransportMode,
  options: {
    url: string;
    dbPath?: string;
    nodeExecPath: string;
    cliEntryPath: string;
  },
): Record<string, unknown> {
  if (mode === "http") {
    if (client === "antigravity") {
      // Antigravity MCP schema uses `serverUrl` for remote Streamable HTTP servers.
      return {
        serverUrl: options.url,
        headers: {
          Authorization: "Bearer <YOUR_OWNBRAIN_TOKEN>",
        },
      };
    }
    return {
      type: "http",
      url: options.url,
      headers: {
        Authorization: "Bearer <YOUR_OWNBRAIN_TOKEN>",
      },
    };
  }

  const args = [options.cliEntryPath, "stdio"];
  if (options.dbPath && options.dbPath.trim().length > 0) {
    args.push("--db", options.dbPath.trim());
  }
  return {
    command: options.nodeExecPath,
    args,
  };
}

function buildConfigJson(
  client: SupportedClient,
  mode: TransportMode,
  options: {
    url: string;
    dbPath?: string;
    nodeExecPath: string;
    cliEntryPath: string;
  },
): string {
  const payload = {
    mcpServers: {
      ownbrain: buildOwnBrainServerEntry(client, mode, options),
    },
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function extractUnknownOption(message: string): string | null {
  const match = /Unknown option ['"]([^'"]+)['"]/i.exec(message);
  return match?.[1] ?? null;
}

function extractMissingOptionArg(message: string): string | null {
  const match = /Option ['"]([^'"]+)['"].*requires an argument/i.exec(message);
  return match?.[1] ?? null;
}

export async function runInitClientCommand(
  args: string[],
  deps: InitClientCommandDeps,
): Promise<number> {
  let values: {
    client?: string;
    mode?: string;
    url?: string;
    dir?: string;
    db?: string;
    lang?: string;
    help?: boolean;
  };
  let positionals: string[];

  try {
    const parsed = parseArgs({
      args,
      options: {
        client: { type: "string" },
        mode: { type: "string" },
        url: { type: "string" },
        dir: { type: "string" },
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
    deps.io.stdout(`${deps.messages.initClientUsage}\n`);
    return 0;
  }

  if (positionals.length > 0) {
    deps.io.stderr(
      `${formatMessage(deps.messages.unknownCommand, { command: positionals[0]! })}\n`,
    );
    deps.io.stderr(`${deps.messages.initClientUsage}\n`);
    return 1;
  }

  const rawClient = (values.client ?? "all").trim().toLowerCase();
  let clients: SupportedClient[];
  if (rawClient === "all") {
    clients = [...CLIENT_TARGETS];
  } else if (
    rawClient === "antigravity" ||
    rawClient === "claude-code" ||
    rawClient === "cursor"
  ) {
    clients = [rawClient];
  } else {
    deps.io.stderr(
      `${formatMessage(deps.messages.invalidClientTarget, { client: values.client ?? "" })}\n`,
    );
    return 1;
  }

  const rawMode = (values.mode ?? "stdio").trim().toLowerCase();
  if (rawMode !== "stdio" && rawMode !== "http") {
    deps.io.stderr(
      `${formatMessage(deps.messages.invalidTransportMode, { mode: values.mode ?? "" })}\n`,
    );
    return 1;
  }
  const mode: TransportMode = rawMode;

  const targetDir = resolve(values.dir?.trim() || process.cwd());
  const url = values.url?.trim() || DEFAULT_HTTP_URL;
  const rawDbPath = values.db?.trim() || deps.defaultDbPath?.trim();
  const dbPath = rawDbPath ? resolve(rawDbPath) : undefined;
  const nodeExecPath = deps.nodeExecPath ?? process.execPath;
  const cliEntryPath = deps.cliEntryPath ?? resolveCliEntryPath();

  for (const client of clients) {
    const renderedConfig = buildConfigJson(client, mode, {
      url,
      dbPath,
      nodeExecPath,
      cliEntryPath,
    });
    const configPath = join(targetDir, targetRelativePath(client));
    mkdirSync(dirname(configPath), { recursive: true });

    if (existsSync(configPath)) {
      // Never overwrite an existing user configuration file; write a sibling example snippet instead.
      const examplePath = `${configPath}.ownbrain.example`;
      writeFileSync(examplePath, renderedConfig, "utf8");
      deps.io.stdout(
        `${formatMessage(deps.messages.initClientSkippedExisting, {
          client,
          path: configPath,
          examplePath,
        })}\n`,
      );
    } else {
      writeFileSync(configPath, renderedConfig, { encoding: "utf8", flag: "wx" });
      deps.io.stdout(
        `${formatMessage(deps.messages.initClientCreated, {
          client,
          path: configPath,
        })}\n`,
      );
    }
  }

  if (mode === "http") {
    deps.io.stdout(`${deps.messages.initClientHttpHint}\n`);
  }

  return 0;
}
