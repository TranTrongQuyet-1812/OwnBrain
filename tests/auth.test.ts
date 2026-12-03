import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import {
  assertSceneAccess,
  assertSceneMoveAccess,
  assertTokenManagementPermission,
  assertToolPermission,
  authenticateToken,
  AuthError,
  AuthorizationError,
  canAccessScene,
  createDeviceToken,
  createLocalStdioAuthContext,
  generateRawToken,
  hashToken,
  resolveAllowedScenes,
  sanitizeTokenForDisplay,
  timingSafeEqual,
  TOKEN_PREFIX,
  TOOL_REQUIRED_PERMISSION,
} from "../src/core/auth.js";
import {
  checkSecret,
  MCP_TOOL_NAMES,
  type AuthContext,
  type McpToolName,
  type TokenPermission,
} from "../src/core/index.js";

describe("token generation, hashing, and timingSafeEqual", () => {
  it("generates 256-bit random tokens with ob_ prefix that Secret Guard blocks", async () => {
    const t1 = generateRawToken();
    const t2 = generateRawToken();

    expect(t1.startsWith(TOKEN_PREFIX)).toBe(true);
    expect(t2.startsWith(TOKEN_PREFIX)).toBe(true);
    expect(t1).not.toBe(t2);
    // 32 random bytes base64url-encoded without padding = 43 chars, plus "ob_" = 46 chars
    expect(t1).toMatch(/^ob_[A-Za-z0-9_-]{43}$/);

    const hash1 = await hashToken(t1);
    const hash2 = await hashToken(t2);
    expect(hash1).toMatch(/^[0-9a-f]{64}$/);
    expect(hash1).not.toBe(hash2);
    expect(hash1).not.toContain(t1);

    const guard = checkSecret(`My ownbrain token is ${t1}`);
    expect(guard.allowed).toBe(false);
    if (!guard.allowed) {
      expect(guard.rule).toBe("ownbrain_token");
      expect(guard.reason).not.toContain(t1);
    }
  });

  it("compares byte arrays safely with timingSafeEqual", () => {
    const a = new Uint8Array([1, 2, 3, 4]);
    const b = new Uint8Array([1, 2, 3, 4]);
    const c = new Uint8Array([1, 2, 3, 5]);
    const d = new Uint8Array([1, 2, 3]);

    expect(timingSafeEqual(a, b)).toBe(true);
    expect(timingSafeEqual(a, c)).toBe(false);
    expect(timingSafeEqual(a, d)).toBe(false);
  });
});

