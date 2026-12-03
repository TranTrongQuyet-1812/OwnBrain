import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { runCli } from "../src/cli/index.js";
import { authenticateToken, hashToken } from "../src/core/index.js";
import { en } from "../src/i18n/en.js";
import { detectLanguage, getMessages } from "../src/i18n/index.js";
import { vi } from "../src/i18n/vi.js";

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

describe("i18n language files and detection", () => {
  it("keeps en and vi message keys identical", () => {
    expect(Object.keys(vi).sort()).toEqual(Object.keys(en).sort());
    expect(getMessages("en")).toBe(en);
    expect(getMessages("vi")).toBe(vi);
  });

  it("detects language from OWNBRAIN_LANG override or system locale", () => {
    expect(detectLanguage({ OWNBRAIN_LANG: "vi" }, "en-US")).toBe("vi");
    expect(detectLanguage({ OWNBRAIN_LANG: "en" }, "vi-VN")).toBe("en");
    expect(detectLanguage({}, "vi-VN")).toBe("vi");
    expect(detectLanguage({ LANG: "vi_VN.UTF-8" }, "en-US")).toBe("vi");
    // Empty LC_ALL must fall through to LANG
    expect(
      detectLanguage({ LC_ALL: "", LANG: "vi_VN.UTF-8" }, "en-US"),
    ).toBe("vi");
    expect(detectLanguage({}, "en-US")).toBe("en");
    expect(detectLanguage({}, "ja-JP")).toBe("en");
  });
});

