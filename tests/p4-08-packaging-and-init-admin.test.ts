import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { getRuleBlock, getSkillMarkdown } from "../src/ai-guides/templates.js";
import { runCli } from "../src/cli/index.js";
import {
  authenticateToken,
  createLocalStdioAuthContext,
  rememberTool,
} from "../src/core/index.js";

const ROOT = process.cwd();

function readRepo(relPath: string): string {
  return readFileSync(join(ROOT, relPath), "utf8");
}

function createTestIo() {
  let stdout = "";
  let stderr = "";
  return {
    stdout: (chunk: string) => {
      stdout += chunk;
    },
    stderr: (chunk: string) => {
      stderr += chunk;
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

describe("P4-08 — Packaging allowlist, AI guide sync, export hard-link fallback, init-admin CLI & Dockerfile symlink", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix = "ownbrain-p408-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterAll(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  // ---------------------------------------------------------------------------
  // 1. Packaging hygiene: package.json allowlist, .gitignore, .dockerignore & npm pack
  // ---------------------------------------------------------------------------
  it("Item 1: enforces strict npm 'files' allowlist (preserving private:true) and excludes exports, backups, SQLite WAL/SHM, internal docs, and tests", () => {
    const pkg = JSON.parse(readRepo("package.json")) as {
      private?: boolean;
      files?: string[];
      bin?: Record<string, string>;
    };
    expect(pkg.private).toBe(true);
    expect(Array.isArray(pkg.files)).toBe(true);
    for (const required of [
      "dist/**/*.js",
      "dist/**/*.d.ts",
      "dist/**/*.js.map",
      "skills/ownbrain/SKILL.md",
      "OWNBRAIN_PROTOCOL.md",
      "README.md",
      "README.vi.md",
      "LICENSE",
      "migrations/*.sql",
      "deploy/BACKUP_AND_RESTORE.md",
      "deploy/CLOUDFLARE_WORKERS.md",
      "deploy/VPS_DEPLOYMENT.md",
      "deploy/tailscale-serve.json",
      "scripts/backup.sh",
      "assets/*.png",
      ".env.example",
    ]) {
      expect(pkg.files).toContain(required);
    }

    const gitignore = readRepo(".gitignore");
    for (const pattern of [
      "*.sqlite-wal",
      "*.sqlite-shm",
      "ownbrain-export-*.json",
      "ownbrain-export-*.md",
      "ownbrain-export-*.csv",
      "ownbrain-backup-*.db",
      "memory_export.*",
    ]) {
      expect(gitignore).toContain(pattern);
    }

    const dockerignore = readRepo(".dockerignore");
    for (const pattern of [
      "**/.env",
      "**/.env.*",
      "!.env.example",
      "**/*.db",
      "**/*.db-wal",
      "**/*.db-shm",
      "**/*.sqlite*",
      "**/*.sqlite3*",
      "**/live_persona.md",
      "**/memory_export.*",
      "**/ownbrain-export-*.json",
      "**/ownbrain-export-*.md",
      "**/ownbrain-export-*.csv",
      "**/ownbrain-backup-*.db",
      "**/*.log",
      ".wrangler",
      "docs-internal",
      "scratchpad",
    ]) {
      expect(dockerignore).toContain(pattern);
    }

    // Isolated synthetic tree in TEMP + isolated tsc build + decoy personal/internal files
    // (including decoys planted INSIDE allowlisted directories + root `.gitignore`)
    const packDir = makeTempDir("ownbrain-p408-pack-");
    for (const rel of [
      ".gitignore",
      "package.json",
      "LICENSE",
      "README.md",
      "README.vi.md",
      "OWNBRAIN_PROTOCOL.md",
      ".env.example",
    ]) {
      cpSync(join(ROOT, rel), join(packDir, rel));
    }
    for (const relDir of ["skills", "migrations", "deploy", "scripts", "assets"]) {
      cpSync(join(ROOT, relDir), join(packDir, relDir), { recursive: true });
    }
    const tscBin = join(ROOT, "node_modules", "typescript", "bin", "tsc");
    execFileSync(
      process.execPath,
      [tscBin, "-p", "tsconfig.build.json", "--outDir", join(packDir, "dist")],
      { cwd: ROOT, stdio: "pipe" },
    );

    // Plant realistic decoy files across root, nested dirs, AND inside allowlisted directories
    const decoyFiles = [
      "ownbrain-export-2026-12-17.json",
      "ownbrain-export-2026-12-17.md",
      "ownbrain-export-2026-12-17.csv",
      "ownbrain-backup-20261217-010000.db",
      "memory_export.json",
      "memory_export.md",
      "live_persona.md",
      "personal.sqlite",
      "personal.sqlite-wal",
      "personal.sqlite-shm",
      "brain.db",
      "brain.db-wal",
      "brain.db-shm",
      ".env",
      "AGENTS.md",
      "CLAUDE.md",
      "GEMINI.md",
      "data/brain.db",
      "Docs/secret-plan.md",
      "Tools/local-script.mjs",
      "tests/secret-test.ts",
      ".agents/rules/ownbrain.md",
      "sub/ownbrain-export-2026-12-17.json",
      "sub/brain.db-wal",
      "deploy/ownbrain-export-2026-12-17.json",
      "deploy/ownbrain-export-2026-12-17.md",
      "assets/brain.db-wal",
      "migrations/.env",
      "dist/ownbrain-export-2026-12-17.json",
      "dist/brain.db",
    ];
    for (const decoy of decoyFiles) {
      const full = join(packDir, decoy);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, "fictional decoy", "utf8");
    }

    const packRes =
      process.platform === "win32"
        ? spawnSync(
            process.env.comspec ?? "cmd.exe",
            ["/c", "npm", "pack", "--dry-run", "--json"],
            { cwd: packDir, encoding: "utf8", windowsHide: true },
          )
        : spawnSync("npm", ["pack", "--dry-run", "--json"], {
            cwd: packDir,
            encoding: "utf8",
          });
    expect(packRes.status, packRes.stderr).toBe(0);
    const parsedPack = JSON.parse(packRes.stdout) as Array<{
      files: Array<{ path: string }>;
    }>;
    const packedPaths = parsedPack[0]!.files.map((f) => f.path);

    // Must include essential runtime/docs/skill files
    expect(packedPaths).toContain("dist/cli/index.js");
    expect(packedPaths).toContain("skills/ownbrain/SKILL.md");
    expect(packedPaths).toContain("OWNBRAIN_PROTOCOL.md");
    expect(packedPaths).toContain("README.md");
    expect(packedPaths).toContain("README.vi.md");
    expect(packedPaths).toContain("LICENSE");
    expect(packedPaths).toContain("migrations/0001_initial.sql");
    expect(packedPaths).toContain("deploy/VPS_DEPLOYMENT.md");
    expect(packedPaths).toContain("deploy/tailscale-serve.json");
    expect(packedPaths).toContain("assets/logo.png");
    expect(packedPaths).toContain(".env.example");

    // Must NEVER contain ANY planted decoy, test, internal doc, or SQLite/export/backup artifact
    for (const decoy of decoyFiles) {
      expect(packedPaths).not.toContain(decoy);
    }
    expect(
      packedPaths.some(
        (p) =>
          p.includes("ownbrain-export") ||
          p.includes("ownbrain-backup") ||
          p.endsWith(".db") ||
          p.endsWith("-wal") ||
          p.endsWith("-shm") ||
          p.endsWith(".sqlite") ||
          p.startsWith("Docs/") ||
          p.startsWith("Tools/") ||
          p.startsWith("tests/") ||
          p === ".env",
      ),
    ).toBe(false);
  }, 30_000);

  // ---------------------------------------------------------------------------
  // 2. Sync between SKILL.md, OWNBRAIN_PROTOCOL.md, templates.ts, and docs
  // ---------------------------------------------------------------------------
  it("Item 2: keeps SKILL.md and OWNBRAIN_PROTOCOL.md in exact sync with templates.ts, reflects Q10/Q11 Merge vs Restore & distillation principles", () => {
    const repoSkill = readRepo("skills/ownbrain/SKILL.md")
      .replace(/\r\n/g, "\n")
      .trim();
    const tplSkillEn = getSkillMarkdown("en").replace(/\r\n/g, "\n").trim();
    expect(repoSkill).toBe(tplSkillEn);

    const repoProtocol = readRepo("OWNBRAIN_PROTOCOL.md")
      .replace(/\r\n/g, "\n")
      .trim();
    const tplProtocolVi = getRuleBlock("vi").replace(/\r\n/g, "\n").trim();
    expect(repoProtocol).toBe(tplProtocolVi);

    const tplSkillVi = getSkillMarkdown("vi");
    for (const skillText of [tplSkillEn, tplSkillVi]) {
      expect(skillText).toContain("import_memory");
      expect(skillText).toMatch(/20[,.]000/);
      expect(skillText).toContain("ownbrain restore");
      expect(skillText).toContain("ownbrain export");
      expect(skillText).toContain("ownbrain init-admin");
      expect(skillText).toContain("85");
      expect(skillText).toMatch(/conflict|xung đột/i);
      expect(skillText).toMatch(/empty|trống/i);
    }
  });

  // ---------------------------------------------------------------------------
  // 3. Hard-link unsupported FS fallback (EXDEV / ENOTSUP) on export + no-overwrite
  // ---------------------------------------------------------------------------
  it("Item 3: handles hard-link unsupported filesystems (ENOTSUP/EXDEV) in ownbrain export without overwriting existing files or faking success on write failure", async () => {
    const cacheRoot = join(ROOT, "node_modules", ".cache");
    mkdirSync(cacheRoot, { recursive: true });
    const buildDir = mkdtempSync(join(cacheRoot, "ownbrain-p408-expbuild-"));
    tempDirs.push(buildDir);
    writeFileSync(
      join(buildDir, "package.json"),
      JSON.stringify({ type: "module" }),
      "utf8",
    );
    const tscBin = join(ROOT, "node_modules", "typescript", "bin", "tsc");
    execFileSync(
      process.execPath,
      [tscBin, "-p", "tsconfig.build.json", "--outDir", join(buildDir, "dist")],
      { cwd: ROOT, stdio: "pipe" },
    );

    const workDir = makeTempDir("ownbrain-p408-export-");
    const dbPath = join(workDir, "source.db");
    const auth = createLocalStdioAuthContext();
    {
      const adapter = new SQLiteAdapter(dbPath);
      await adapter.init();
      await rememberTool(
        { adapter, auth },
        { content: "P4-08 export hardlink fallback test item", scene: "Work" },
      );
      await adapter.close();
    }

    const exportModUrl = pathToFileURL(
      join(buildDir, "dist", "cli", "export.js"),
    ).href;
    const i18nModUrl = pathToFileURL(
      join(buildDir, "dist", "i18n", "index.js"),
    ).href;
    const probeScript = join(workDir, "export-fs-probe.mjs");
    writeFileSync(
      probeScript,
      `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { runExportCommand } from ${JSON.stringify(exportModUrl)};
      import { getMessages } from ${JSON.stringify(i18nModUrl)};

      const cfg = JSON.parse(process.argv[2]);
      const realLink = fs.linkSync;
      fs.linkSync = (src, dst) => {
        if (cfg.failLinkCode) {
          const err = new Error(cfg.failLinkCode + ": link unsupported");
          err.code = cfg.failLinkCode;
          throw err;
        }
        return realLink(src, dst);
      };
      if (cfg.failCopyCode) {
        fs.copyFileSync = () => {
          const err = new Error(cfg.failCopyCode + ": destination read-only");
          err.code = cfg.failCopyCode;
          throw err;
        };
      }
      if (cfg.createExistingBeforePublish) {
        const realCopy = fs.copyFileSync;
        fs.copyFileSync = (src, dst, mode) => {
          if (String(dst) === cfg.outPath) {
            fs.writeFileSync(cfg.outPath, "PREEXISTING_SENTINEL", "utf8");
          }
          return realCopy(src, dst, mode);
        };
      }
      syncBuiltinESMExports();

      let stdout = "";
      let stderr = "";
      const code = await runExportCommand(
        ["--db", cfg.dbPath, "--out", cfg.outPath],
        {
          io: { stdout: (s) => { stdout += s; }, stderr: (s) => { stderr += s; } },
          messages: getMessages(cfg.lang || "en"),
          env: {},
          now: () => new Date("2026-12-17T08:00:00.000Z"),
        },
      );
      console.log(JSON.stringify({ code, stdout, stderr }));
      `,
      "utf8",
    );

    const runProbe = (cfg: Record<string, unknown>) => {
      const out = execFileSync(
        process.execPath,
        [probeScript, JSON.stringify(cfg)],
        { encoding: "utf8" },
      );
      return JSON.parse(out.trim()) as {
        code: number;
        stdout: string;
        stderr: string;
      };
    };

    // Case 3a: ENOTSUP, EXDEV, EOPNOTSUPP (macOS/BSD), EPERM (Linux FAT32/exFAT) -> fall back cleanly via COPYFILE_EXCL & write verified JSON
    for (const errCode of ["ENOTSUP", "EXDEV", "EOPNOTSUPP", "EPERM"] as const) {
      const outFallback = join(workDir, `fallback-${errCode}.json`);
      const resFallback = runProbe({
        dbPath,
        outPath: outFallback,
        failLinkCode: errCode,
      });
      expect(resFallback.code, `${errCode}: ${resFallback.stderr}`).toBe(0);
      expect(existsSync(outFallback)).toBe(true);
      const parsedOut = JSON.parse(readFileSync(outFallback, "utf8")) as {
        memories: Array<{ content: string }>;
      };
      expect(parsedOut.memories.map((m) => m.content)).toContain(
        "P4-08 export hardlink fallback test item",
      );
      expect(readdirSync(workDir).some((n) => n.startsWith(".ownbrain-exp-"))).toBe(
        false,
      );
    }

    // Case 3b: EPERM/EXDEV + concurrent existing destination -> COPYFILE_EXCL refuses overwrite cleanly!
    const outCollision = join(workDir, "collision-out.json");
    const resCollision = runProbe({
      dbPath,
      outPath: outCollision,
      failLinkCode: "EPERM",
      createExistingBeforePublish: true,
    });
    expect(resCollision.code).toBe(1);
    expect(readFileSync(outCollision, "utf8")).toBe("PREEXISTING_SENTINEL");

    // Case 3c: Both linkSync (ENOTSUP) and copyFileSync (EROFS) fail -> exit 1, never fakes success, cleans staging
    const outReadOnly = join(workDir, "readonly-out.json");
    const resRo = runProbe({
      dbPath,
      outPath: outReadOnly,
      failLinkCode: "ENOTSUP",
      failCopyCode: "EROFS",
    });
    expect(resRo.code).toBe(1);
    expect(resRo.stdout).toBe("");
    expect(resRo.stderr).toMatch(/local|filesystem|directory|EROFS/i);
    expect(existsSync(outReadOnly)).toBe(false);
    expect(readdirSync(workDir).some((n) => n.startsWith(".ownbrain-exp-"))).toBe(
      false,
    );
  });

  // ---------------------------------------------------------------------------
  // 4. `ownbrain init-admin` CLI + Dockerfile symlink + README/VPS docs
  // ---------------------------------------------------------------------------
  it("Item 4: implements 'ownbrain init-admin' with duplicate-active-admin guard, Dockerfile /usr/local/bin/ownbrain symlink, and synchronized Dokploy/proxy docs", async () => {
    const dir = makeTempDir("ownbrain-p408-admin-");
    const dbPath = join(dir, "brain.db");
    const nowDate = new Date("2026-12-17T09:00:00.000Z");

    // 4a. --help works without creating DB
    {
      const io = createTestIo();
      const code = await runCli(["init-admin", "--help"], {
        io,
        env: { OWNBRAIN_LANG: "en" },
      });
      expect(code).toBe(0);
      expect(io.getStdout()).toContain("ownbrain init-admin");
      expect(existsSync(dbPath)).toBe(false);
    }

    // 4b. First `init-admin` creates default permanent admin ("admin", ["*"], expires=null)
    let firstId = "";
    let firstToken = "";
    {
      const io = createTestIo();
      const code = await runCli(["init-admin", "--db", dbPath], {
        io,
        env: { OWNBRAIN_LANG: "en" },
        now: () => nowDate,
      });
      expect(code, io.getStderr()).toBe(0);
      const out = io.getStdout();
      const tokMatch = /ob_[A-Za-z0-9_-]{43}/.exec(out);
      const idMatch = /tok_[0-9a-f]{24}/.exec(out);
      expect(tokMatch).not.toBeNull();
      expect(idMatch).not.toBeNull();
      firstToken = tokMatch![0]!;
      firstId = idMatch![0]!;
      expect(out).toContain("Name: admin");
      expect(out).toContain("Allowed scenes: *");
      expect(out).toContain("Expires at: never");

      const adapter = new SQLiteAdapter(dbPath);
      await adapter.init();
      try {
        const verified = await authenticateToken(adapter, firstToken, {
          now: nowDate,
        });
        expect(verified.permissions).toBe("admin");
        expect(verified.allowedScenes).toEqual(["*"]);
      } finally {
        await adapter.close();
      }
    }

    // 4c. Running `init-admin` again while active admin exists MUST refuse (EN & VI) without creating a 2nd token!
    for (const lang of ["en", "vi"] as const) {
      const io = createTestIo();
      const code = await runCli(["init-admin", "--db", dbPath, "--lang", lang], {
        io,
        env: { OWNBRAIN_LANG: lang },
        now: () => nowDate,
      });
      expect(code).toBe(1);
      expect(io.getStdout()).toBe("");
      expect(io.getStderr()).toContain(firstId);
      expect(io.getStderr()).toMatch(/token create|Dashboard|token revoke/i);

      const adapter = new SQLiteAdapter(dbPath);
      await adapter.init();
      try {
        expect(await adapter.listTokens()).toHaveLength(1);
      } finally {
        await adapter.close();
      }
    }

    // 4d. Validation guards (--expires invalid, secret-like --name, positional arg)
    {
      const ioBadExp = createTestIo();
      const badExpCode = await runCli(
        ["init-admin", "--expires", "forever", "--db", dbPath],
        { io: ioBadExp, env: { OWNBRAIN_LANG: "en" }, now: () => nowDate },
      );
      expect(badExpCode).toBe(1);
    }

    // 4e. After revoking the active admin, `init-admin --name vps-admin --expires 7d` succeeds!
    {
      const revokeIo = createTestIo();
      expect(
        await runCli(["token", "revoke", firstId, "--db", dbPath], {
          io: revokeIo,
          env: { OWNBRAIN_LANG: "en" },
          now: () => new Date("2026-12-17T09:05:00.000Z"),
        }),
      ).toBe(0);

      const reinitIo = createTestIo();
      const reinitCode = await runCli(
        [
          "init-admin",
          "--name",
          "vps-admin",
          "--expires",
          "7d",
          "--db",
          dbPath,
        ],
        {
          io: reinitIo,
          env: { OWNBRAIN_LANG: "en" },
          now: () => new Date("2026-12-17T09:06:00.000Z"),
        },
      );
      expect(reinitCode, reinitIo.getStderr()).toBe(0);
      expect(reinitIo.getStdout()).toContain("Name: vps-admin");
      expect(reinitIo.getStdout()).toContain("2026-12-24T09:06:00.000Z");

      // Secret-like --name still blocked even when no active admin would block or after revoke
      const revoke2 = createTestIo();
      const secondId = /tok_[0-9a-f]{24}/.exec(reinitIo.getStdout())![0]!;
      await runCli(["token", "revoke", secondId, "--db", dbPath], {
        io: revoke2,
        env: { OWNBRAIN_LANG: "en" },
        now: () => new Date("2026-12-17T09:07:00.000Z"),
      });
      const secIo = createTestIo();
      expect(
        await runCli(
          ["init-admin", "--name", "ghp_" + "A".repeat(36), "--db", dbPath],
          { io: secIo, env: { OWNBRAIN_LANG: "en" }, now: () => nowDate },
        ),
      ).toBe(1);
    }

    // 4f. Dockerfile creates /usr/local/bin/ownbrain symlink with executable permissions
    const dockerfile = readRepo("Dockerfile");
    expect(dockerfile).toContain("chmod +x /app/dist/cli/index.js");
    expect(dockerfile).toContain(
      "ln -sf /app/dist/cli/index.js /usr/local/bin/ownbrain",
    );

    // 4g. README.md, README.vi.md, deploy/VPS_DEPLOYMENT.md, and deploy/CLOUDFLARE_WORKERS.md include init-admin, token management, Dokploy/Reverse Proxy, and proxy rate-limit note
    const readmeEn = readRepo("README.md");
    const readmeVi = readRepo("README.vi.md");
    const vpsDoc = readRepo("deploy/VPS_DEPLOYMENT.md");
    const cfDoc = readRepo("deploy/CLOUDFLARE_WORKERS.md");

    for (const doc of [readmeEn, readmeVi, vpsDoc]) {
      expect(doc).toContain("ownbrain init-admin");
      expect(doc).toContain("ownbrain token list");
      expect(doc).toContain("ownbrain token revoke");
      expect(doc).toMatch(/Dokploy|Reverse Proxy|reverse proxy/i);
    }
    expect(vpsDoc).toMatch(/shared IP|chung IP|X-Forwarded-For/i);
    expect(cfDoc).toMatch(/CF-Connecting-IP|shared IP|chung IP|NAT/i);
  });
});
