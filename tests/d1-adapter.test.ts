import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy, type PlatformProxy } from "wrangler";
import { D1Adapter, type D1DatabaseLike } from "../src/adapters/d1.js";
import { runSearchBenchmarkSuite } from "./search-benchmark-suite.js";
import { runStorageAdapterContractTests } from "./storage-contract.js";

interface LocalD1Env {
  DB: D1DatabaseLike;
}

let tempDir: string;
let proxy: PlatformProxy<LocalD1Env>;

async function resetLocalD1(db: D1DatabaseLike): Promise<void> {
  const tables = await db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('memories', 'device_tokens', 'web_sessions', 'restore_sessions', 'merge_staging')",
    )
    .all();
  for (const row of tables.results) {
    const name = String(row.name);
    if (
      name === "memories" ||
      name === "device_tokens" ||
      name === "web_sessions" ||
      name === "restore_sessions" ||
      name === "merge_staging"
    ) {
      await db.prepare(`DELETE FROM ${name}`).run();
    }
  }
}

async function createCleanD1Adapter(): Promise<D1Adapter> {
  await resetLocalD1(proxy.env.DB);
  return new D1Adapter(proxy.env.DB);
}

describe("P3-01 D1Adapter on local Cloudflare D1 (workerd)", () => {
  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "ownbrain-d1-test-"));
    const configPath = join(tempDir, "wrangler.toml");
    writeFileSync(
      configPath,
      [
        'name = "ownbrain-d1-local-test"',
        'compatibility_date = "2026-10-05"',
        "",
        "[[d1_databases]]",
        'binding = "DB"',
        'database_name = "ownbrain-local-test"',
        'database_id = "00000000-0000-0000-0000-000000000000"',
        "",
      ].join("\n"),
      "utf8",
    );
    proxy = await getPlatformProxy<LocalD1Env>({
      configPath,
      persist: { path: join(tempDir, ".wrangler-state") },
    });
  }, 30_000);

  afterAll(async () => {
    if (proxy) {
      await proxy.dispose();
    }
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('exposes driver = "d1"', () => {
    const adapter = new D1Adapter(proxy.env.DB);
    expect(adapter.driver).toBe("d1");
  });

  runStorageAdapterContractTests("D1Adapter contract (local D1)", createCleanD1Adapter);

  runSearchBenchmarkSuite(
    "D1Adapter Tier-1 keyword search benchmark & ranking (local D1)",
    createCleanD1Adapter,
  );
});
