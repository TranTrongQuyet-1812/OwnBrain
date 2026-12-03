import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createLocalStdioAuthContext,
  recallTool,
  rememberTool,
  type StorageAdapter,
} from "../src/core/index.js";
import {
  BENCHMARK_MEMORIES,
  BENCHMARK_QUESTIONS,
  HIGH_CARDINALITY_BENCHMARK_MEMORIES,
  HIGH_CARDINALITY_BENCHMARK_QUESTIONS,
  HOMOGRAPH_BENCHMARK_MEMORIES,
  HOMOGRAPH_BENCHMARK_QUESTIONS,
  type BenchmarkGroup,
  type BenchmarkMemory,
  type BenchmarkQuestion,
} from "./search-benchmark-data.js";

export interface GroupStats {
  group: BenchmarkGroup;
  total: number;
  hitTop5: number;
  hitRate: number;
  withRetryHitTop5: number;
  withRetryRate: number;
  avgMs: number;
  missedIds: string[];
}

export interface BenchmarkSummary {
  total: number;
  hitTop5: number;
  hitRate: number;
  withRetryHitTop5: number;
  withRetryRate: number;
  avgMs: number;
  p95Ms: number;
  byGroup: GroupStats[];
}

export async function evaluateBenchmark(
  adapter: StorageAdapter,
  logicalToRealId: ReadonlyMap<string, string>,
  questions: readonly BenchmarkQuestion[] = BENCHMARK_QUESTIONS,
): Promise<BenchmarkSummary> {
  const auth = createLocalStdioAuthContext();
  const groupBuckets = new Map<
    BenchmarkGroup,
    {
      total: number;
      hitTop5: number;
      withRetryHitTop5: number;
      latencies: number[];
      missedIds: string[];
    }
  >();
  const allLatencies: number[] = [];

  for (const q of questions) {
    let bucket = groupBuckets.get(q.group);
    if (!bucket) {
      bucket = {
        total: 0,
        hitTop5: 0,
        withRetryHitTop5: 0,
        latencies: [],
        missedIds: [],
      };
      groupBuckets.set(q.group, bucket);
    }

    const expectedRealIds = new Set(
      q.expectedIds
        .map((logicalId) => logicalToRealId.get(logicalId))
        .filter((id): id is string => id !== undefined),
    );

    const t0 = performance.now();
    const res = await recallTool(
      { adapter, auth },
      {
        query: q.query,
        limit: 5,
        ...(q.currentScene ? { current_scene: q.currentScene } : {}),
      },
    );
    const elapsedMs = performance.now() - t0;
    allLatencies.push(elapsedMs);
    bucket.latencies.push(elapsedMs);
    bucket.total++;

    const hitFirst = res.items.some((item) => expectedRealIds.has(item.id));
    if (hitFirst) {
      bucket.hitTop5++;
      bucket.withRetryHitTop5++;
      continue;
    }

    bucket.missedIds.push(q.id);

    if (q.retryQuery) {
      const retryRes = await recallTool(
        { adapter, auth },
        {
          query: q.retryQuery,
          limit: 5,
          ...(q.currentScene ? { current_scene: q.currentScene } : {}),
        },
      );
      if (retryRes.items.some((item) => expectedRealIds.has(item.id))) {
        bucket.withRetryHitTop5++;
      }
    }
  }

  const byGroup: GroupStats[] = [];
  let total = 0;
  let hitTop5 = 0;
  let withRetryHitTop5 = 0;

  for (const [group, b] of groupBuckets.entries()) {
    total += b.total;
    hitTop5 += b.hitTop5;
    withRetryHitTop5 += b.withRetryHitTop5;
    const avgMs =
      b.latencies.reduce((sum, v) => sum + v, 0) / Math.max(1, b.latencies.length);
    byGroup.push({
      group,
      total: b.total,
      hitTop5: b.hitTop5,
      hitRate: b.hitTop5 / Math.max(1, b.total),
      withRetryHitTop5: b.withRetryHitTop5,
      withRetryRate: b.withRetryHitTop5 / Math.max(1, b.total),
      avgMs,
      missedIds: b.missedIds,
    });
  }

  const sortedLat = [...allLatencies].sort((a, b) => a - b);
  const p95Idx = Math.min(
    sortedLat.length - 1,
    Math.floor(sortedLat.length * 0.95),
  );
  const avgMs =
    allLatencies.reduce((sum, v) => sum + v, 0) / Math.max(1, allLatencies.length);

  return {
    total,
    hitTop5,
    hitRate: hitTop5 / Math.max(1, total),
    withRetryHitTop5,
    withRetryRate: withRetryHitTop5 / Math.max(1, total),
    avgMs,
    p95Ms: sortedLat[p95Idx] ?? 0,
    byGroup,
  };
}

/**
 * Reusable P1-12 search benchmark & ranking suite shared identically by both
 * `SQLiteAdapter` and `D1Adapter` (no loosened thresholds for D1).
 */
