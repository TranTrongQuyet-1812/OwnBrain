export const MEMORY_TYPES = ["fact", "decision", "project", "persona"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export const TOKEN_PERMISSIONS = ["read", "read_write", "admin"] as const;
export type TokenPermission = (typeof TOKEN_PERMISSIONS)[number];

export const EXPORT_FORMATS = ["json", "markdown"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export const STORAGE_DRIVERS = ["sqlite", "d1"] as const;
export type StorageDriver = (typeof STORAGE_DRIVERS)[number];

export const MCP_TOOL_NAMES = [
  "remember",
  "recall",
  "list_memories",
  "update_memory",
  "forget_memory",
  "get_persona",
  "memory_status",
  "export_memory",
  "import_memory",
  "clear_memory",
] as const;
export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

export const DEFAULT_SCENE = "General";
export const DEFAULT_PRIORITY = 85;
export const WILDCARD_SCENE = "*";

/**
 * All timestamp fields in Memory and DeviceToken must be stored as canonical
 * ISO-8601 UTC strings (e.g. `new Date(...).toISOString()`).
 */
export interface Memory {
  id: string;
  content: string;
  type: MemoryType;
  scene: string;
  priority: number;
  device: string | null;
  client: string | null;
  content_normalized: string;
  content_hash: string;
  superseded_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface DeviceToken {
  id: string;
  name: string;
  token_hash: string;
  allowed_scenes: string[];
  permissions: TokenPermission;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

export interface WebSession {
  id: string;
  session_hash: string;
  token_id: string;
  expires_at: string;
  created_at: string;
}

export interface AuthContext {
  tokenId: string | null;
  name: string;
  permissions: TokenPermission;
  allowedScenes: readonly string[];
  isLocalStdio: boolean;
}

export const RESTORE_SESSION_STATUSES = [
  "in_progress",
  "completed",
  "aborted",
] as const;
export type RestoreSessionStatus = (typeof RESTORE_SESSION_STATUSES)[number];

export interface RestoreSession {
  id: string;
  file_fingerprint: string;
  status: RestoreSessionStatus;
  batch_size: number;
  max_batch_bytes: number;
  total_items: number;
  total_batches: number;
  next_batch_index: number;
  expected_active_count: number;
  expected_links_count: number;
  expected_manifest_hash: string;
  require_source_check: boolean;
  source_scope_scene: string | null;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface RestoreTargetRef {
  scene: string;
  content_hash: string;
}

export interface SnapshotFingerprint {
  snapshot_hash: string;
  total: number;
  active: number;
  superseded: number;
  scope_scene: string | null;
  by_scene: Record<string, number>;
}

export type MergeConflictReason =
  | "target_active_import_superseded"
  | "target_superseded_import_active"
  | "different_replacement"
  | "in_file_conflicting_states"
  | "missing_superseded_target";

export interface ImportConflictItem {
  source_index: number;
  source_id?: string;
  target_id?: string;
  scene: string;
  reason: MergeConflictReason;
  target_superseded_by: string | null;
  import_superseded_by: string | null;
  missing_target_id?: string;
}

export interface ImportConflictGroup {
  group_id: string;
  group_size: number;
  skipped_source_indices: number[];
  skipped_source_ids: string[];
  conflicting_items: ImportConflictItem[];
}
