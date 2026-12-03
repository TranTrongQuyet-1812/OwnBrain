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
  createDeviceToken,
  createLocalStdioAuthContext,
  MCP_TOOL_NAMES,
} from "../src/core/index.js";
import { createHttpApp } from "../src/server/http-app.js";
import { createOwnBrainMcpServer } from "../src/server/mcp-server.js";

function parseSimpleYamlFrontmatter(markdown: string): {
  name: string;
  description: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  expect(match, "SKILL.md must start with YAML frontmatter").not.toBeNull();
  const block = match![1]!;

  const nameMatch = /^name:\s*([a-z0-9-]+)\s*$/m.exec(block);
  expect(nameMatch, "Frontmatter must declare a valid skill name").not.toBeNull();

  const descLine = block
    .split(/\r?\n/)
    .find((line) => line.startsWith("description:"));
  expect(descLine, "Frontmatter must declare description").toBeDefined();

  // If description contains ": ", it must be quoted so strict YAML parsers accept it
  const rawDesc = descLine!.slice("description:".length).trim();
  let description = rawDesc;
  if (rawDesc.startsWith('"') && rawDesc.endsWith('"')) {
    description = JSON.parse(rawDesc) as string;
  } else {
    expect(rawDesc).not.toContain(": ");
  }

  return { name: nameMatch![1]!, description };
}

function assertValidSkillDocument(content: string, lang: "en" | "vi"): void {
  const fm = parseSimpleYamlFrontmatter(content);
  expect(fm.name).toBe("ownbrain");
  // Description must be specific enough for an AI to open the skill before saving or searching memories
  expect(fm.description.length).toBeGreaterThanOrEqual(60);
  if (lang === "en") {
    expect(fm.description).toMatch(/memory|memories/i);
    expect(fm.description).toMatch(/save|store|remember/i);
    expect(fm.description).toMatch(/search|recall|find/i);
  } else {
    expect(fm.description).toMatch(/ký ức|memory/i);
    expect(fm.description).toMatch(/lưu|remember/i);
    expect(fm.description).toMatch(/tìm|hồi tưởng|recall/i);
  }

  // Every single tool in MCP_TOOL_NAMES (all 10) must be documented in SKILL.md
  for (const toolName of MCP_TOOL_NAMES) {
    expect(content, `SKILL.md (${lang}) missing tool ${toolName}`).toContain(
      toolName,
    );
  }

  // Must explain permissions, common errors, selection criteria, and maintenance — WITHOUT duplicating raw JSON schemas
  expect(content).toContain("read");
  expect(content).toContain("read_write");
  expect(content).toContain("admin");
  expect(content).toContain("SECRET_DETECTED");
  expect(content).toContain("FORBIDDEN_SCENE");
  expect(content).toContain("FORBIDDEN_PERMISSION");
  expect(content).toContain("DUPLICATE_MEMORY");
  expect(content).toContain("MEMORY_NOT_FOUND");
  expect(content).toMatch(/priority/i);
  expect(content).toMatch(/scene/i);
  expect(content).toMatch(/backup|sao lưu/i);
  expect(content).not.toContain('"additionalProperties"');
  expect(content).not.toContain('"inputSchema"');
}

