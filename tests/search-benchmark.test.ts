import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { runSearchBenchmarkSuite } from "./search-benchmark-suite.js";

runSearchBenchmarkSuite(
  "Tier-1 keyword search benchmark (P1-12 synthetic dataset)",
  async () => new SQLiteAdapter(":memory:"),
);