export function runSearchBenchmarkSuite(
  suiteName: string,
  createCleanAdapter: () => Promise<StorageAdapter>,
): void {
  describe(suiteName, () => {
    let adapter: StorageAdapter;
    const logicalToRealId = new Map<string, string>();
    const fixedNow = () => new Date("2026-12-03T10:00:00.000Z");

    beforeAll(async () => {
      adapter = await createCleanAdapter();
      await adapter.init();
      const auth = createLocalStdioAuthContext();

      for (const mem of BENCHMARK_MEMORIES) {
        const saved = await rememberTool(
          { adapter, auth, now: fixedNow },
          {
            content: mem.content,
            type: mem.type,
            scene: mem.scene,
            priority: mem.priority,
          },
        );
        logicalToRealId.set(mem.id, saved.id);
      }
    });

    afterAll(async () => {
      await adapter.close();
    });

    it("meets Q9 thresholds (>=85% overall top-5, >=70% every group) deterministically across 60 synthetic questions", async () => {
      expect(BENCHMARK_QUESTIONS.length).toBeGreaterThanOrEqual(50);

      const first = await evaluateBenchmark(adapter, logicalToRealId);
      const second = await evaluateBenchmark(adapter, logicalToRealId);

      // Deterministic repeatability
      expect(second.hitTop5).toBe(first.hitTop5);
      expect(second.withRetryHitTop5).toBe(first.withRetryHitTop5);
      expect(second.byGroup.map((g) => g.missedIds)).toEqual(
        first.byGroup.map((g) => g.missedIds),
      );

      if (process.env.OWNBRAIN_BENCH_PRINT === "1") {
        console.log(JSON.stringify(first, null, 2));
      }

      // Q9 acceptance thresholds on synthetic benchmark
      expect(first.hitRate).toBeGreaterThanOrEqual(0.85);
      for (const group of first.byGroup) {
        expect(
          group.hitRate,
          `Group ${group.group} fell below Q9 70% floor`,
        ).toBeGreaterThanOrEqual(0.7);
      }
      expect(first.withRetryRate).toBeGreaterThanOrEqual(first.hitRate);
    });

    it("preserves Vietnamese stopword homographs (lịch thi, sao lưu, an toàn, ổ cứng, vá lỗi, thẻ nhớ) and high-cardinality current_scene ranking (>60 matches)", async () => {
      const seedAndEval = async (
        memories: readonly BenchmarkMemory[],
        questions: readonly BenchmarkQuestion[],
      ) => {
        const db = await createCleanAdapter();
        await db.init();
        try {
          const auth = createLocalStdioAuthContext();
          const idMap = new Map<string, string>();
          for (const mem of memories) {
            const saved = await rememberTool(
              { adapter: db, auth, now: fixedNow },
              {
                content: mem.content,
                type: mem.type,
                scene: mem.scene,
                priority: mem.priority,
              },
            );
            idMap.set(mem.id, saved.id);
          }
          return await evaluateBenchmark(db, idMap, questions);
        } finally {
          await db.close();
        }
      };

      const homographSummary = await seedAndEval(
        HOMOGRAPH_BENCHMARK_MEMORIES,
        HOMOGRAPH_BENCHMARK_QUESTIONS,
      );
      const highCardSummary = await seedAndEval(
        HIGH_CARDINALITY_BENCHMARK_MEMORIES,
        HIGH_CARDINALITY_BENCHMARK_QUESTIONS,
      );

      if (process.env.OWNBRAIN_BENCH_PRINT === "1") {
        console.log(
          "EXTRA_GROUPS:",
          JSON.stringify({ homographSummary, highCardSummary }, null, 2),
        );
      }

      expect(
        homographSummary.hitRate,
        `Missed homograph queries: ${homographSummary.byGroup[0]?.missedIds.join(", ")}`,
      ).toBe(1);
      expect(
        highCardSummary.hitRate,
        `Missed high-cardinality queries: ${highCardSummary.byGroup[0]?.missedIds.join(", ")}`,
      ).toBe(1);
    });

    it("ranks higher matched-token-count hits ahead of partial 2/3 matches in a large current_scene while keeping scene priority on ties", async () => {
      const db = await createCleanAdapter();
      await db.init();
      try {
        const auth = createLocalStdioAuthContext();
        for (let i = 1; i <= 10; i++) {
          await rememberTool(
            { adapter: db, auth, now: fixedNow },
            {
              content: `BigScene ghi chú số ${i} dùng redis cache cho phiên đăng nhập`,
              type: "fact",
              scene: "BigScene",
              priority: 95,
            },
          );
        }
        const exactOther = await rememberTool(
          { adapter: db, auth, now: fixedNow },
          {
            content: "Triển khai cụm redis cache sentinel tự động chuyển dự phòng",
            type: "decision",
            scene: "Infra",
            priority: 80,
          },
        );
        const exactGeneral = await rememberTool(
          { adapter: db, auth, now: fixedNow },
          {
            content: "Quy ước chung giám sát redis cache sentinel toàn hệ thống",
            type: "decision",
            scene: "General",
            priority: 80,
          },
        );

        const res = await recallTool(
          { adapter: db, auth, now: fixedNow },
          {
            query: "redis cache sentinel",
            current_scene: "BigScene",
            limit: 5,
          },
        );

        expect(res.items[0]?.id).toBe(exactGeneral.id);
        expect(res.items[1]?.id).toBe(exactOther.id);
      } finally {
        await db.close();
      }
    });
  });
}