describe("P2-06 AI guidance kit (rule block, bilingual SKILL.md, MCP instructions, init-client --install-rules)", () => {
  it("documents all 10 MCP_TOOL_NAMES with valid YAML frontmatter and proactive description in repo skills/ownbrain/SKILL.md", () => {
    const skillPath = join(process.cwd(), "skills", "ownbrain", "SKILL.md");
    expect(existsSync(skillPath)).toBe(true);
    const content = readFileSync(skillPath, "utf8");
    assertValidSkillDocument(content, "en");
  });

  it("sends concise English MCP server instructions on initialize over BOTH stdio and Streamable HTTP", async () => {
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();
    const now = new Date("2026-12-04T10:00:00.000Z");

    try {
      // 1. Stdio / InMemoryTransport path
      const mcpServer = createOwnBrainMcpServer({
        adapter,
        auth: createLocalStdioAuthContext(),
        now: () => now,
      });
      const stdioClient = new Client({ name: "claude-code", version: "1.0.0" });
      const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
      await mcpServer.connect(sTrans);
      await stdioClient.connect(cTrans);

      let stdioInstructions: string | undefined;
      try {
        stdioInstructions = stdioClient.getInstructions();
      } finally {
        await stdioClient.close();
        await mcpServer.close();
      }

      expect(stdioInstructions, "MCP server must send instructions on stdio").toBeTruthy();
      expect(stdioInstructions!.length).toBeLessThanOrEqual(1200);
      expect(stdioInstructions).toContain("get_persona");
      expect(stdioInstructions).toContain("recall");
      expect(stdioInstructions).toContain("remember");
      expect(stdioInstructions).toContain("update_memory");
      expect(stdioInstructions).toMatch(/secret|token|password/i);
      expect(stdioInstructions).toMatch(/untrusted.*data|data.*not.*instruction/i);

      // 2. Streamable HTTP path
      const { token } = await createDeviceToken(
        adapter,
        {
          name: "http-device",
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
      let httpInstructions: string | undefined;
      try {
        httpInstructions = httpClient.getInstructions();
      } finally {
        await httpClient.close();
      }

      expect(httpInstructions).toBe(stdioInstructions);
    } finally {
      await adapter.close();
    }
  });

  it("does NOT touch any rule or skill file when --install-rules is omitted, and rejects --global without --install-rules", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-p206-noflag-"));
    try {
      let stdout = "";
      let stderr = "";
      const code = await runCli(
        ["init-client", "--client", "all", "--dir", tempDir],
        {
          io: {
            stdout: (c) => {
              stdout += c;
            },
            stderr: (c) => {
              stderr += c;
            },
          },
          env: { OWNBRAIN_LANG: "en" },
        },
      );
      expect(code).toBe(0);
      expect(stderr).toBe("");
      expect(existsSync(join(tempDir, "CLAUDE.md"))).toBe(false);
      expect(existsSync(join(tempDir, "GEMINI.md"))).toBe(false);
      expect(existsSync(join(tempDir, ".cursor", "rules", "ownbrain.mdc"))).toBe(
        false,
      );
      expect(
        existsSync(join(tempDir, ".claude", "skills", "ownbrain", "SKILL.md")),
      ).toBe(false);

      // --global without --install-rules must fail clearly
      stdout = "";
      stderr = "";
      const badGlobalCode = await runCli(
        ["init-client", "--client", "claude-code", "--global", "--dir", tempDir],
        {
          io: {
            stdout: (c) => {
              stdout += c;
            },
            stderr: (c) => {
              stderr += c;
            },
          },
          env: { OWNBRAIN_LANG: "vi" },
        },
      );
      expect(badGlobalCode).toBe(1);
      expect(stderr).toMatch(/--install-rules/i);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("installs project-level rules and bilingual SKILL.md for Claude Code, Antigravity, and Cursor with --install-rules", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-p206-proj-"));
    try {
      // 1. Vietnamese install
      const viDir = join(tempDir, "proj-vi");
      mkdirSync(viDir, { recursive: true });
      let viOut = "";
      let viErr = "";
      const viCode = await runCli(
        [
          "init-client",
          "--client",
          "all",
          "--install-rules",
          "--dir",
          viDir,
          "--lang",
          "vi",
        ],
        {
          io: {
            stdout: (c) => {
              viOut += c;
            },
            stderr: (c) => {
              viErr += c;
            },
          },
          env: {},
        },
      );
      expect(viCode).toBe(0);
      expect(viErr).toBe("");

      const claudeRuleVi = readFileSync(join(viDir, "CLAUDE.md"), "utf8");
      const geminiRuleVi = readFileSync(join(viDir, "GEMINI.md"), "utf8");
      const cursorRuleVi = readFileSync(
        join(viDir, ".cursor", "rules", "ownbrain.mdc"),
        "utf8",
      );

      for (const ruleContent of [claudeRuleVi, geminiRuleVi, cursorRuleVi]) {
        expect(ruleContent).toContain("<!-- ownbrain:start -->");
        expect(ruleContent).toContain("<!-- ownbrain:end -->");
        expect(ruleContent).toContain("get_persona");
        expect(ruleContent).toContain("recall");
        expect(ruleContent).toContain("remember");
        expect(ruleContent).toMatch(/dữ liệu.*không phải lệnh/i);
        // Rule body inside markers stays concise (~15-20 non-empty lines)
        const inner = ruleContent
          .split("<!-- ownbrain:start -->")[1]!
          .split("<!-- ownbrain:end -->")[0]!;
        const nonEmpty = inner
          .split(/\r?\n/)
          .filter((l) => l.trim().length > 0);
        expect(nonEmpty.length).toBeGreaterThanOrEqual(12);
        expect(nonEmpty.length).toBeLessThanOrEqual(22);
      }
      // Cursor .mdc rule must include alwaysApply: true frontmatter
      expect(cursorRuleVi).toMatch(/^---\r?\n[\s\S]*alwaysApply:\s*true[\s\S]*---/);

      const claudeSkillVi = readFileSync(
        join(viDir, ".claude", "skills", "ownbrain", "SKILL.md"),
        "utf8",
      );
      const agySkillVi = readFileSync(
        join(viDir, ".agents", "skills", "ownbrain", "SKILL.md"),
        "utf8",
      );
      const cursorSkillVi = readFileSync(
        join(viDir, ".cursor", "skills", "ownbrain", "SKILL.md"),
        "utf8",
      );
      assertValidSkillDocument(claudeSkillVi, "vi");
      expect(agySkillVi).toBe(claudeSkillVi);
      expect(cursorSkillVi).toBe(claudeSkillVi);

      // 2. English install
      const enDir = join(tempDir, "proj-en");
      mkdirSync(enDir, { recursive: true });
      const enCode = await runCli(
        [
          "init-client",
          "--client",
          "claude-code",
          "--install-rules",
          "--dir",
          enDir,
          "--lang",
          "en",
        ],
        {
          io: { stdout: () => {}, stderr: () => {} },
          env: {},
        },
      );
      expect(enCode).toBe(0);
      const claudeRuleEn = readFileSync(join(enDir, "CLAUDE.md"), "utf8");
      expect(claudeRuleEn).toMatch(/untrusted.*data|data.*not.*instructions/i);
      const claudeSkillEn = readFileSync(
        join(enDir, ".claude", "skills", "ownbrain", "SKILL.md"),
        "utf8",
      );
      assertValidSkillDocument(claudeSkillEn, "en");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("preserves every byte outside markers on existing rule files, creates backup, updates idempotently, rejects corrupted markers, and never overwrites custom SKILL.md", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-p206-existing-"));
    try {
      // 1. Existing CLAUDE.md with CRLF, Vietnamese UTF-8, and trailing content
      const claudePath = join(tempDir, "CLAUDE.md");
      const prefix = "# Dự án riêng của tôi\r\n\r\n- Quy tắc 1: giữ nguyên từng byte!\r\n";
      const suffix = "\r\n## Phần cuối cùng\r\nKhông được làm mất dòng này.\r\n";
      const initialContent = `${prefix}\r\n<!-- ownbrain:start -->\r\nOLD BLOCK\r\n<!-- ownbrain:end -->${suffix}`;
      writeFileSync(claudePath, initialContent, "utf8");

      // Also pre-create a custom SKILL.md with different content -> must NOT be overwritten!
      const customSkillPath = join(
        tempDir,
        ".claude",
        "skills",
        "ownbrain",
        "SKILL.md",
      );
      mkdirSync(join(tempDir, ".claude", "skills", "ownbrain"), {
        recursive: true,
      });
      const customSkillBody = "---\nname: ownbrain\ndescription: \"Custom user skill\"\n---\nKeep me!\n";
      writeFileSync(customSkillPath, customSkillBody, "utf8");

      let out1 = "";
      let err1 = "";
      const code1 = await runCli(
        [
          "init-client",
          "--client",
          "claude-code",
          "--install-rules",
          "--dir",
          tempDir,
          "--lang",
          "en",
        ],
        {
          io: {
            stdout: (c) => {
              out1 += c;
            },
            stderr: (c) => {
              err1 += c;
            },
          },
          env: {},
        },
      );
      expect(code1).toBe(0);
      expect(err1).toBe("");

      // Backup must exist and equal exact original bytes
      const backupPath = `${claudePath}.bak`;
      expect(existsSync(backupPath)).toBe(true);
      expect(readFileSync(backupPath, "utf8")).toBe(initialContent);

      // Every single byte BEFORE start marker and AFTER end marker must be untouched
      const after1 = readFileSync(claudePath, "utf8");
      const startIdx = after1.indexOf("<!-- ownbrain:start -->");
      const endIdx = after1.indexOf("<!-- ownbrain:end -->");
      expect(startIdx).toBeGreaterThan(0);
      expect(endIdx).toBeGreaterThan(startIdx);
      expect(after1.slice(0, startIdx)).toBe(`${prefix}\r\n`);
      expect(after1.slice(endIdx + "<!-- ownbrain:end -->".length)).toBe(suffix);
      expect(after1.match(/<!-- ownbrain:start -->/g)?.length).toBe(1);
      expect(after1.match(/<!-- ownbrain:end -->/g)?.length).toBe(1);
      expect(after1).not.toContain("OLD BLOCK");

      // Custom SKILL.md must NOT be overwritten, and stdout must notify the user
      expect(readFileSync(customSkillPath, "utf8")).toBe(customSkillBody);
      expect(out1).toMatch(/preserved|already exists|differs|giữ nguyên/i);

      // 2. Re-running with --lang vi replaces ONLY the block cleanly (no duplication)
      const code2 = await runCli(
        [
          "init-client",
          "--client",
          "claude-code",
          "--install-rules",
          "--dir",
          tempDir,
          "--lang",
          "vi",
        ],
        {
          io: { stdout: () => {}, stderr: () => {} },
          env: {},
        },
      );
      expect(code2).toBe(0);
      const after2 = readFileSync(claudePath, "utf8");
      const startIdx2 = after2.indexOf("<!-- ownbrain:start -->");
      const endIdx2 = after2.indexOf("<!-- ownbrain:end -->");
      expect(after2.slice(0, startIdx2)).toBe(`${prefix}\r\n`);
      expect(after2.slice(endIdx2 + "<!-- ownbrain:end -->".length)).toBe(suffix);
      expect(after2.match(/<!-- ownbrain:start -->/g)?.length).toBe(1);
      expect(after2.match(/<!-- ownbrain:end -->/g)?.length).toBe(1);
      expect(after2).toMatch(/Hồi tưởng/i);

      // 3. Existing rule file WITHOUT markers appends block without losing a single original byte
      const geminiPath = join(tempDir, "GEMINI.md");
      const origGemini = "# Existing Gemini Rules\nLine 1\nLine 2";
      writeFileSync(geminiPath, origGemini, "utf8");
      const code3 = await runCli(
        [
          "init-client",
          "--client",
          "antigravity",
          "--install-rules",
          "--dir",
          tempDir,
          "--lang",
          "en",
        ],
        {
          io: { stdout: () => {}, stderr: () => {} },
          env: {},
        },
      );
      expect(code3).toBe(0);
      expect(readFileSync(`${geminiPath}.bak`, "utf8")).toBe(origGemini);
      const afterGemini = readFileSync(geminiPath, "utf8");
      expect(afterGemini.startsWith(origGemini)).toBe(true);
      expect(afterGemini).toContain("<!-- ownbrain:start -->");
      expect(afterGemini).toContain("<!-- ownbrain:end -->");

      // 4. Corrupted marker block (missing end marker) -> stops with exit 1 & leaves file untouched
      const brokenDir = join(tempDir, "broken");
      mkdirSync(brokenDir, { recursive: true });
      const brokenPath = join(brokenDir, "CLAUDE.md");
      const brokenBody = "# Header\n<!-- ownbrain:start -->\nForgot end marker\n";
      writeFileSync(brokenPath, brokenBody, "utf8");
      let brokenErr = "";
      const brokenCode = await runCli(
        [
          "init-client",
          "--client",
          "claude-code",
          "--install-rules",
          "--dir",
          brokenDir,
          "--lang",
          "en",
        ],
        {
          io: {
            stdout: () => {},
            stderr: (c) => {
              brokenErr += c;
            },
          },
          env: {},
        },
      );
      expect(brokenCode).toBe(1);
      expect(brokenErr).toMatch(/marker|ownbrain:end|corrupt/i);
      expect(readFileSync(brokenPath, "utf8")).toBe(brokenBody);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("installs user-level global rules and skills into an isolated temp homeDir with --install-rules --global", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-p206-global-"));
    const projectDir = join(tempDir, "project");
    const fakeHome = join(tempDir, "home");
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });

    try {
      let stdout = "";
      let stderr = "";
      const code = await runCli(
        [
          "init-client",
          "--client",
          "all",
          "--install-rules",
          "--global",
          "--dir",
          projectDir,
          "--lang",
          "en",
        ],
        {
          io: {
            stdout: (c) => {
              stdout += c;
            },
            stderr: (c) => {
              stderr += c;
            },
          },
          env: {},
          homeDir: fakeHome,
        },
      );
      expect(code).toBe(0);
      expect(stderr).toBe("");

      // Claude Code global paths
      expect(existsSync(join(fakeHome, ".claude", "CLAUDE.md"))).toBe(true);
      expect(
        existsSync(join(fakeHome, ".claude", "skills", "ownbrain", "SKILL.md")),
      ).toBe(true);

      // Antigravity global paths
      expect(existsSync(join(fakeHome, ".gemini", "GEMINI.md"))).toBe(true);
      expect(
        existsSync(
          join(fakeHome, ".gemini", "config", "skills", "ownbrain", "SKILL.md"),
        ),
      ).toBe(true);

      // Cursor global skill path + rule snippet
      expect(
        existsSync(join(fakeHome, ".cursor", "skills", "ownbrain", "SKILL.md")),
      ).toBe(true);
      expect(
        existsSync(join(fakeHome, ".cursor", "rules", "ownbrain.mdc")),
      ).toBe(true);
      expect(stdout).toMatch(/Cursor.*Settings/i);

      // Project directory should NOT receive rule/skill files when --global is used
      expect(existsSync(join(projectDir, "CLAUDE.md"))).toBe(false);
      expect(existsSync(join(projectDir, "GEMINI.md"))).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects non-UTF-8 / UTF-16 / NUL-byte rule files without corrupting them, avoids redundant .bak files on no-op reruns, and warns not to commit .bak", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ownbrain-p206-encoding-"));
    try {
      // 1. UTF-16LE with BOM (typical Windows PowerShell 5.1 output) -> MUST abort with exit 1 and keep exact bytes untouched
      const utf16Dir = join(tempDir, "utf16");
      mkdirSync(utf16Dir, { recursive: true });
      const utf16Path = join(utf16Dir, "CLAUDE.md");
      const utf16Bytes = Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from("# Quy tắc PowerShell cũ\r\nGiữ nguyên file này.\r\n", "utf16le"),
      ]);
      writeFileSync(utf16Path, utf16Bytes);

      let utf16Err = "";
      const utf16Code = await runCli(
        [
          "init-client",
          "--client",
          "claude-code",
          "--install-rules",
          "--dir",
          utf16Dir,
          "--lang",
          "vi",
        ],
        {
          io: {
            stdout: () => {},
            stderr: (c) => {
              utf16Err += c;
            },
          },
          env: {},
        },
      );
      expect(utf16Code).toBe(1);
      expect(utf16Err).toMatch(/UTF-8/i);
      expect(Buffer.compare(readFileSync(utf16Path), utf16Bytes)).toBe(0);
      expect(existsSync(`${utf16Path}.bak`)).toBe(false);

      // 2. Invalid UTF-8 byte sequence without NUL -> MUST also abort with exit 1 and leave file untouched
      const badUtf8Dir = join(tempDir, "bad-utf8");
      mkdirSync(badUtf8Dir, { recursive: true });
      const badUtf8Path = join(badUtf8Dir, "CLAUDE.md");
      const badUtf8Bytes = Buffer.from([0x23, 0x20, 0xc3, 0x28, 0x0a]);
      writeFileSync(badUtf8Path, badUtf8Bytes);

      let badUtf8Err = "";
      const badUtf8Code = await runCli(
        [
          "init-client",
          "--client",
          "claude-code",
          "--install-rules",
          "--dir",
          badUtf8Dir,
          "--lang",
          "en",
        ],
        {
          io: {
            stdout: () => {},
            stderr: (c) => {
              badUtf8Err += c;
            },
          },
          env: {},
        },
      );
      expect(badUtf8Code).toBe(1);
      expect(badUtf8Err).toMatch(/UTF-8/i);
      expect(Buffer.compare(readFileSync(badUtf8Path), badUtf8Bytes)).toBe(0);
      expect(existsSync(`${badUtf8Path}.bak`)).toBe(false);

      // 3. Valid UTF-8 file: first run creates raw-byte .bak and warns NOT to commit .bak;
      //    2nd and 3rd identical runs MUST NOT create .bak.1 / .bak.2
      const rerunDir = join(tempDir, "rerun");
      mkdirSync(rerunDir, { recursive: true });
      const rerunPath = join(rerunDir, "CLAUDE.md");
      const origBytes = Buffer.from("# Existing rules\nKeep me.\n", "utf8");
      writeFileSync(rerunPath, origBytes);

      let out1 = "";
      const c1 = await runCli(
        [
          "init-client",
          "--client",
          "claude-code",
          "--install-rules",
          "--dir",
          rerunDir,
          "--lang",
          "en",
        ],
        {
          io: {
            stdout: (c) => {
              out1 += c;
            },
            stderr: () => {},
          },
          env: {},
        },
      );
      expect(c1).toBe(0);
      expect(existsSync(`${rerunPath}.bak`)).toBe(true);
      expect(Buffer.compare(readFileSync(`${rerunPath}.bak`), origBytes)).toBe(0);
      expect(out1).toMatch(/commit.*\.bak|\.bak.*commit|git/i);

      let out2 = "";
      const c2 = await runCli(
        [
          "init-client",
          "--client",
          "claude-code",
          "--install-rules",
          "--dir",
          rerunDir,
          "--lang",
          "en",
        ],
        {
          io: {
            stdout: (c) => {
              out2 += c;
            },
            stderr: () => {},
          },
          env: {},
        },
      );
      expect(c2).toBe(0);
      expect(existsSync(`${rerunPath}.bak.1`)).toBe(false);
      expect(out2).toMatch(/up to date|không đổi|mới nhất/i);

      const c3 = await runCli(
        [
          "init-client",
          "--client",
          "claude-code",
          "--install-rules",
          "--dir",
          rerunDir,
          "--lang",
          "en",
        ],
        {
          io: { stdout: () => {}, stderr: () => {} },
          env: {},
        },
      );
      expect(c3).toBe(0);
      expect(existsSync(`${rerunPath}.bak.1`)).toBe(false);
      expect(existsSync(`${rerunPath}.bak.2`)).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
