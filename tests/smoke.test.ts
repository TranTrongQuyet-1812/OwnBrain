import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { APP_NAME, APP_VERSION } from "../src/index.js";

describe("project smoke test", () => {
  it("loads project metadata from src/index", () => {
    expect(APP_NAME).toBe("OwnBrain");
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("supports node:sqlite with FTS5 in memory", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(
        "CREATE VIRTUAL TABLE docs_fts USING fts5(content); INSERT INTO docs_fts (content) VALUES ('ownbrain memory smoke test');",
      );
      const rows = db
        .prepare("SELECT content FROM docs_fts WHERE docs_fts MATCH ?")
        .all("ownbrain") as Array<{ content: string }>;

      expect(rows).toHaveLength(1);
      expect(rows[0]?.content).toBe("ownbrain memory smoke test");
    } finally {
      db.close();
    }
  });
});
