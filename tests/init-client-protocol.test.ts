import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    // Must forbid storing secrets/tokens/passwords
    expect(content).toMatch(/token|mật khẩu|API key|secret/i);
  });

  it("provides skills/ownbrain/SKILL.md for infrequent maintenance operations", () => {
    const skillPath = join(process.cwd(), "skills", "ownbrain", "SKILL.md");
    expect(existsSync(skillPath)).toBe(true);

    const content = readFileSync(skillPath, "utf8");
    expect(content).toMatch(/^---\r?\n[\s\S]*name:\s*ownbrain[\s\S]*---/);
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

      // 2. Over HTTP with a named device token: auto-fill `device` from token name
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
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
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
      } finally {
        await httpClient.close();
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
      expect(claudeCfg.mcpServers.ownbrain.args).toContain("stdio");

      const cursorCfg = JSON.parse(
        readFileSync(join(freshDir, ".cursor", "mcp.json"), "utf8"),
      ) as { mcpServers: { ownbrain: { command: string; args: string[] } } };
      expect(cursorCfg.mcpServers.ownbrain.args).toContain("stdio");

      const agyCfg = JSON.parse(
        readFileSync(join(freshDir, ".antigravity", "mcp_config.json"), "utf8"),
      ) as { mcpServers: { ownbrain: { command: string; args: string[] } } };
      expect(agyCfg.mcpServers.ownbrain.args).toContain("stdio");

      // 2. HTTP mode generates Authorization placeholder (no real secrets!)
      const httpDir = join(tempDir, "http-mode");
      mkdirSync(httpDir, { recursive: true });
      const codeHttp = await runCli(
        [
          "init-client",
          "--client",
          "claude-code",
          "--mode",
          "http",
          "--url",
          "http://127.0.0.1:3777/mcp",
          "--dir",
          httpDir,
        ],
        {
          io: { stdout: () => {}, stderr: () => {} },
          env: { OWNBRAIN_LANG: "vi" },
        },
      );
      expect(codeHttp).toBe(0);
      const httpRaw = readFileSync(join(httpDir, ".mcp.json"), "utf8");
      expect(httpRaw).toContain("http://127.0.0.1:3777/mcp");
      expect(httpRaw).toContain("YOUR_OWNBRAIN_TOKEN");
      expect(checkSecret(httpRaw).allowed).toBe(true);

      // 3. Existing user files MUST NOT be overwritten or lose a single byte!
      const existingDir = join(tempDir, "existing");
      mkdirSync(join(existingDir, ".cursor"), { recursive: true });
      mkdirSync(join(existingDir, ".antigravity"), { recursive: true });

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
        join(existingDir, ".antigravity", "mcp_config.json"),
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
          join(existingDir, ".antigravity", "mcp_config.json"),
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
            ".antigravity",
            "mcp_config.json.ownbrain.example",
          ),
        ),
      ).toBe(true);
      expect(skipOut).toContain(".ownbrain.example");

      // 4. Invalid --client rejected cleanly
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
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
