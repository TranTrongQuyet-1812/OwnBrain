import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  getSkillMarkdown,
  mergeRuleBlock,
  renderNewRuleFile,
} from "../ai-guides/templates.js";
import {
  formatMessage,
  type Messages,
  type Language,
} from "../i18n/index.js";
import type { CliIo } from "./token.js";

export type SupportedClient = "antigravity" | "claude-code" | "cursor";
export type ClientTargetArg = SupportedClient | "all";
export type TransportMode = "stdio" | "http";

export interface InitClientCommandDeps {
  io: CliIo;
  messages: Messages;
  lang: Language;
  env: Record<string, string | undefined>;
  defaultDbPath?: string;
  homeDir?: string;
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

/**
 * Official rule and skill paths verified against Claude Code, Antigravity, and Cursor docs:
 * - Claude Code: project `CLAUDE.md` + `.claude/skills/ownbrain/SKILL.md`;
 *   global `~/.claude/CLAUDE.md` + `~/.claude/skills/ownbrain/SKILL.md`.
 * - Antigravity: project `GEMINI.md` + `.agents/skills/ownbrain/SKILL.md`;
 *   global `~/.gemini/GEMINI.md` + `~/.gemini/config/skills/ownbrain/SKILL.md`.
 * - Cursor: project `.cursor/rules/ownbrain.mdc` + `.cursor/skills/ownbrain/SKILL.md`;
 *   global `~/.cursor/rules/ownbrain.mdc` (plus Settings -> Rules notice) + `~/.cursor/skills/ownbrain/SKILL.md`.
 */
function resolveGuidePaths(
  client: SupportedClient,
  baseDir: string,
  isGlobal: boolean,
): { rulePath: string; skillPath: string; cursorMdc: boolean } {
  if (isGlobal) {
    switch (client) {
      case "claude-code":
        return {
          rulePath: join(baseDir, ".claude", "CLAUDE.md"),
          skillPath: join(baseDir, ".claude", "skills", "ownbrain", "SKILL.md"),
          cursorMdc: false,
        };
      case "antigravity":
        return {
          rulePath: join(baseDir, ".gemini", "GEMINI.md"),
          skillPath: join(
            baseDir,
            ".gemini",
            "config",
            "skills",
            "ownbrain",
            "SKILL.md",
          ),
          cursorMdc: false,
        };
      case "cursor":
        return {
          rulePath: join(baseDir, ".cursor", "rules", "ownbrain.mdc"),
          skillPath: join(baseDir, ".cursor", "skills", "ownbrain", "SKILL.md"),
          cursorMdc: true,
        };
    }
  }

  switch (client) {
    case "claude-code":
      return {
        rulePath: join(baseDir, "CLAUDE.md"),
        skillPath: join(baseDir, ".claude", "skills", "ownbrain", "SKILL.md"),
        cursorMdc: false,
      };
    case "antigravity":
      return {
        rulePath: join(baseDir, "GEMINI.md"),
        skillPath: join(baseDir, ".agents", "skills", "ownbrain", "SKILL.md"),
        cursorMdc: false,
      };
    case "cursor":
      return {
        rulePath: join(baseDir, ".cursor", "rules", "ownbrain.mdc"),
        skillPath: join(baseDir, ".cursor", "skills", "ownbrain", "SKILL.md"),
        cursorMdc: true,
      };
  }
}

function resolveUniqueBackupPath(filePath: string): string {
  const defaultBackup = `${filePath}.bak`;
  if (!existsSync(defaultBackup)) {
    return defaultBackup;
  }
  let suffix = 1;
  while (existsSync(`${defaultBackup}.${suffix}`)) {
    suffix++;
  }
  return `${defaultBackup}.${suffix}`;
}

function buildOwnBrainServerEntry(
  client: SupportedClient,
  mode: TransportMode,
  options: {
    url: string;
    cfAccess: boolean;
    dbPath?: string;
    nodeExecPath: string;
    cliEntryPath: string;
  },
): Record<string, unknown> {
  if (mode === "http") {
    const headers: Record<string, string> = {
      Authorization: "Bearer <YOUR_OWNBRAIN_TOKEN>",
    };
    if (options.cfAccess) {
      headers["CF-Access-Client-Id"] = "<YOUR_CF_ACCESS_CLIENT_ID>";
      headers["CF-Access-Client-Secret"] = "<YOUR_CF_ACCESS_CLIENT_SECRET>";
    }

    if (client === "antigravity") {
      // Antigravity MCP schema uses `serverUrl` for remote Streamable HTTP servers.
      return {
        serverUrl: options.url,
        headers,
      };
    }
    return {
      type: "http",
      url: options.url,
      headers,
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
    cfAccess: boolean;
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

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/**
 * Strictly validates that an existing rule file is valid UTF-8 without NUL bytes
 * (protecting UTF-16LE/BE or binary files from silent corruption).
 */
function decodeStrictUtf8RuleFile(rawBytes: Buffer): string | null {
  if (rawBytes.includes(0x00)) {
    return null;
  }
  if (
    rawBytes.length >= 2 &&
    ((rawBytes[0] === 0xff && rawBytes[1] === 0xfe) ||
      (rawBytes[0] === 0xfe && rawBytes[1] === 0xff))
  ) {
    return null;
  }
  try {
    return STRICT_UTF8_DECODER.decode(rawBytes);
  } catch {
    return null;
  }
}

function installRulesAndSkills(
  clients: readonly SupportedClient[],
  options: {
    baseDir: string;
    isGlobal: boolean;
    lang: Language;
    io: CliIo;
    messages: Messages;
  },
): number {
  const { baseDir, isGlobal, lang, io, messages } = options;

  // Pre-validate all existing rule files first (strict UTF-8 + marker integrity)
  // so an encoding error or corrupted marker aborts cleanly without touching any file.
  const planned = clients.map((client) => {
    const paths = resolveGuidePaths(client, baseDir, isGlobal);
    if (existsSync(paths.rulePath)) {
      const rawBytes = readFileSync(paths.rulePath);
      const existing = decodeStrictUtf8RuleFile(rawBytes);
      if (existing === null) {
        return {
          client,
          paths,
          invalidEncoding: true as const,
          existing: null,
          merged: null,
        };
      }
      const merged = mergeRuleBlock(existing, lang);
      return {
        client,
        paths,
        invalidEncoding: false as const,
        existing,
        merged,
      };
    }
    return {
      client,
      paths,
      invalidEncoding: false as const,
      existing: null,
      merged: null,
    };
  });

  for (const item of planned) {
    if (item.invalidEncoding) {
      io.stderr(
        `${formatMessage(messages.initClientRuleInvalidEncoding, {
          path: item.paths.rulePath,
        })}\n`,
      );
      return 1;
    }
    if (item.merged && !item.merged.ok) {
      io.stderr(
        `${formatMessage(messages.initClientRuleCorrupted, {
          path: item.paths.rulePath,
          reason: item.merged.reason,
        })}\n`,
      );
      return 1;
    }
  }

  const skillContent = getSkillMarkdown(lang);

  for (const item of planned) {
    const { client, paths, existing, merged } = item;

    // 1. Install or safely update rule file (raw-byte backup only when content actually changes)
    mkdirSync(dirname(paths.rulePath), { recursive: true });
    if (existing !== null && merged && merged.ok) {
      if (merged.content === existing) {
        io.stdout(
          `${formatMessage(messages.initClientRuleUpToDate, {
            client,
            path: paths.rulePath,
          })}\n`,
        );
      } else {
        const backupPath = resolveUniqueBackupPath(paths.rulePath);
        copyFileSync(paths.rulePath, backupPath);
        writeFileSync(paths.rulePath, merged.content, "utf8");
        io.stdout(
          `${formatMessage(messages.initClientRuleUpdated, {
            client,
            path: paths.rulePath,
            backupPath,
          })}\n`,
        );
      }
    } else {
      const freshRule = renderNewRuleFile(lang, { cursorMdc: paths.cursorMdc });
      writeFileSync(paths.rulePath, freshRule, { encoding: "utf8", flag: "wx" });
      io.stdout(
        `${formatMessage(messages.initClientRuleCreated, {
          client,
          path: paths.rulePath,
        })}\n`,
      );
    }

    if (isGlobal && client === "cursor") {
      io.stdout(
        `${formatMessage(messages.initClientCursorGlobalNote, {
          path: paths.rulePath,
        })}\n`,
      );
    }

    // 2. Install SKILL.md without ever overwriting a differing user-customized skill
    mkdirSync(dirname(paths.skillPath), { recursive: true });
    if (existsSync(paths.skillPath)) {
      const existingSkill = readFileSync(paths.skillPath, "utf8");
      if (existingSkill === skillContent) {
        io.stdout(
          `${formatMessage(messages.initClientSkillUpToDate, {
            client,
            path: paths.skillPath,
          })}\n`,
        );
      } else {
        io.stdout(
          `${formatMessage(messages.initClientSkillConflict, {
            client,
            path: paths.skillPath,
          })}\n`,
        );
      }
    } else {
      writeFileSync(paths.skillPath, skillContent, {
        encoding: "utf8",
        flag: "wx",
      });
      io.stdout(
        `${formatMessage(messages.initClientSkillCreated, {
          client,
          path: paths.skillPath,
        })}\n`,
      );
    }
  }

  return 0;
}

export async function runInitClientCommand(
  args: string[],
  deps: InitClientCommandDeps,
): Promise<number> {
  let values: {
    client?: string;
    mode?: string;
    url?: string;
    "cf-access"?: boolean;
    dir?: string;
    db?: string;
    lang?: string;
    "install-rules"?: boolean;
    global?: boolean;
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
        "cf-access": { type: "boolean" },
        dir: { type: "string" },
        db: { type: "string" },
        lang: { type: "string" },
        "install-rules": { type: "boolean" },
        global: { type: "boolean" },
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

  if (values.global && !values["install-rules"]) {
    deps.io.stderr(`${deps.messages.globalRequiresInstallRules}\n`);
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

  const cfAccess = Boolean(values["cf-access"]);
  if (cfAccess && mode !== "http") {
    deps.io.stderr(`${deps.messages.cfAccessRequiresHttpMode}\n`);
    return 1;
  }

  const targetDir = resolve(values.dir?.trim() || process.cwd());
  const url = values.url?.trim() || DEFAULT_HTTP_URL;
  const rawDbPath = values.db?.trim() || deps.defaultDbPath?.trim();
  const dbPath = rawDbPath ? resolve(rawDbPath) : undefined;
  const nodeExecPath = deps.nodeExecPath ?? process.execPath;
  const cliEntryPath = deps.cliEntryPath ?? resolveCliEntryPath();

  // If --install-rules is requested, validate/install rules & skills FIRST so a corrupted
  // marker file aborts cleanly before mutating any files.
  if (values["install-rules"]) {
    const guideBaseDir = values.global
      ? resolve(deps.homeDir ?? homedir())
      : targetDir;
    const rulesCode = installRulesAndSkills(clients, {
      baseDir: guideBaseDir,
      isGlobal: Boolean(values.global),
      lang: deps.lang,
      io: deps.io,
      messages: deps.messages,
    });
    if (rulesCode !== 0) {
      return rulesCode;
    }
  }

  for (const client of clients) {
    const renderedConfig = buildConfigJson(client, mode, {
      url,
      cfAccess,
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
    if (cfAccess) {
      deps.io.stdout(`${deps.messages.initClientCfAccessHint}\n`);
    }
  }

  return 0;
}
