import {
  assertToolPermission,
  resolveAllowedScenes,
} from "./auth.js";
import {
  canonicalizeAccented,
  toMemoryView,
  type MemoryView,
  type ToolExecutionContext,
} from "./memory-tools.js";
import { executeBasicMerge } from "./merge.js";
import {
  clearMemoryInputSchema,
  exportMemoryInputSchema,
  getPersonaInputSchema,
  memoryStatusInputSchema,
} from "./schemas.js";
import { assertNoSecret } from "./secret-guard.js";
import {
  ExportConflictError,
  RestoreInProgressError,
} from "./storage.js";
import {
  type ExportFormat,
  type ImportConflictGroup,
  type Memory,
  type RestoreSession,
  type StorageDriver,
} from "./types.js";

export const EXPORT_FORMAT_VERSION = 1 as const;
const EXPORT_PAGE_SIZE = 1_000;
const MAX_CONSISTENT_EXPORT_ATTEMPTS = 4;

export interface GetPersonaResult {
  items: MemoryView[];
  total: number;
}

export interface MemoryStatusResult {
  healthy: boolean;
  driver: StorageDriver;
  total: number;
  by_scene: Record<string, number>;
  by_device: Record<string, number>;
  restore_in_progress?: boolean;
  restore_session?: RestoreSession;
}

export interface ExportMemoryResult {
  format: ExportFormat;
  count: number;
  content: string;
}

export interface ImportBlockedItem {
  index: number;
  reason: string;
}

export interface ImportMemoryResult {
  total: number;
  imported: number;
  skipped: number;
  conflicted: number;
  blocked: number;
  blocked_items: ImportBlockedItem[];
  conflict_groups: ImportConflictGroup[];
}

export interface ClearMemoryResult {
  cleared: true;
  deleted: number;
}

async function collectAllScopedMemories(
  ctx: ToolExecutionContext,
  allowedScenes: readonly string[],
  filters: { scene?: string; type?: Memory["type"]; includeSuperseded?: boolean },
): Promise<Memory[]> {
  // Never stitch rows across separate timestamps: return ONLY when a single atomic
  // `listMemories(offset=0, limit=requestLimit)` call returns all `total` scoped rows
  // (SQLite executes COUNT + SELECT in one read transaction; D1 executes them in one
  // atomic db.batch()). Works for deletes, inserts, paired swaps, and content updates
  // without changing the StorageAdapter contract or DB schema.
  let requestLimit = EXPORT_PAGE_SIZE;

  for (let attempt = 0; attempt < MAX_CONSISTENT_EXPORT_ATTEMPTS; attempt++) {
    const page = await ctx.adapter.listMemories({
      allowedScenes,
      scene: filters.scene,
      type: filters.type,
      includeSuperseded: filters.includeSuperseded,
      limit: requestLimit,
      offset: 0,
    });

    if (page.total === 0 && page.items.length === 0) {
      return [];
    }

    if (page.items.length === page.total) {
      return page.items;
    }

    requestLimit = Math.max(page.total, requestLimit + 1);
  }

  throw new ExportConflictError();
}

function computeSafeBacktickFence(text: string): string {
  let maxRun = 0;
  let currentRun = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "`") {
      currentRun++;
      if (currentRun > maxRun) maxRun = currentRun;
    } else {
      currentRun = 0;
    }
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