describe("device token creation and authentication", () => {
  let adapter: SQLiteAdapter;

  beforeEach(async () => {
    adapter = new SQLiteAdapter(":memory:");
    await adapter.init();
  });

  afterEach(async () => {
    await adapter.close();
  });

  it("creates token storing only SHA-256 hash, authenticates valid token, and updates last_used_at", async () => {
    const createdAt = new Date("2026-12-03T10:00:00.000Z");
    const created = await createDeviceToken(
      adapter,
      {
        name: "lab-pc",
        allowed_scenes: ["School", "School"],
        permissions: "read_write",
        expires_at: "2026-12-03T14:00:00.000Z",
      },
      { now: createdAt },
    );

    expect(created.token.startsWith("ob_")).toBe(true);
    expect(created.record.allowed_scenes).toEqual(["School"]);
    expect("token_hash" in created.record).toBe(false);

    // Verify DB stores hash only, never the raw token
    const expectedHash = await hashToken(created.token);
    const stored = await adapter.getTokenByHash(expectedHash);
    expect(stored).not.toBeNull();
    expect(stored?.token_hash).toBe(expectedHash);
    expect(JSON.stringify(stored)).not.toContain(created.token);

    const usedAt = new Date("2026-12-03T11:00:00.000Z");
    const auth = await authenticateToken(adapter, created.token, {
      now: usedAt,
    });
    expect(auth).toEqual({
      tokenId: created.record.id,
      name: "lab-pc",
      permissions: "read_write",
      allowedScenes: ["School"],
      isLocalStdio: false,
    });

    const refreshed = await adapter.getTokenByHash(expectedHash);
    expect(refreshed?.last_used_at).toBe("2026-12-03T11:00:00.000Z");

    if (refreshed) {
      const pub = sanitizeTokenForDisplay(refreshed);
      expect("token_hash" in pub).toBe(false);
      expect(pub.id).toBe(created.record.id);
    }
  });

  it("rejects invalid, empty, malformed, and wrong tokens without echoing the token", async () => {
    const now = new Date("2026-12-03T10:00:00.000Z");
    const { token } = await createDeviceToken(
      adapter,
      {
        name: "home-admin",
        allowed_scenes: ["*"],
        permissions: "admin",
      },
      { now },
    );

    const tampered =
      token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");

    const badTokens = [
      "",
      "   ",
      ` ${token} `,
      "not-an-ownbrain-token",
      "ob_too_short",
      tampered,
    ];
    for (const candidate of badTokens) {
      let caught: unknown;
      try {
        await authenticateToken(adapter, candidate, { now });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AuthError);
      if (caught instanceof AuthError) {
        expect(caught.code).toBe("INVALID_TOKEN");
        if (candidate.trim().length > 0) {
          expect(caught.message).not.toContain(candidate);
        }
      }
    }

    // Verify constant-time byte comparator is invoked and rejects when returning false
    let compareCalled = false;
    await expect(
      authenticateToken(adapter, token, {
        now,
        compareBytes: () => {
          compareCalled = true;
          return false;
        },
      }),
    ).rejects.toMatchObject({ code: "INVALID_TOKEN" });
    expect(compareCalled).toBe(true);
  });

  it("rejects expired tokens at and after expires_at, and rejects creating already-expired tokens", async () => {
    const now = new Date("2026-12-03T10:00:00.000Z");

    await expect(
      createDeviceToken(
        adapter,
        {
          name: "past-token",
          allowed_scenes: ["Work"],
          permissions: "read",
          expires_at: "2026-12-03T09:59:59.000Z",
        },
        { now },
      ),
    ).rejects.toBeInstanceOf(AuthError);

    const { token } = await createDeviceToken(
      adapter,
      {
        name: "short-token",
        allowed_scenes: ["Work"],
        permissions: "read",
        expires_at: "2026-12-03T12:00:00.000Z",
      },
      { now },
    );

    // At exact boundary: expired
    await expect(
      authenticateToken(adapter, token, {
        now: new Date("2026-12-03T12:00:00.000Z"),
      }),
    ).rejects.toMatchObject({ code: "TOKEN_EXPIRED" });

    // After boundary: expired
    await expect(
      authenticateToken(adapter, token, {
        now: new Date("2026-12-03T12:00:01.000Z"),
      }),
    ).rejects.toMatchObject({ code: "TOKEN_EXPIRED" });

    // Enforces 3650-day maximum token lifetime in core (not just CLI)
    const exactMaxExpiry = new Date(
      now.getTime() + 3650 * 24 * 60 * 60 * 1000,
    ).toISOString();
    await expect(
      createDeviceToken(
        adapter,
        {
          name: "max-10y-token",
          allowed_scenes: ["Work"],
          permissions: "read",
          expires_at: exactMaxExpiry,
        },
        { now },
      ),
    ).resolves.toMatchObject({ record: { name: "max-10y-token" } });

    await expect(
      createDeviceToken(
        adapter,
        {
          name: "year-9999-token",
          allowed_scenes: ["Work"],
          permissions: "read",
          expires_at: "9999-01-01T00:00:00.000Z",
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "INVALID_EXPIRY" });
  });

  it("rejects revoked tokens immediately even before expires_at", async () => {
    const now = new Date("2026-12-03T10:00:00.000Z");
    const { token, record } = await createDeviceToken(
      adapter,
      {
        name: "revocable",
        allowed_scenes: ["Work"],
        permissions: "read_write",
        expires_at: "2026-12-04T10:00:00.000Z",
      },
      { now },
    );

    expect(
      await adapter.revokeToken(record.id, "2026-12-03T10:30:00.000Z"),
    ).toBe(true);

    await expect(
      authenticateToken(adapter, token, {
        now: new Date("2026-12-03T11:00:00.000Z"),
      }),
    ).rejects.toMatchObject({ code: "TOKEN_REVOKED" });
  });

  it("rejects non-admin without expires_at and admin without exact ['*'] at both creation and authentication", async () => {
    const now = new Date("2026-12-03T10:00:00.000Z");

    // Creation rejections
    await expect(
      createDeviceToken(
        adapter,
        {
          name: "bad-admin",
          allowed_scenes: ["Work"],
          permissions: "admin",
        },
        { now },
      ),
    ).rejects.toThrow();

    await expect(
      createDeviceToken(
        adapter,
        {
          name: "bad-non-admin",
          allowed_scenes: ["Work"],
          permissions: "read_write",
        },
        { now },
      ),
    ).rejects.toThrow();

    // Direct DB tampering: admin token with restricted scene must still fail at authentication
    const rawBadAdmin = generateRawToken();
    await adapter.createToken({
      id: "tok_tampered_admin",
      name: "tampered-admin",
      token_hash: await hashToken(rawBadAdmin),
      allowed_scenes: ["Work"],
      permissions: "admin",
      expires_at: null,
      revoked_at: null,
      last_used_at: null,
      created_at: now.toISOString(),
    });
    await expect(
      authenticateToken(adapter, rawBadAdmin, { now }),
    ).rejects.toMatchObject({ code: "INVALID_TOKEN_SCOPE" });

    // Direct DB tampering: non-admin token without expires_at must fail at authentication
    const rawNoExpiry = generateRawToken();
    await adapter.createToken({
      id: "tok_tampered_rw",
      name: "tampered-rw",
      token_hash: await hashToken(rawNoExpiry),
      allowed_scenes: ["Work"],
      permissions: "read_write",
      expires_at: null,
      revoked_at: null,
      last_used_at: null,
      created_at: now.toISOString(),
    });
    await expect(
      authenticateToken(adapter, rawNoExpiry, { now }),
    ).rejects.toMatchObject({ code: "INVALID_TOKEN" });

    // Direct DB tampering: token with empty allowed_scenes must fail at authentication
    const rawEmptyScenes = generateRawToken();
    await adapter.createToken({
      id: "tok_tampered_empty_scenes",
      name: "tampered-empty",
      token_hash: await hashToken(rawEmptyScenes),
      allowed_scenes: [],
      permissions: "read",
      expires_at: "2026-12-10T00:00:00.000Z",
      revoked_at: null,
      last_used_at: null,
      created_at: now.toISOString(),
    });
    await expect(
      authenticateToken(adapter, rawEmptyScenes, { now }),
    ).rejects.toMatchObject({ code: "INVALID_TOKEN_SCOPE" });

    // Token name containing a secret must be rejected by Secret Guard
    const leakedSecret = ["sk", "fake0123456789abcdef0123456789"].join("-");
    await expect(
      createDeviceToken(
        adapter,
        {
          name: `my-key-${leakedSecret}`,
          allowed_scenes: ["*"],
          permissions: "admin",
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "SECRET_DETECTED" });
  });
});

describe("authorization matrix (Q1 and Q2)", () => {
  it("enforces Q2 tool permission table across read, read_write, and admin", () => {
    const expectedMatrix: Record<McpToolName, TokenPermission> = {
      recall: "read",
      list_memories: "read",
      get_persona: "read",
      memory_status: "read",
      export_memory: "read",
      remember: "read_write",
      update_memory: "read_write",
      forget_memory: "read_write",
      import_memory: "admin",
      clear_memory: "admin",
    };

    expect(Object.keys(TOOL_REQUIRED_PERMISSION).sort()).toEqual(
      [...MCP_TOOL_NAMES].sort(),
    );
    expect(TOOL_REQUIRED_PERMISSION).toEqual(expectedMatrix);

    const readAuth: AuthContext = {
      tokenId: "tok_r",
      name: "reader",
      permissions: "read",
      allowedScenes: ["Work"],
      isLocalStdio: false,
    };
    const rwAuth: AuthContext = {
      tokenId: "tok_rw",
      name: "writer",
      permissions: "read_write",
      allowedScenes: ["Work"],
      isLocalStdio: false,
    };
    const adminAuth = createLocalStdioAuthContext();

    expect(adminAuth.permissions).toBe("admin");
    expect(adminAuth.allowedScenes).toEqual(["*"]);
    expect(adminAuth.isLocalStdio).toBe(true);

    const readTools: McpToolName[] = [
      "recall",
      "list_memories",
      "get_persona",
      "memory_status",
      "export_memory",
    ];
    const writeTools: McpToolName[] = [
      "remember",
      "update_memory",
      "forget_memory",
    ];
    const adminTools: McpToolName[] = ["import_memory", "clear_memory"];

    for (const tool of readTools) {
      expect(() => assertToolPermission(readAuth, tool)).not.toThrow();
      expect(() => assertToolPermission(rwAuth, tool)).not.toThrow();
      expect(() => assertToolPermission(adminAuth, tool)).not.toThrow();
    }

    for (const tool of writeTools) {
      expect(() => assertToolPermission(readAuth, tool)).toThrow(
        AuthorizationError,
      );
      expect(() => assertToolPermission(rwAuth, tool)).not.toThrow();
      expect(() => assertToolPermission(adminAuth, tool)).not.toThrow();
    }

    for (const tool of adminTools) {
      expect(() => assertToolPermission(readAuth, tool)).toThrow(
        AuthorizationError,
      );
      expect(() => assertToolPermission(rwAuth, tool)).toThrow(
        AuthorizationError,
      );
      expect(() => assertToolPermission(adminAuth, tool)).not.toThrow();
    }

    expect(() => assertTokenManagementPermission(readAuth)).toThrow(
      AuthorizationError,
    );
    expect(() => assertTokenManagementPermission(rwAuth)).toThrow(
      AuthorizationError,
    );
    expect(() => assertTokenManagementPermission(adminAuth)).not.toThrow();
  });

  it("enforces Q1 scene isolation (General is NOT auto-opened) and requires both old & new scenes when moving", () => {
    const workOnly: AuthContext = {
      tokenId: "tok_work",
      name: "work-laptop",
      permissions: "read_write",
      allowedScenes: ["Work"],
      isLocalStdio: false,
    };
    const multiScene: AuthContext = {
      tokenId: "tok_multi",
      name: "student-laptop",
      permissions: "read_write",
      allowedScenes: ["Trường".normalize("NFC"), "General"],
      isLocalStdio: false,
    };
    const invalidAdmin: AuthContext = {
      tokenId: "tok_bad_admin",
      name: "bad-admin",
      permissions: "admin",
      allowedScenes: ["Work"],
      isLocalStdio: false,
    };

    // General must NOT be implicitly opened
    expect(canAccessScene(workOnly, "Work")).toBe(true);
    expect(canAccessScene(workOnly, "General")).toBe(false);
    expect(canAccessScene(workOnly, "Personal")).toBe(false);
    expect(() => assertSceneAccess(workOnly, "General")).toThrow(
      AuthorizationError,
    );

    // assertSceneAccess must list allowed scenes without echoing the requested scene (prevents secret echo)
    const fakeGhp = ["ghp", "FakeToken0123456789abcdef0123456789A"].join("_");
    let sceneErr: unknown;
    try {
      assertSceneAccess(workOnly, fakeGhp);
    } catch (err) {
      sceneErr = err;
    }
    expect(sceneErr).toBeInstanceOf(AuthorizationError);
    if (sceneErr instanceof AuthorizationError) {
      expect(sceneErr.code).toBe("FORBIDDEN_SCENE");
      expect(sceneErr.message).toContain("Work");
      expect(sceneErr.message).not.toContain(fakeGhp);
    }

    // NFC/NFD equivalence on scene checks
    expect(canAccessScene(multiScene, "Trường".normalize("NFD"))).toBe(true);
    expect(canAccessScene(multiScene, "General")).toBe(true);
    expect(canAccessScene(multiScene, "Private")).toBe(false);

    // Moving scenes requires access to BOTH source and destination scenes
    expect(() =>
      assertSceneMoveAccess(multiScene, "Trường", "General"),
    ).not.toThrow();
    expect(() =>
      assertSceneMoveAccess(workOnly, "Work", "Personal"),
    ).toThrow(AuthorizationError);
    expect(() =>
      assertSceneMoveAccess(workOnly, "Personal", "Work"),
    ).toThrow(AuthorizationError);

    // resolveAllowedScenes returns scoped list or rejects unauthorized requestedScene
    expect(resolveAllowedScenes(workOnly)).toEqual(["Work"]);
    expect(resolveAllowedScenes(workOnly, "Work")).toEqual(["Work"]);
    expect(() => resolveAllowedScenes(workOnly, "General")).toThrow(
      AuthorizationError,
    );

    // Malformed admin context without ["*"] fails closed everywhere
    expect(canAccessScene(invalidAdmin, "Work")).toBe(false);
    expect(() => assertToolPermission(invalidAdmin, "recall")).toThrow(
      AuthorizationError,
    );
    expect(() => assertTokenManagementPermission(invalidAdmin)).toThrow(
      AuthorizationError,
    );
  });
});