describe("ownbrain token CLI", () => {
  let tempDir: string;
  let dbPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ownbrain-cli-token-"));
    dbPath = join(tempDir, "brain.db");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("creates a token, authenticates with it, hides it in list, revokes it, and immediately rejects it", async () => {
    const now = new Date("2026-12-03T10:00:00.000Z");

    // 1. Create scoped read_write token with 4h expiry
    const createIo = createTestIo();
    const createExit = await runCli(
      [
        "token",
        "create",
        "--name",
        "lab-pc",
        "--scenes",
        "School,General",
        "--permissions",
        "read_write",
        "--expires",
        "4h",
        "--db",
        dbPath,
      ],
      { io: createIo, env: { OWNBRAIN_LANG: "en" }, now: () => now },
    );
    expect(createExit, createIo.getStderr()).toBe(0);

    const createOut = createIo.getStdout();
    const tokenMatch = createOut.match(/ob_[A-Za-z0-9_-]{43}/);
    const idMatch = createOut.match(/tok_[0-9a-f]{24}/);
    expect(tokenMatch).not.toBeNull();
    expect(idMatch).not.toBeNull();

    const rawToken = tokenMatch![0];
    const tokenId = idMatch![0];
    const tokenHash = await hashToken(rawToken);

    // 2. Verify token works immediately via core authenticateToken
    const adapter = new SQLiteAdapter(dbPath);
    await adapter.init();
    try {
      const auth = await authenticateToken(adapter, rawToken, {
        now: new Date("2026-12-03T11:00:00.000Z"),
      });
      expect(auth.tokenId).toBe(tokenId);
      expect(auth.permissions).toBe("read_write");
      expect(auth.allowedScenes).toEqual(["School", "General"]);
    } finally {
      await adapter.close();
    }

    // 3. List tokens must show metadata and NEVER print the raw token or token_hash
    const listIo = createTestIo();
    const listExit = await runCli(["token", "list", "--db", dbPath], {
      io: listIo,
      env: { OWNBRAIN_LANG: "en" },
      now: () => new Date("2026-12-03T11:30:00.000Z"),
    });
    expect(listExit, listIo.getStderr()).toBe(0);
    expect(listIo.getStdout()).toContain(tokenId);
    expect(listIo.getStdout()).toContain("lab-pc");
    expect(listIo.getStdout()).toContain("read_write");
    expect(listIo.getStdout()).not.toContain(rawToken);
    expect(listIo.getStdout()).not.toContain(tokenHash);

    // 4. Revoke token via CLI
    const revokeIo = createTestIo();
    const revokeExit = await runCli(
      ["token", "revoke", tokenId, "--db", dbPath],
      {
        io: revokeIo,
        env: { OWNBRAIN_LANG: "en" },
        now: () => new Date("2026-12-03T12:00:00.000Z"),
      },
    );
    expect(revokeExit, revokeIo.getStderr()).toBe(0);
    expect(revokeIo.getStdout()).toContain(tokenId);

    // 5. Token must be rejected immediately after revoke
    const adapterAfter = new SQLiteAdapter(dbPath);
    await adapterAfter.init();
    try {
      await expect(
        authenticateToken(adapterAfter, rawToken, {
          now: new Date("2026-12-03T12:01:00.000Z"),
        }),
      ).rejects.toMatchObject({ code: "TOKEN_REVOKED" });
    } finally {
      await adapterAfter.close();
    }

    // 6. Revoking an already revoked or missing token returns exit code 1
    const revokeAgainIo = createTestIo();
    const revokeAgainExit = await runCli(
      ["token", "revoke", tokenId, "--db", dbPath],
      { io: revokeAgainIo, env: { OWNBRAIN_LANG: "en" }, now: () => now },
    );
    expect(revokeAgainExit).toBe(1);
    expect(revokeAgainIo.getStderr().length).toBeGreaterThan(0);
  });

  it("rejects non-admin token without expires, restricted admin token, and secret in token name", async () => {
    const now = new Date("2026-12-03T10:00:00.000Z");

    // Non-admin missing --expires
    const noExpiryIo = createTestIo();
    expect(
      await runCli(
        [
          "token",
          "create",
          "--name",
          "work-pc",
          "--scenes",
          "Work",
          "--permissions",
          "read_write",
          "--db",
          dbPath,
        ],
        { io: noExpiryIo, env: { OWNBRAIN_LANG: "vi" }, now: () => now },
      ),
    ).toBe(1);
    expect(noExpiryIo.getStderr()).toContain("hạn");

    // Admin with non-wildcard scenes
    const badAdminIo = createTestIo();
    expect(
      await runCli(
        [
          "token",
          "create",
          "--name",
          "bad-admin",
          "--scenes",
          "Work",
          "--permissions",
          "admin",
          "--db",
          dbPath,
        ],
        { io: badAdminIo, env: { OWNBRAIN_LANG: "en" }, now: () => now },
      ),
    ).toBe(1);

    // Secret placed inside --name must be blocked without echoing the secret
    const fakeSecret = ["sk", "fake0123456789abcdef0123456789"].join("-");
    const secretNameIo = createTestIo();
    expect(
      await runCli(
        [
          "token",
          "create",
          "--name",
          `device-${fakeSecret}`,
          "--scenes",
          "*",
          "--permissions",
          "admin",
          "--db",
          dbPath,
        ],
        { io: secretNameIo, env: { OWNBRAIN_LANG: "en" }, now: () => now },
      ),
    ).toBe(1);
    expect(secretNameIo.getStderr()).not.toContain(fakeSecret);
  });

  it("renders Vietnamese and English messages from i18n files, supports leading global flags, and localizes validation errors", async () => {
    const now = new Date("2026-12-03T10:00:00.000Z");

    // Global options placed BEFORE the command must work
    const leadingViIo = createTestIo();
    const leadingViExit = await runCli(
      ["--lang", "vi", "--db", dbPath, "token", "list"],
      { io: leadingViIo, env: { OWNBRAIN_LANG: "en" } },
    );
    expect(leadingViExit, leadingViIo.getStderr()).toBe(0);
    expect(leadingViIo.getStdout()).toContain(vi.tokenListEmpty);

    const enIo = createTestIo();
    const enExit = await runCli(["token", "list", "--db", dbPath], {
      io: enIo,
      env: { OWNBRAIN_LANG: "en" },
    });
    expect(enExit).toBe(0);
    expect(enIo.getStdout()).toContain(en.tokenListEmpty);

    // Unused admin token must show separate "never used" wording in Vietnamese ("chưa dùng"), not "không giới hạn"
    const adminCreateIo = createTestIo();
    expect(
      await runCli(
        [
          "--lang",
          "vi",
          "token",
          "create",
          "--name",
          "home-admin",
          "--scenes",
          "*",
          "--permissions",
          "admin",
          "--db",
          dbPath,
        ],
        { io: adminCreateIo, env: {}, now: () => now },
      ),
    ).toBe(0);

    const listViIo = createTestIo();
    expect(
      await runCli(["--lang=vi", "token", "list", "--db", dbPath], {
        io: listViIo,
        env: {},
        now: () => now,
      }),
    ).toBe(0);
    expect(listViIo.getStdout()).toContain("Hết hạn: không giới hạn");
    expect(listViIo.getStdout()).toContain("Dùng gần nhất: chưa dùng");

    // Localized Vietnamese validation errors for invalid --permissions and empty --scenes
    const badPermIo = createTestIo();
    expect(
      await runCli(
        [
          "--lang",
          "vi",
          "token",
          "create",
          "--name",
          "bad-perm",
          "--scenes",
          "Work",
          "--permissions",
          "owner",
          "--expires",
          "4h",
          "--db",
          dbPath,
        ],
        { io: badPermIo, env: {}, now: () => now },
      ),
    ).toBe(1);
    expect(badPermIo.getStderr()).toContain("--permissions không hợp lệ");

    const emptyScenesIo = createTestIo();
    expect(
      await runCli(
        [
          "--lang",
          "vi",
          "token",
          "create",
          "--name",
          "empty-scenes",
          "--scenes",
          ",",
          "--permissions",
          "read",
          "--expires",
          "4h",
          "--db",
          dbPath,
        ],
        { io: emptyScenesIo, env: {}, now: () => now },
      ),
    ).toBe(1);
    expect(emptyScenesIo.getStderr()).toContain("--scenes phải có ít nhất");
  });
});
