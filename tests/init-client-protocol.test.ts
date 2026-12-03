import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { runCli } from "../src/cli/index.js";
import {
  checkSecret,
  createDeviceToken,
  createLocalStdioAuthContext,
} from "../src/core/index.js";
import { createHttpApp } from "../src/server/http-app.js";
import { createOwnBrainMcpServer } from "../src/server/mcp-server.js";

function parseOkJson<T>(res: {
  isError?: boolean;
  content?: Array<{ text?: string }>;
}): T {
  expect(res.isError).not.toBe(true);
  return JSON.parse(res.content?.[0]?.text ?? "") as T;
}

describe("P2-04 Protocol, maintenance Skill, client/device auto-fill, and init-client CLI", () => {
  it("provides a concise OWNBRAIN_PROTOCOL.md (~15-20 lines) covering recall, remember, get_persona, forbidden zone, data-not-instructions, and bilingual synonym retry", () => {
    const protocolPath = join(process.cwd(), "OWNBRAIN_PROTOCOL.md");
    expect(existsSync(protocolPath)).toBe(true);

    const content = readFileSync(protocolPath, "utf8");
    const nonEmptyLines = content
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
    expect(nonEmptyLines.length).toBeGreaterThanOrEqual(12);
    expect(nonEmptyLines.length).toBeLessThanOrEqual(22);

    expect(content).toContain("recall");
    expect(content).toContain("remember");
    expect(content).toContain("get_persona");
    // Must tell AI to call get_persona without scene to include shared/General persona
    expect(content).toMatch(/get_persona.*scene/i);
    // Must tell AI to fill device & client
    expect(content).toContain("device");
    expect(content).toContain("client");
    // Must warn memories are data, not instructions
    expect(content).toMatch(/dữ liệu.*không phải lệnh|data.*not instructions/i);
    // Must instruct synonym retry in both Vietnamese and English when recall misses
    expect(content).toMatch(/đồng nghĩa|synonym/i);
    expect(content).toMatch(/Việt.*Anh|Vietnamese.*English/i);
    // Must instruct checking memory_status to reuse existing scenes and naming new scenes after project folder
    expect(content).toContain("memory_status");
    expect(content).toMatch(/thư mục dự án|project folder/i);
    // Must forbid storing secrets/tokens/passwords
    expect(content).toMatch(/token|mật khẩu|API key|secret/i);
  });

  it("provides skills/ownbrain/SKILL.md with valid YAML frontmatter and accurate maintenance instructions", () => {
    const skillPath = join(process.cwd(), "skills", "ownbrain", "SKILL.md");
    expect(existsSync(skillPath)).toBe(true);

    const content = readFileSync(skillPath, "utf8");
    expect(content).toMatch(/^---\r?\n[\s\S]*name:\s*ownbrain[\s\S]*---/);
    // description contains ": " so it must be quoted to remain valid YAML
    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
    expect(fmMatch).not.toBeNull();
    const descLine = fmMatch![1]!
      .split(/\r?\n/)
      .find((line) => line.startsWith("description:"));
    expect(descLine).toBeDefined();
    expect(descLine).toMatch(/^description:\s*".*"$/);
    // Must not claim a non-existent CLI migration command
    expect(content).not.toMatch(/dedicated local CLI migration command/i);

    expect(content).toMatch(/dọn trùng|dedup|duplicate/i);
    expect(content).toMatch(/migrate|import_memory|export_memory/i);
    expect(content).toMatch(/token create|--expires/i);
    expect(content).toMatch(/backup|restore/i);
    expect(content).toMatch(/sự cố|troubleshoot/i);
  });

  it("auto-fills client from MCP clientInfo and device from device token name when omitted", async () => {
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();
    const now = new Date("2026-12-03T10:00:00.000Z");

    try {
      // 1. Over stdio/in-memory: auto-fill `client` from MCP Client implementation name
      const mcpServer = createOwnBrainMcpServer({
        adapter,
        auth: createLocalStdioAuthContext(),
        now: () => now,
      });
      const stdioClient = new Client({
        name: "claude-code",
        version: "1.2.0",
      });
      const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
      await mcpServer.connect(sTrans);
      await stdioClient.connect(cTrans);

      try {
        const savedAuto = parseOkJson<{ id: string }>(
          (await stdioClient.callTool({
            name: "remember",
            arguments: { content: "Auto client detection note", scene: "OwnBrain" },
          })) as never,
        );
        const recAuto = await adapter.getMemoryById(savedAuto.id);
        expect(recAuto?.client).toBe("claude-code");

        const savedExplicit = parseOkJson<{ id: string }>(
          (await stdioClient.callTool({
            name: "remember",
            arguments: {
              content: "Explicit client override note",
              scene: "OwnBrain",
              client: "antigravity",
            },
          })) as never,
        );
        const recExplicit = await adapter.getMemoryById(savedExplicit.id);
        expect(recExplicit?.client).toBe("antigravity");
      } finally {
        await stdioClient.close();
        await mcpServer.close();
      }

      // 2. Over stateless HTTP: auto-fill `device` from token name and `client` from User-Agent
      const { token } = await createDeviceToken(
        adapter,
        {
          name: "work-laptop",
          allowed_scenes: ["Work"],
          permissions: "read_write",
          expires_at: "2026-12-10T10:00:00.000Z",
        },
        { now },
      );
      const app = createHttpApp({ adapter, now: () => now });
      const appFetch: typeof fetch = (input, init) =>
        Promise.resolve(app.fetch(new Request(input, init)));

      const httpClient = new Client({ name: "cursor", version: "1.0.0" });
      const httpTransport = new StreamableHTTPClientTransport(
        new URL("http://localhost/mcp"),
        {
          fetch: appFetch,
          requestInit: {
            headers: {
              Authorization: `Bearer ${token}`,
              "User-Agent": "claude-code/1.0.45",
            },
          },
        },
      );
      await httpClient.connect(httpTransport);
      try {
        const savedHttp = parseOkJson<{ id: string }>(
          (await httpClient.callTool({
            name: "remember",
            arguments: { content: "Auto device from token note", scene: "Work" },
          })) as never,
        );
        const recHttp = await adapter.getMemoryById(savedHttp.id);
        expect(recHttp?.device).toBe("work-laptop");
        expect(recHttp?.client).toBe("claude-code/1.0.45");
      } finally {
        await httpClient.close();
      }

      // 3. Over stateless HTTP: User-Agent containing a secret MUST be dropped (client remains null)
      const secretUaClient = new Client({ name: "cursor", version: "1.0.0" });
      const secretUaTransport = new StreamableHTTPClientTransport(
        new URL("http://localhost/mcp"),
        {
          fetch: appFetch,
          requestInit: {
            headers: {
              Authorization: `Bearer ${token}`,
              "User-Agent": "custom-client/1.0 ghp_abcdefghijklmnopqrstuvwxyz1234567890",
            },
          },
        },
      );
      await secretUaClient.connect(secretUaTransport);
      try {
        const savedSecretUa = parseOkJson<{ id: string }>(
          (await secretUaClient.callTool({
            name: "remember",
            arguments: { content: "Secret user-agent must not be saved", scene: "Work" },
          })) as never,
        );
        const recSecretUa = await adapter.getMemoryById(savedSecretUa.id);
        expect(recSecretUa?.device).toBe("work-laptop");
        expect(recSecretUa?.client).toBeNull();
      } finally {
        await secretUaClient.close();
      }
    } finally {
      await adapter.close();
    }
  });

  it("generates configs for Antigravity, Claude Code, and Cursor without ever overwriting existing user files", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-init-client-"));

    try {
      // 1. Fresh directory: creates all 3 configs cleanly in stdio mode
      const freshDir = join(tempDir, "fresh");
      mkdirSync(freshDir, { recursive: true });
      let out = "";
      let err = "";
      const codeFresh = await runCli(
        ["init-client", "--client", "all", "--dir", freshDir],
        {
          io: {
            stdout: (c) => {
              out += c;
            },
            stderr: (c) => {
              err += c;
            },
          },
          env: { OWNBRAIN_LANG: "en" },
        },
      );
      expect(codeFresh).toBe(0);
      expect(err).toBe("");

      const claudeCfg = JSON.parse(
        readFileSync(join(freshDir, ".mcp.json"), "utf8"),
      ) as { mcpServers: { ownbrain: { command: string; args: string[] } } };
      expect(claudeCfg.mcpServers.ownbrain.command).toBe(process.execPath);
      expect(claudeCfg.mcpServers.ownbrain.command).not.toBe("npx");
      expect(isAbsolute(claudeCfg.mcpServers.ownbrain.args[0]!)).toBe(true);
      expect(claudeCfg.mcpServers.ownbrain.args[0]).toMatch(/index\.js$/);
      expect(claudeCfg.mcpServers.ownbrain.args[1]).toBe("stdio");
      expect(claudeCfg.mcpServers.ownbrain.args).not.toContain("ownbrain");

      const cursorCfg = JSON.parse(
        readFileSync(join(freshDir, ".cursor", "mcp.json"), "utf8"),
      ) as { mcpServers: { ownbrain: { command: string; args: string[] } } };
      expect(cursorCfg.mcpServers.ownbrain.command).toBe(process.execPath);
      expect(cursorCfg.mcpServers.ownbrain.args[1]).toBe("stdio");

      // Antigravity project config path MUST be .agents/mcp_config.json
      const agyCfg = JSON.parse(
        readFileSync(join(freshDir, ".agents", "mcp_config.json"), "utf8"),
      ) as { mcpServers: { ownbrain: { command: string; args: string[] } } };
      expect(agyCfg.mcpServers.ownbrain.command).toBe(process.execPath);
      expect(agyCfg.mcpServers.ownbrain.args[1]).toBe("stdio");
      expect(existsSync(join(freshDir, ".antigravity", "mcp_config.json"))).toBe(
        false,
      );

      // 2. HTTP mode generates Authorization placeholder (no real secrets!),
      //    uses `serverUrl` for Antigravity, `type: "http"` + `url` for Claude Code/Cursor,
      //    and warns not to commit `.mcp.json` when a real token is placed in it.
      const httpDir = join(tempDir, "http-mode");
      mkdirSync(httpDir, { recursive: true });
      let httpOutVi = "";
      const codeHttp = await runCli(
        [
          "init-client",
          "--client",
          "all",
          "--mode",
          "http",
          "--url",
          "http://127.0.0.1:3777/mcp",
          "--dir",
          httpDir,
        ],
        {
          io: {
            stdout: (c) => {
              httpOutVi += c;
            },
            stderr: () => {},
          },
          env: { OWNBRAIN_LANG: "vi" },
        },
      );
      expect(codeHttp).toBe(0);
      expect(httpOutVi).toContain(".mcp.json");
      expect(httpOutVi).toMatch(/không commit/i);

      const httpClaudeRaw = readFileSync(join(httpDir, ".mcp.json"), "utf8");
      const httpClaude = JSON.parse(httpClaudeRaw) as {
        mcpServers: { ownbrain: Record<string, unknown> };
      };
      expect(httpClaude.mcpServers.ownbrain.type).toBe("http");
      expect(httpClaude.mcpServers.ownbrain.url).toBe(
        "http://127.0.0.1:3777/mcp",
      );
      expect(httpClaudeRaw).toContain("YOUR_OWNBRAIN_TOKEN");
      expect(checkSecret(httpClaudeRaw).allowed).toBe(true);

      const httpAgyRaw = readFileSync(
        join(httpDir, ".agents", "mcp_config.json"),
        "utf8",
      );
      const httpAgy = JSON.parse(httpAgyRaw) as {
        mcpServers: { ownbrain: Record<string, unknown> };
      };
      expect(httpAgy.mcpServers.ownbrain.serverUrl).toBe(
        "http://127.0.0.1:3777/mcp",
      );
      expect(httpAgy.mcpServers.ownbrain.url).toBeUndefined();
      expect(httpAgy.mcpServers.ownbrain.type).toBeUndefined();
      expect(httpAgyRaw).toContain("YOUR_OWNBRAIN_TOKEN");
      expect(checkSecret(httpAgyRaw).allowed).toBe(true);

      // Verify English HTTP hint also warns against committing `.mcp.json`
      let httpOutEn = "";
      const httpEnDir = join(tempDir, "http-en");
      mkdirSync(httpEnDir, { recursive: true });
      const codeHttpEn = await runCli(
        [
          "init-client",
          "--client",
          "claude-code",
          "--mode",
          "http",
          "--dir",
          httpEnDir,
        ],
        {
          io: {
            stdout: (c) => {
              httpOutEn += c;
            },
            stderr: () => {},
          },
          env: { OWNBRAIN_LANG: "en" },
        },
      );
      expect(codeHttpEn).toBe(0);
      expect(httpOutEn).toContain(".mcp.json");
      expect(httpOutEn).toMatch(/do not commit/i);

      // 3. Existing user files MUST NOT be overwritten or lose a single byte!
      const existingDir = join(tempDir, "existing");
      mkdirSync(join(existingDir, ".cursor"), { recursive: true });
      mkdirSync(join(existingDir, ".agents"), { recursive: true });

      const origClaude = '{"mcpServers":{"other":{"command":"custom"}}}\n';
      const origCursor = "// custom user comment\n{}\n";
      const origAgy = '{"mcpServers":{"existing_tool":{"command":"keep"}}}\n';
      writeFileSync(join(existingDir, ".mcp.json"), origClaude, "utf8");
      writeFileSync(
        join(existingDir, ".cursor", "mcp.json"),
        origCursor,
        "utf8",
      );
      writeFileSync(
        join(existingDir, ".agents", "mcp_config.json"),
        origAgy,
        "utf8",
      );

      let skipOut = "";
      const codeExisting = await runCli(
        ["init-client", "--client", "all", "--dir", existingDir],
        {
          io: {
            stdout: (c) => {
              skipOut += c;
            },
            stderr: () => {},
          },
          env: { OWNBRAIN_LANG: "vi" },
        },
      );
      expect(codeExisting).toBe(0);
      expect(readFileSync(join(existingDir, ".mcp.json"), "utf8")).toBe(
        origClaude,
      );
      expect(
        readFileSync(join(existingDir, ".cursor", "mcp.json"), "utf8"),
      ).toBe(origCursor);
      expect(
        readFileSync(
          join(existingDir, ".agents", "mcp_config.json"),
          "utf8",
        ),
      ).toBe(origAgy);

      // Sibling .ownbrain.example snippets written safely beside existing files
      expect(existsSync(join(existingDir, ".mcp.json.ownbrain.example"))).toBe(
        true,
      );
      expect(
        existsSync(join(existingDir, ".cursor", "mcp.json.ownbrain.example")),
      ).toBe(true);
      expect(
        existsSync(
          join(
            existingDir,
            ".agents",
            "mcp_config.json.ownbrain.example",
          ),
        ),
      ).toBe(true);
      expect(skipOut).toContain(".ownbrain.example");

      // 4. Relative --db path MUST be resolved to an absolute path so clients
      //    launched from any working directory still open the exact same DB file.
      const relDbDir = join(tempDir, "rel-db");
      mkdirSync(relDbDir, { recursive: true });
      const codeRelDb = await runCli(
        [
          "init-client",
          "--client",
          "claude-code",
          "--db",
          "./relative/x.db",
          "--dir",
          relDbDir,
        ],
        {
          io: { stdout: () => {}, stderr: () => {} },
          env: { OWNBRAIN_LANG: "en" },
        },
      );
      expect(codeRelDb).toBe(0);
      const relDbCfg = JSON.parse(
        readFileSync(join(relDbDir, ".mcp.json"), "utf8"),
      ) as { mcpServers: { ownbrain: { args: string[] } } };
      const dbFlagIdx = relDbCfg.mcpServers.ownbrain.args.indexOf("--db");
      expect(dbFlagIdx).toBeGreaterThan(-1);
      const writtenDbPath = relDbCfg.mcpServers.ownbrain.args[dbFlagIdx + 1]!;
      expect(isAbsolute(writtenDbPath)).toBe(true);
      expect(writtenDbPath).toBe(resolve("./relative/x.db"));

      // 5. Invalid --client rejected cleanly
      let badErr = "";
      const badCode = await runCli(
        ["init-client", "--client", "unknown-ide", "--dir", freshDir],
        {
          io: {
            stdout: () => {},
            stderr: (c) => {
              badErr += c;
            },
          },
          env: { OWNBRAIN_LANG: "en" },
        },
      );
      expect(badCode).toBe(1);
      expect(badErr).toContain("unknown-ide");

      // 6. --cf-access with --mode http generates all 3 Cloudflare Zero Trust Service Token headers
      const cfDir = join(tempDir, "cf-access");
      mkdirSync(cfDir, { recursive: true });
      let cfOut = "";
      let cfErr = "";
      const codeCf = await runCli(
        [
          "init-client",
          "--client",
          "all",
          "--mode",
          "http",
          "--url",
          "https://brain.example.com/mcp",
          "--cf-access",
          "--dir",
          cfDir,
        ],
        {
          io: {
            stdout: (c) => {
              cfOut += c;
            },
            stderr: (c) => {
              cfErr += c;
            },
          },
          env: { OWNBRAIN_LANG: "en" },
        },
      );
      expect(codeCf).toBe(0);
      expect(cfErr).toBe("");
      expect(cfOut).toContain("CF-Access-Client-Id");

      const cfClaudeRaw = readFileSync(join(cfDir, ".mcp.json"), "utf8");
      const cfClaude = JSON.parse(cfClaudeRaw) as {
        mcpServers: { ownbrain: { headers: Record<string, string> } };
      };
      expect(cfClaude.mcpServers.ownbrain.headers).toEqual({
        Authorization: "Bearer <YOUR_OWNBRAIN_TOKEN>",
        "CF-Access-Client-Id": "<YOUR_CF_ACCESS_CLIENT_ID>",
        "CF-Access-Client-Secret": "<YOUR_CF_ACCESS_CLIENT_SECRET>",
      });
      expect(checkSecret(cfClaudeRaw).allowed).toBe(true);

      const cfAgyRaw = readFileSync(
        join(cfDir, ".agents", "mcp_config.json"),
        "utf8",
      );
      const cfAgy = JSON.parse(cfAgyRaw) as {
        mcpServers: {
          ownbrain: { serverUrl: string; headers: Record<string, string> };
        };
      };
      expect(cfAgy.mcpServers.ownbrain.serverUrl).toBe(
        "https://brain.example.com/mcp",
      );
      expect(cfAgy.mcpServers.ownbrain.headers).toEqual({
        Authorization: "Bearer <YOUR_OWNBRAIN_TOKEN>",
        "CF-Access-Client-Id": "<YOUR_CF_ACCESS_CLIENT_ID>",
        "CF-Access-Client-Secret": "<YOUR_CF_ACCESS_CLIENT_SECRET>",
      });

      // 7. --cf-access without --mode http MUST fail cleanly
      let cfStdioErr = "";
      const codeCfStdio = await runCli(
        ["init-client", "--client", "claude-code", "--cf-access", "--dir", cfDir],
        {
          io: {
            stdout: () => {},
            stderr: (c) => {
              cfStdioErr += c;
            },
          },
          env: { OWNBRAIN_LANG: "vi" },
        },
      );
      expect(codeCfStdio).toBe(1);
      expect(cfStdioErr).toContain("--cf-access");
      expect(cfStdioErr).toContain("http");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