function formatMemoriesAsMarkdown(
  memories: readonly MemoryView[],
  exportedAt: string,
): string {
  const lines: string[] = [
    "# OwnBrain Memory Export",
    "",
    `- Exported at: ${exportedAt}`,
    `- Total memories: ${memories.length}`,
    "",
  ];

  const grouped = new Map<string, MemoryView[]>();
  for (const memory of memories) {
    const list = grouped.get(memory.scene);
    if (list) {
      list.push(memory);
    } else {
      grouped.set(memory.scene, [memory]);
    }
  }

  const sortedScenes = Array.from(grouped.keys()).sort((a, b) =>
    a.localeCompare(b),
  );
  for (const scene of sortedScenes) {
    lines.push(`## ${scene}`, "");
    const items = grouped.get(scene) ?? [];
    for (const item of items) {
      const meta = [
        item.type,
        `priority ${item.priority}`,
        item.created_at,
        item.device ? `device: ${item.device}` : null,
        item.superseded_by ? `superseded_by: ${item.superseded_by}` : null,
      ]
        .filter((part): part is string => part !== null)
        .join(", ");
      if (/[\r\n]/.test(item.content)) {
        // Wrap multi-line memories in a 4-space-indented fenced block so embedded
        // headings (e.g. `## Private`) or list markers cannot spoof export structure.
        const fence = computeSafeBacktickFence(item.content);
        const contentLines = item.content.split(/\r\n|\r|\n/);
        lines.push(`- [${meta}]`);
        lines.push(`    ${fence}text`);
        for (const contentLine of contentLines) {
          lines.push(`    ${contentLine}`);
        }
        lines.push(`    ${fence}`);
      } else {
        lines.push(`- [${meta}] ${item.content}`);
      }
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

export async function getPersonaTool(
  ctx: ToolExecutionContext,
  rawInput: unknown = {},
): Promise<GetPersonaResult> {
  assertToolPermission(ctx.auth, "get_persona");
  const input = getPersonaInputSchema.parse(rawInput);

  // Run Secret Guard before scene scope check so secrets in `scene` are never echoed.
  if (input.scene !== undefined) {
    assertNoSecret(input.scene);
  }
  const allowedScenes = resolveAllowedScenes(ctx.auth, input.scene);

  const rawRecords = await collectAllScopedMemories(ctx, allowedScenes, {
    scene: input.scene,
    type: "persona",
    includeSuperseded: input.include_superseded,
  });

  // Sort by priority DESC, created_at DESC, id ASC so deduplication across
  // multiple allowed scenes keeps the highest-priority, newest persona record.
  rawRecords.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    if (b.created_at !== a.created_at) {
      return b.created_at.localeCompare(a.created_at);
    }
    return a.id.localeCompare(b.id);
  });

  const seen = new Set<string>();
  const items: MemoryView[] = [];
  for (const record of rawRecords) {
    const key = canonicalizeAccented(record.content);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    items.push(toMemoryView(record));
  }

  return { items, total: items.length };
}

export async function memoryStatusTool(
  ctx: ToolExecutionContext,
  rawInput: unknown = {},
): Promise<MemoryStatusResult> {
  assertToolPermission(ctx.auth, "memory_status");
  memoryStatusInputSchema.parse(rawInput);
  const allowedScenes = resolveAllowedScenes(ctx.auth);

  try {
    const stats = await ctx.adapter.getMemoryStats(allowedScenes);
    return {
      healthy: true,
      driver: ctx.adapter.driver,
      total: stats.total,
      by_scene: stats.byScene,
      by_device: stats.byDevice,
    };
  } catch (err) {
    if (err instanceof RestoreInProgressError && ctx.auth.permissions === "admin") {
      const active = await ctx.adapter.getActiveRestoreSession();
      return {
        healthy: true,
        driver: ctx.adapter.driver,
        total: active?.currentMemoryCount ?? 0,
        by_scene: {},
        by_device: {},
        restore_in_progress: true,
        restore_session: active?.session,
      };
    }
    throw err;
  }
}

export async function exportMemoryTool(
  ctx: ToolExecutionContext,
  rawInput: unknown = {},
): Promise<ExportMemoryResult> {
  assertToolPermission(ctx.auth, "export_memory");
  const input = exportMemoryInputSchema.parse(rawInput);

  if (input.scene !== undefined) {
    assertNoSecret(input.scene);
  }
  const allowedScenes = resolveAllowedScenes(ctx.auth, input.scene);

  const rawRecords = await collectAllScopedMemories(ctx, allowedScenes, {
    scene: input.scene,
    includeSuperseded: true,
  });
  const memories = rawRecords.map(toMemoryView);
  const exportedAt = (ctx.now ?? (() => new Date()))().toISOString();

  if (input.format === "markdown") {
    return {
      format: "markdown",
      count: memories.length,
      content: formatMemoriesAsMarkdown(memories, exportedAt),
    };
  }

  const payload = {
    version: EXPORT_FORMAT_VERSION,
    exported_at: exportedAt,
    memories,
  };
  return {
    format: "json",
    count: memories.length,
    content: JSON.stringify(payload, null, 2),
  };
}

export async function importMemoryTool(
  ctx: ToolExecutionContext,
  rawInput: unknown,
): Promise<ImportMemoryResult> {
  return executeBasicMerge(ctx, rawInput);
}

export async function clearMemoryTool(
  ctx: ToolExecutionContext,
  rawInput: unknown,
): Promise<ClearMemoryResult> {
  assertToolPermission(ctx.auth, "clear_memory");
  const input = clearMemoryInputSchema.parse(rawInput);
  if (input.scene !== undefined) {
    assertNoSecret(input.scene);
  }

  const deleted = await ctx.adapter.clearMemories(input.scene);
  return { cleared: true, deleted };
}
