import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { runCli } from "../src/cli/index.js";
import {
  checkRuntimeSupport,
  isSupportedNodeVersion,
} from "../src/cli/runtime-check.js";
import {
  createLocalStdioAuthContext,
  MCP_TOOL_NAMES,
} from "../src/core/index.js";
import { en, vi } from "../src/i18n/index.js";
import { createOwnBrainMcpServer } from "../src/server/mcp-server.js";

function extractPlaceholders(template: string): string[] {
  const matches = template.match(/\{[a-zA-Z0-9_]+\}/g) ?? [];
  return Array.from(new Set(matches)).sort();
}

function parseToolJson<T>(result: {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
}): T {
  expect(result.isError).not.toBe(true);
  const text = result.content?.[0]?.text;
  expect(typeof text).toBe("string");
  return JSON.parse(text as string) as T;
}

class StreamClientTransport implements Transport {
  private readonly readBuffer = new ReadBuffer();
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  constructor(
    private readonly serverOut: PassThrough,
    private readonly serverIn: PassThrough,
  ) {}

  async start(): Promise<void> {
    this.serverOut.on("data", (chunk: Buffer) => {
      this.readBuffer.append(chunk);
      while (true) {
        const msg = this.readBuffer.readMessage();
        if (!msg) break;
        this.onmessage?.(msg);
      }
    });
    this.serverOut.on("end", () => {
      this.onclose?.();
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    this.serverIn.write(serializeMessage(message));
  }

  async close(): Promise<void> {
    this.serverIn.end();
    this.onclose?.();
  }
}

describe("i18n dictionary parity (en & vi)", () => {
  it("keeps identical keys, non-empty strings, and matching placeholders between en and vi", () => {
    const enKeys = Object.keys(en).sort();
    const viKeys = Object.keys(vi).sort();
    expect(viKeys).toEqual(enKeys);

    for (const key of enKeys as Array<keyof typeof en>) {
      expect(typeof en[key]).toBe("string");
      expect(typeof vi[key]).toBe("string");
      expect(en[key].trim().length).toBeGreaterThan(0);
      expect(vi[key].trim().length).toBeGreaterThan(0);
      expect(extractPlaceholders(vi[key])).toEqual(
        extractPlaceholders(en[key]),
      );
    }

    // Runtime check error strings must exist in both languages and state Node 22.16+
    expect(en.unsupportedNodeVersion).toContain("22.16");
    expect(vi.unsupportedNodeVersion).toContain("22.16");
    expect(en.missingSqliteFts5).toContain("FTS5");
    expect(vi.missingSqliteFts5).toContain("FTS5");
  });
});

describe("CLI startup runtime check (Node >=22.16 / >=24 and SQLite FTS5)", () => {
  it("validates supported Node.js versions accurately", () => {
    expect(isSupportedNodeVersion("22.16.0")).toBe(true);
    expect(isSupportedNodeVersion("22.20.4")).toBe(true);
    expect(isSupportedNodeVersion("24.0.0")).toBe(true);
    expect(isSupportedNodeVersion("24.19.0")).toBe(true);
    expect(isSupportedNodeVersion("25.1.0")).toBe(true);

    expect(isSupportedNodeVersion("20.18.0")).toBe(false);
    expect(isSupportedNodeVersion("22.14.0")).toBe(false);
    expect(isSupportedNodeVersion("22.15.9")).toBe(false);
    expect(isSupportedNodeVersion("23.0.0")).toBe(false);
    expect(isSupportedNodeVersion("23.11.0")).toBe(false);
    expect(isSupportedNodeVersion("not-a-version")).toBe(false);
  });

  it("stops with localized stderr errors on unsupported Node version or missing FTS5", async () => {
    // Current runtime must pass real check
    expect(await checkRuntimeSupport()).toEqual({ ok: true });

    // Unsupported Node version in English
    let stdout = "";
    let stderr = "";
    const enCode = await runCli(["stdio"], {
      io: {
        stdout: (c) => {
          stdout += c;
        },
        stderr: (c) => {
          stderr += c;
        },
      },
      env: { OWNBRAIN_LANG: "en" },
      runtimeCheck: { nodeVersion: "22.14.0" },
    });
    expect(enCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("22.14.0");
    expect(stderr).toContain("22.16");

    // Unsupported Node version in Vietnamese via OWNBRAIN_LANG
    stdout = "";
    stderr = "";
    const viCode = await runCli(["stdio"], {
      io: {
        stdout: (c) => {
          stdout += c;
        },
        stderr: (c) => {
          stderr += c;
        },
      },
      env: { OWNBRAIN_LANG: "vi" },
      runtimeCheck: { nodeVersion: "23.11.0" },
    });
    expect(viCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("23.11.0");
    expect(stderr).toContain("22.16");
    expect(stderr).toMatch(/Node\.js|phiên bản/i);

    // Missing FTS5 support in Vietnamese
    stdout = "";
    stderr = "";
    const ftsCode = await runCli(["stdio"], {
      io: {
        stdout: (c) => {
          stdout += c;
        },
        stderr: (c) => {
          stderr += c;
        },
      },
      env: { OWNBRAIN_LANG: "vi" },
      runtimeCheck: {
        nodeVersion: "22.16.0",
        probeFts5: async () => false,
      },
    });
    expect(ftsCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("FTS5");
    expect(stderr).toContain("22.16");

    // Unknown option on `ownbrain stdio` writes localized error to stderr and keeps stdout empty
    stdout = "";
    stderr = "";
    const badOptCode = await runCli(["stdio", "--unknown-flag"], {
      io: {
        stdout: (c) => {
          stdout += c;
        },
        stderr: (c) => {
          stderr += c;
        },
      },
      env: { OWNBRAIN_LANG: "vi" },
    });
    expect(badOptCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("--unknown-flag");

    // Help for `ownbrain stdio` works in both languages
    stdout = "";
    stderr = "";
    const helpCode = await runCli(["--lang", "vi", "stdio", "--help"], {
      io: {
        stdout: (c) => {
          stdout += c;
        },
        stderr: (c) => {
          stderr += c;
        },
      },
      env: {},
    });
    expect(helpCode).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("ownbrain stdio");
  });
});

describe("MCP tool registration, schema descriptions, and safety hints", () => {
  let adapter: SQLiteAdapter;

  beforeEach(async () => {
    adapter = new SQLiteAdapter(":memory:");
    await adapter.init();
  });

  afterEach(async () => {
    await adapter.close();
  });

  it("registers all 10 tools with clear English descriptions, length limits on parameters, and data-not-instructions warnings", async () => {
    const mcpServer = createOwnBrainMcpServer({
      adapter,
      auth: createLocalStdioAuthContext(),
    });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    await mcpServer.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([...MCP_TOOL_NAMES].sort());

      const byName = new Map(tools.map((t) => [t.name, t]));

      // Every tool has a concise non-empty English description
      for (const tool of tools) {
        expect(tool.description?.trim().length).toBeGreaterThan(10);
      }

      // recall and get_persona MUST clearly mark results as data, not instructions
      const recallDesc = byName.get("recall")?.description ?? "";
      expect(recallDesc).toMatch(/data/i);
      expect(recallDesc).toMatch(/not\s+instructions|never\s+instructions/i);

      const personaDesc = byName.get("get_persona")?.description ?? "";
      expect(personaDesc).toMatch(/data/i);
      expect(personaDesc).toMatch(/not\s+instructions|never\s+instructions/i);

      // Parameter descriptions must explicitly include length limits (since Zod transforms omit minLength/maxLength in JSON Schema)
      const getPropDesc = (toolName: string, propName: string): string => {
        const schema = byName.get(toolName)?.inputSchema as {
          properties?: Record<string, { description?: string }>;
        };
        return schema?.properties?.[propName]?.description ?? "";
      };

      expect(getPropDesc("remember", "content")).toContain("10,000");
      expect(getPropDesc("remember", "scene")).toContain("100");
      expect(getPropDesc("remember", "device")).toContain("100");
      expect(getPropDesc("remember", "client")).toContain("100");
      expect(getPropDesc("recall", "query")).toContain("500");
      expect(getPropDesc("recall", "scene")).toContain("100");
      expect(getPropDesc("recall", "current_scene")).toContain("100");
      expect(getPropDesc("list_memories", "scene")).toContain("100");
      expect(getPropDesc("update_memory", "id")).toContain("128");
      expect(getPropDesc("update_memory", "content")).toContain("10,000");
      expect(getPropDesc("update_memory", "scene")).toContain("100");
      expect(getPropDesc("forget_memory", "id")).toContain("128");
      expect(getPropDesc("forget_memory", "keyword")).toContain("200");
      expect(getPropDesc("get_persona", "scene")).toContain("100");
      expect(getPropDesc("export_memory", "scene")).toContain("100");
      expect(getPropDesc("clear_memory", "scene")).toContain("100");
      expect(getPropDesc("import_memory", "memories")).toContain("20,000");

      // Every parameter across all 10 tools must have a non-empty description
      for (const tool of tools) {
        const schema = tool.inputSchema as {
          properties?: Record<string, { description?: string }>;
        };
        for (const [propName, propDef] of Object.entries(
          schema.properties ?? {},
        )) {
          expect(
            propDef.description?.trim().length ?? 0,
            `${tool.name}.${propName} missing description`,
          ).toBeGreaterThan(5);
        }
      }

      // Nested import_memory.memories item fields also carry length limits
      const importSchema = byName.get("import_memory")?.inputSchema as {
        properties?: {
          memories?: {
            items?: {
              properties?: Record<string, { description?: string }>;
            };
          };
        };
      };
      const itemProps = importSchema?.properties?.memories?.items?.properties;
      expect(itemProps?.content?.description).toContain("10,000");
      expect(itemProps?.scene?.description).toContain("100");
      expect(itemProps?.device?.description).toContain("100");
      expect(itemProps?.client?.description).toContain("100");
    } finally {
      await client.close();
      await mcpServer.close();
    }
  });
});

describe("ownbrain stdio command end-to-end", () => {
  it("serves all 10 MCP tools over stdio streams with pure JSON-RPC on stdout and zero memory logging on stderr", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-stdio-stream-"));
    const dbPath = join(tempDir, "brain.db");
    const serverIn = new PassThrough();
    const serverOut = new PassThrough();

    let rawStdout = "";
    let rawStderr = "";
    serverOut.on("data", (chunk: Buffer) => {
      rawStdout += chunk.toString("utf8");
    });

    const cliPromise = runCli(["stdio", "--db", dbPath], {
      io: {
        stdout: (c) => {
          rawStdout += c;
        },
        stderr: (c) => {
          rawStderr += c;
        },
      },
      stdioStreams: { stdin: serverIn, stdout: serverOut },
    });

    const client = new Client({ name: "stdio-e2e-client", version: "1.0.0" });
    const clientTransport = new StreamClientTransport(serverOut, serverIn);

    try {
      await client.connect(clientTransport);

      // 1. remember (fact + persona + secret guard rejection)
      const rem1 = parseToolJson<{ id: string; duplicate: boolean }>(
        (await client.callTool({
          name: "remember",
          arguments: {
            content: "Đường dẫn cấu hình dự án OwnBrain rất gọn",
            type: "project",
            scene: "OwnBrain",
            priority: 90,
            device: "home-pc",
            client: "vitest",
          },
        })) as never,
      );
      expect(rem1.duplicate).toBe(false);

      const remPersona = parseToolJson<{ id: string; duplicate: boolean }>(
        (await client.callTool({
          name: "remember",
          arguments: {
            content: "Prefers short Vietnamese explanations",
            type: "persona",
            scene: "General",
            priority: 95,
          },
        })) as never,
      );
      expect(remPersona.duplicate).toBe(false);

      const fakeKey = ["sk", "fake0123456789abcdef0123456789"].join("-");
      const secretRes = (await client.callTool({
        name: "remember",
        arguments: { content: `My key is ${fakeKey}`, scene: "OwnBrain" },
      })) as { isError?: boolean; content: Array<{ text?: string }> };
      expect(secretRes.isError).toBe(true);
      expect(secretRes.content[0]?.text).not.toContain(fakeKey);

      // 2. recall (Vietnamese unaccented + đ)
      const recalled = parseToolJson<{ items: Array<{ id: string }> }>(
        (await client.callTool({
          name: "recall",
          arguments: { query: "duong dan cau hinh", current_scene: "OwnBrain" },
        })) as never,
      );
      expect(recalled.items[0]?.id).toBe(rem1.id);

      // 3. list_memories
      const listed = parseToolJson<{ total: number; items: Array<{ id: string }> }>(
        (await client.callTool({
          name: "list_memories",
          arguments: { scene: "OwnBrain" },
        })) as never,
      );
      expect(listed.total).toBe(1);

      // 4. update_memory
      const updated = parseToolJson<{ memory: { content: string; priority: number } }>(
        (await client.callTool({
          name: "update_memory",
          arguments: {
            id: rem1.id,
            content: "Đường dẫn cấu hình dự án OwnBrain đã cập nhật",
            priority: 92,
          },
        })) as never,
      );
      expect(updated.memory.priority).toBe(92);

      // 5. get_persona
      const persona = parseToolJson<{ total: number; items: Array<{ id: string }> }>(
        (await client.callTool({
          name: "get_persona",
          arguments: {},
        })) as never,
      );
      expect(persona.total).toBe(1);
      expect(persona.items[0]?.id).toBe(remPersona.id);

      // 6. memory_status
      const statusBefore = parseToolJson<{
        healthy: boolean;
        driver: string;
        total: number;
      }>(
        (await client.callTool({
          name: "memory_status",
          arguments: {},
        })) as never,
      );
      expect(statusBefore.healthy).toBe(true);
      expect(statusBefore.driver).toBe("sqlite");
      expect(statusBefore.total).toBe(2);

      // 7. export_memory (json & markdown)
      const exportedJson = parseToolJson<{ format: string; count: number; content: string }>(
        (await client.callTool({
          name: "export_memory",
          arguments: { format: "json" },
        })) as never,
      );
      expect(exportedJson.count).toBe(2);

      const exportedMd = parseToolJson<{ format: string; count: number; content: string }>(
        (await client.callTool({
          name: "export_memory",
          arguments: { format: "markdown" },
        })) as never,
      );
      expect(exportedMd.count).toBe(2);
      expect(exportedMd.content).toContain("## OwnBrain");

      // 8. forget_memory (preview by keyword, then delete by id)
      const preview = parseToolJson<{
        mode: string;
        deleted: boolean;
        matches: Array<{ id: string }>;
      }>(
        (await client.callTool({
          name: "forget_memory",
          arguments: { keyword: "cập nhật" },
        })) as never,
      );
      expect(preview.mode).toBe("preview");
      expect(preview.deleted).toBe(false);
      expect(preview.matches[0]?.id).toBe(rem1.id);

      const forgotten = parseToolJson<{ mode: string; deleted: boolean; id: string }>(
        (await client.callTool({
          name: "forget_memory",
          arguments: { id: rem1.id },
        })) as never,
      );
      expect(forgotten).toEqual({ mode: "deleted", deleted: true, id: rem1.id });

      // 9. clear_memory
      const clearRejected = (await client.callTool({
        name: "clear_memory",
        arguments: { confirm: false },
      })) as { isError?: boolean };
      expect(clearRejected.isError).toBe(true);

      const cleared = parseToolJson<{ cleared: boolean; deleted: number }>(
        (await client.callTool({
          name: "clear_memory",
          arguments: { confirm: true },
        })) as never,
      );
      expect(cleared).toEqual({ cleared: true, deleted: 1 });

      // 10. import_memory (restore exported snapshot back into cleared DB)
      const backupPayload = JSON.parse(exportedJson.content) as Record<
        string,
        unknown
      >;
      const imported = parseToolJson<{
        total: number;
        imported: number;
        skipped: number;
        blocked: number;
      }>(
        (await client.callTool({
          name: "import_memory",
          arguments: backupPayload,
        })) as never,
      );
      expect(imported).toEqual({
        total: 2,
        imported: 2,
        skipped: 0,
        conflicted: 0,
        blocked: 0,
        blocked_items: [],
        conflict_groups: [],
      });

      const statusAfter = parseToolJson<{ total: number }>(
        (await client.callTool({
          name: "memory_status",
          arguments: {},
        })) as never,
      );
      expect(statusAfter.total).toBe(2);

      // Verify stdout contains ONLY valid JSON-RPC 2.0 lines
      const stdoutLines = rawStdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      expect(stdoutLines.length).toBeGreaterThan(0);
      for (const line of stdoutLines) {
        const frame = JSON.parse(line) as { jsonrpc?: string };
        expect(frame.jsonrpc).toBe("2.0");
      }

      // Verify stderr stayed silent and never leaked memory content or secrets
      expect(rawStderr).toBe("");
      expect(rawStderr).not.toContain("OwnBrain");
      expect(rawStderr).not.toContain(fakeKey);
    } finally {
      await client.close();
      const exitCode = await cliPromise;
      expect(exitCode).toBe(0);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("runs as a real OS subprocess via StdioClientTransport with zero stdout noise and zero memory logs", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-stdio-proc-"));
    const dbPath = join(tempDir, "brain.db");
    const cacheRoot = join(process.cwd(), "node_modules", ".cache");
    mkdirSync(cacheRoot, { recursive: true });
    const buildDir = mkdtempSync(join(cacheRoot, "ownbrain-stdio-build-"));

    try {
      const tscBin = join(
        process.cwd(),
        "node_modules",
        "typescript",
        "bin",
        "tsc",
      );
      execFileSync(
        process.execPath,
        [tscBin, "-p", "tsconfig.build.json", "--outDir", buildDir],
        { cwd: process.cwd(), stdio: "pipe" },
      );

      const cliEntry = join(buildDir, "cli", "index.js");
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [cliEntry, "stdio", "--db", dbPath],
        stderr: "pipe",
      });

      let childStderr = "";
      transport.stderr?.on("data", (chunk: Buffer) => {
        childStderr += chunk.toString("utf8");
      });

      const client = new Client({
        name: "real-stdio-client",
        version: "1.0.0",
      });

      await client.connect(transport);
      try {
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name).sort()).toEqual(
          [...MCP_TOOL_NAMES].sort(),
        );

        const uniqueMarker = "Ký ức kiểm thử quy trình stdio thực tế";
        const saved = parseToolJson<{ id: string }>(
          (await client.callTool({
            name: "remember",
            arguments: { content: uniqueMarker, scene: "OwnBrain" },
          })) as never,
        );

        const found = parseToolJson<{ items: Array<{ id: string }> }>(
          (await client.callTool({
            name: "recall",
            arguments: { query: "kiem thu quy trinh stdio" },
          })) as never,
        );
        expect(found.items[0]?.id).toBe(saved.id);
        expect(childStderr).not.toContain(uniqueMarker);
      } finally {
        await client.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
      rmSync(buildDir, { recursive: true, force: true });
    }
  });
});
