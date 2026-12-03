import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkSecret } from "../src/core/index.js";

const ROOT = process.cwd();

function readRepoFile(relPath: string): string {
  const fullPath = join(ROOT, relPath);
  expect(existsSync(fullPath), `Missing expected file: ${relPath}`).toBe(true);
  return readFileSync(fullPath, "utf8");
}

describe("P2-02 Docker, Tailscale, and Cloudflare Tunnel packaging", () => {
  it("builds Dockerfile on node:*-alpine running as a non-root user with .dockerignore excluding internal files", () => {
    const dockerfile = readRepoFile("Dockerfile");
    expect(dockerfile).toMatch(/^FROM\s+node:\d+-alpine/m);
    expect(dockerfile).toMatch(/^USER\s+(?!root\b)\S+/m);
    expect(dockerfile).not.toMatch(/^USER\s+root\s*$/m);
    expect(dockerfile).toContain("OWNBRAIN_DB_PATH");

    const dockerignore = readRepoFile(".dockerignore");
    for (const entry of ["Docs", "Tools", ".agents", ".env", "data", "*.db", "node_modules"]) {
      expect(dockerignore).toContain(entry);
    }
  });

  it("configures docker-compose.yml with named volume and localhost-only binding (no public port by default)", () => {
    const compose = readRepoFile("docker-compose.yml");
    expect(compose).toContain("volumes:");
    expect(compose).toContain("/data");
    expect(compose).toMatch(/OWNBRAIN_DB_PATH\s*[:=]\s*["']?\/data\/brain\.db["']?/);
    // Must bind strictly to 127.0.0.1, never 0.0.0.0 or bare "3777:3777"
    expect(compose).toMatch(/127\.0\.0\.1:\$\{OWNBRAIN_PORT:-3777\}:3777/);
    expect(compose).not.toMatch(/^\s*-\s*"?3777:3777"?\s*$/m);
    expect(compose).not.toMatch(/0\.0\.0\.0:3777:3777/);
    // Never mount .env wholesale via env_file (leaks sidecar secrets like TS_AUTHKEY into ownbrain)
    expect(compose).not.toMatch(/^\s*env_file:/m);
  });

  it("configures Tailscale sidecar and Cloudflare Tunnel compose overlays without public host ports and sets OWNBRAIN_PUBLIC=true for Tunnel", () => {
    const tailscaleCompose = readRepoFile("docker-compose.tailscale.yml");
    expect(tailscaleCompose).toContain("tailscale/tailscale");
    expect(tailscaleCompose).toContain("TS_AUTHKEY");
    expect(tailscaleCompose).toContain("network_mode: service:tailscale");
    expect(tailscaleCompose).not.toMatch(/^\s*ports:/m);
    expect(tailscaleCompose).not.toMatch(/^\s*env_file:/m);
    expect(tailscaleCompose).toContain("OWNBRAIN_PUBLIC");

    const tunnelCompose = readRepoFile("docker-compose.tunnel.yml");
    expect(tunnelCompose).toContain("cloudflare/cloudflared");
    expect(tunnelCompose).toContain("CLOUDFLARE_TUNNEL_TOKEN");
    expect(tunnelCompose).toMatch(/OWNBRAIN_PUBLIC\s*[:=]\s*["']?true["']?/);
    expect(tunnelCompose).not.toMatch(/^\s*ports:/m);
    expect(tunnelCompose).not.toMatch(/^\s*env_file:/m);
  });

  it("provides secret-free .env.example and deployment docs with plain-HTTP and Vietnamese public-exposure warnings", () => {
    const envExample = readRepoFile(".env.example");
    expect(envExample).toContain("OWNBRAIN_PORT");
    expect(envExample).toContain("OWNBRAIN_LANG");
    expect(envExample).toContain("OWNBRAIN_ALLOWED_ORIGINS");
    expect(envExample).toContain("OWNBRAIN_PUBLIC");
    expect(envExample).toContain("TS_AUTHKEY=");
    expect(envExample).toContain("CLOUDFLARE_TUNNEL_TOKEN=");

    // .env.example must never contain real credentials or Secret Guard hits
    for (const line of envExample.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const verdict = checkSecret(trimmed);
      expect(verdict.allowed, `.env.example line triggered Secret Guard: ${trimmed}`).toBe(true);
    }

    const deployDoc = readRepoFile("deploy/VPS_DEPLOYMENT.md");
    // Must warn that binding outside 127.0.0.1 is unencrypted HTTP (only behind Tailscale/Tunnel)
    expect(deployDoc).toContain("127.0.0.1");
    expect(deployDoc).toMatch(/HTTP không mã hóa|unencrypted HTTP/i);
    // Must include Vietnamese public-mode security warning for Tunnel / Funnel
    expect(deployDoc).toContain("OWNBRAIN_PUBLIC=true");
    expect(deployDoc).toMatch(/Cảnh báo bảo mật|CẢNH BÁO BẢO MẬT/i);
    expect(deployDoc).toMatch(/Tailscale/i);
    expect(deployDoc).toMatch(/Cloudflare Tunnel/i);
  });
});
