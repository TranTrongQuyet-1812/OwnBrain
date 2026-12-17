export const en = {
  cliUsage: [
    "Usage: ownbrain <command> [options]",
    "",
    "Commands:",
    "  start          Start MCP Streamable HTTP server (default: 127.0.0.1:3777)",
    "  stdio          Start MCP server over stdio (local admin mode)",
    "  backup         Create a WAL-safe SQLite backup and rotate old snapshots",
    "  export         Export memories to a verified 0600 JSON file (local SQLite or remote HTTP/D1)",
    "  restore        Restore an OwnBrain JSON export into an empty store with lock, resume & verify",
    "  init-client    Generate MCP config for Antigravity, Claude Code, or Cursor",
    "  migrate-tencent Migrate legacy Tencent Memory vectors.db into OwnBrain",
    "  token create   Create a new device token",
    "  token list     List device tokens (never displays token values or hashes)",
    "  token revoke   Revoke a device token by ID",
    "  init-admin     Create the first permanent admin token (refuses if an active admin exists)",
    "",
    "Global options:",
    "  --db <path>       Path to SQLite database (default: ~/.ownbrain/brain.db)",
    "  --lang <en|vi>    Override display language (default: OWNBRAIN_LANG or system locale)",
    "  -h, --help        Show help",
  ].join("\n"),
  startUsage: [
    "Usage: ownbrain start [--host <host>] [--port <port>] [--public-url <url>] [--origins <o1,o2>] [--db <path>] [--lang <en|vi>]",
    "",
    "Starts the OwnBrain stateless MCP Streamable HTTP & Web UI API server.",
    "Defaults to listening on 127.0.0.1:3777 (override with --host/--port or OWNBRAIN_HOST/OWNBRAIN_PORT).",
    "Behind a TLS reverse proxy (Tailscale serve, cloudflared, nginx), set --public-url or OWNBRAIN_PUBLIC_URL to your HTTPS URL.",
  ].join("\n"),
  invalidPort: "Invalid --port value: {port}. Must be an integer from 0 to 65535.",
  invalidPublicUrl:
    "Invalid --public-url / OWNBRAIN_PUBLIC_URL value: {url}. Must be a valid http:// or https:// URL.",
  startListening: "OwnBrain MCP HTTP server listening at http://{host}:{port}/mcp",
  startNoTokensHint:
    'Warning: No active device tokens exist yet. Create one first with: ownbrain token create --name "home-pc" --scenes "*" --permissions admin',
  startPublicWarning:
    "SECURITY WARNING (public mode): This endpoint is exposed to the internet. Anyone with a leaked token can read memories in that token's scope, your hosting provider can technically inspect stored data, and Secret Guard cannot catch every secret. Never use an admin token on shared devices.",
  stdioUsage: [
    "Usage: ownbrain stdio [--db <path>] [--lang <en|vi>]",
    "",
    "Starts the OwnBrain MCP server over standard input/output (local admin mode).",
    "Do not print extra output to stdout; it is reserved for MCP JSON-RPC frames.",
  ].join("\n"),
  unsupportedNodeVersion:
    "Unsupported Node.js version: {version}. OwnBrain requires Node.js 22.16.0+ (22.x) or 24.0.0+ with built-in SQLite FTS5 support.",
  missingSqliteFts5:
    "Built-in SQLite FTS5 support is unavailable in this Node.js runtime ({version}). OwnBrain requires Node.js 22.16.0+ (22.x) or 24.0.0+.",
  tokenUsage: [
    "Usage:",
    "  ownbrain token create --name <name> --scenes <s1,s2> --permissions <read|read_write|admin> [--expires <4h|7d|ISO>] [--sql] [--db <path>]",
    "  ownbrain token list [--db <path>]",
    "  ownbrain token revoke <id> [--db <path>]",
    "  ownbrain init-admin [--name <name>] [--expires <4h|7d|ISO>] [--db <path>]",
  ].join("\n"),
  initAdminUsage: [
    "Usage: ownbrain init-admin [--name <name>] [--expires <4h|7d|ISO>] [--db <path>] [--lang <en|vi>]",
    "",
    'Creates the initial admin token (--name defaults to "admin", --scenes "*", --permissions admin, no expiry unless --expires is passed).',
    "Refuses if an active admin token already exists in the database.",
  ].join("\n"),
  initAdminAlreadyExists:
    "Refused: an active admin token already exists ({id}: {name}). Open the Web Dashboard, run `ownbrain token create`, or revoke the existing admin with `ownbrain token revoke {id}` first.",
  unknownCommand: "Unknown command: {command}",
  unknownSubcommand: "Unknown token subcommand: {subcommand}",
  unknownOption: "Unknown option: {option}",
  invalidArguments: "Invalid arguments: {detail}",
  missingRequiredOption: "Missing required option: {option}",
  missingTokenId: "Missing token ID. Usage: ownbrain token revoke <id>",
  invalidPermissions:
    "Invalid --permissions value. Must be one of: read, read_write, admin.",
  emptyScenes: "--scenes must include at least one valid scene name.",
  invalidExpiryFormat:
    "Invalid --expires value. Use a duration like 30m, 4h, 7d or an ISO-8601 UTC/offset timestamp.",
  expiryMustBeFuture: "Token expiration must be in the future.",
  nonAdminRequiresExpiry:
    "Non-admin tokens (read, read_write) must specify --expires.",
  adminRequiresWildcardScenes:
    'Admin tokens must use --scenes "*" only. Use read or read_write for scoped devices.',
  tokenNameContainsSecret:
    "Rejected: token name appears to contain a secret value.",
  validationFailed: "Validation error: {detail}",
  tokenCreatedHeader: "Device token created:",
  tokenCreatedWarning:
    "IMPORTANT: Copy this token now. It is shown only once and is not stored in plaintext.",
  tokenFieldId: "ID",
  tokenFieldName: "Name",
  tokenFieldPermissions: "Permissions",
  tokenFieldScenes: "Allowed scenes",
  tokenFieldExpires: "Expires at",
  tokenFieldLastUsed: "Last used",
  tokenFieldStatus: "Status",
  tokenFieldToken: "Token",
  tokenNoExpiry: "never",
  tokenNeverUsed: "never",
  tokenStatusActive: "active",
  tokenStatusExpired: "expired",
  tokenStatusRevoked: "revoked",
  tokenListEmpty:
    'No device tokens found. Create one with: ownbrain token create --name "home-pc" --scenes "*" --permissions admin',
  tokenRevokedSuccess: "Revoked device token: {id}",
  tokenRevokeNotFound: "Token not found or already revoked: {id}",
  backupUsage: [
    "Usage: ownbrain backup [--db <path>] [--out <dir>] [--keep <N>] [--lang <en|vi>]",
    "",
    "Creates a consistent WAL-safe SQLite snapshot and keeps the newest N backups (default: 14).",
  ].join("\n"),
  backupSourceNotFound: "Database file not found: {path}",
  backupFailed: "Backup failed: {detail}",
  invalidKeepCount: "Invalid --keep value: {keep}. Must be an integer >= 1.",
  backupCreated: "Backup created: {path} (kept up to {keep} snapshots, removed {pruned} old).",
  backupPlaintextWarning:
    "SECURITY NOTICE: Backup files contain plaintext memories. Store them securely (0600 permissions, encrypted off-site storage) and never commit them to git.",
  initClientUsage: [
    "Usage: ownbrain init-client --client <antigravity|claude-code|cursor|all> [--mode <stdio|http>] [--url <url>] [--cf-access] [--dir <dir>] [--db <path>] [--install-rules] [--global] [--lang <en|vi>]",
    "",
    "Generates MCP client configuration without ever overwriting existing user files.",
    "Pass --cf-access with --mode http to include Cloudflare Zero Trust Service Token headers.",
    "Pass --install-rules to also install OwnBrain rule block & SKILL.md (add --global for user-level install).",
  ].join("\n"),
  invalidClientTarget:
    "Invalid --client value: {client}. Must be one of: antigravity, claude-code, cursor, all.",
  invalidTransportMode:
    "Invalid --mode value: {mode}. Must be one of: stdio, http.",
  cfAccessRequiresHttpMode:
    "The --cf-access option requires --mode http.",
  globalRequiresInstallRules:
    "The --global option requires --install-rules.",
  initClientCreated: "Created {client} config: {path}",
  initClientSkippedExisting:
    "Preserved existing {client} config ({path}). Wrote merge snippet to: {examplePath}",
  initClientRuleCreated: "Created {client} rule file: {path}",
  initClientRuleUpToDate: "{client} rule file is already up to date: {path}",
  initClientRuleUpdated:
    "Updated OwnBrain block in {client} rule file: {path} (backup: {backupPath} — do not commit .bak files to git)",
  initClientRuleInvalidEncoding:
    "Aborted: {path} is not valid UTF-8 (or contains NUL/UTF-16 bytes). File was left untouched; convert it to UTF-8 first.",
  initClientRuleCorrupted:
    "Aborted: corrupted OwnBrain marker block in {path} ({reason}). Fix <!-- ownbrain:start --> / <!-- ownbrain:end --> manually before retrying.",
  initClientSkillCreated: "Installed {client} skill: {path}",
  initClientSkillUpToDate: "{client} skill is already up to date: {path}",
  initClientSkillConflict:
    "Preserved existing {client} skill ({path}) because its content differs. Review or update it manually.",
  initClientCursorGlobalNote:
    "Note for Cursor global rules: Cursor manages User Rules in Settings -> Rules (Customize > Rules). A ready-to-paste copy was saved at: {path}",
  initClientHttpHint:
    "Next step: replace <YOUR_OWNBRAIN_TOKEN> with a token from `ownbrain token create`. WARNING: once a real token is placed in `.mcp.json` (or any client config), do NOT commit that file to git.",
  initClientCfAccessHint:
    "Cloudflare Zero Trust: also replace <YOUR_CF_ACCESS_CLIENT_ID> and <YOUR_CF_ACCESS_CLIENT_SECRET> (CF-Access-Client-Id / CF-Access-Client-Secret) with a Service Token from Cloudflare Zero Trust -> Access -> Service Auth.",
  migrateTencentUsage: [
    "Usage: ownbrain migrate-tencent <vectors.db-path> [--dry-run] [--scene-map <file.json>] [--db <target-db>] [--lang <en|vi>]",
    "",
    "Reads legacy Tencent Memory `l1_records` strictly read-only, maps fields, deduplicates, checks Secret Guard, and imports into OwnBrain SQLite.",
  ].join("\n"),
  migrateTencentMissingSource:
    "Missing source database path. Usage: ownbrain migrate-tencent <vectors.db-path> [--dry-run] [--scene-map <file.json>]",
  migrateTencentSourceNotFound: "Source database file not found: {path}",
  migrateTencentInvalidSource: "Invalid Tencent Memory database: {detail}",
  migrateTencentSceneMapNotFound: "Scene map file not found: {path}",
  migrateTencentSceneMapInvalid: "Invalid --scene-map file: {detail}",
  migrateTencentDryRunHeader: "Tencent Memory migration (DRY RUN — no data written):",
  migrateTencentCompleteHeader: "Tencent Memory migration complete:",
  migrateTencentPaths: "Source: {source}\nTarget: {target}",
  migrateTencentSummaryDryRun:
    "Summary: Total source: {total} = Would import: {imported} + Duplicates: {duplicates} + Blocked: {blocked}",
  migrateTencentSummaryApplied:
    "Summary: Total source: {total} = Imported: {imported} + Duplicates: {duplicates} + Blocked: {blocked}",
  migrateTencentRemappedScenes:
    "Applied --scene-map to {count} record(s).",
  migrateTencentScenesHeader: "Scenes (after mapping):",
  migrateTencentMappedTypes: "Mapped legacy types: {mappings}",
  migrateTencentBlockedHeader:
    "Blocked record IDs (never imported; content omitted for safety):",
  migrateTencentSameSourceTarget:
    "Refusing to migrate: target database ({path}) points to the same file as the source database. Choose a separate target path with --db or OWNBRAIN_DB_PATH.",
  exportUsage: [
    "Usage: ownbrain export --out <file.json> [--db <path> | --url <url> --token <token>] [--scene <scene>] [--lang <en|vi>]",
    "",
    "Exports memories from local SQLite or a remote OwnBrain server (HTTP/Workers D1) to a verified 0600 JSON file.",
    "You may set OWNBRAIN_TOKEN instead of passing --token on the command line.",
  ].join("\n"),
  exportMutuallyExclusiveTarget:
    "Specify either local --db or remote --url, not both.",
  exportSameAsSourceDb:
    "Refused: --out ({path}) points to the same file as the source SQLite database. Choose a different output path.",
  exportOutputExists:
    "Refused: output file already exists ({path}). Choose a new path to avoid overwriting an existing backup.",
  remoteTokenRequired:
    "Remote --url requires an admin token via --token or OWNBRAIN_TOKEN.",
  exportFailed: "Export failed: {detail}",
  exportVerifyFailed:
    "Exported file failed read-back integrity check: {detail}",
  exportComplete:
    "Export complete: {path} (total: {total}, active: {active}, superseded: {superseded}, snapshot_hash: {hash}).",
  exportCrossSceneLinkWarning:
    "Warning: {count} superseded_by link(s) point to memories outside this --scene export; full restore requires the target records to be present in the file.",
  exportPlaintextWarning:
    "SECURITY NOTICE: Export files contain plaintext memories. Keep 0600 permissions, encrypt off-site copies, and never commit them to git.",
  restoreUsage: [
    "Usage:",
    "  ownbrain restore <file.json> [--db <path> | --url <url> --token <token>] [--source-db <path> | --source-url <url> --source-token <token>] [--source-scene <scene>] [--batch-size <N>] [--max-batch-bytes <N>] [--standalone]",
    "  ownbrain restore status [--db <path> | --url <url> --token <token>]",
    "  ownbrain restore finalize [--standalone | --source-db <path> | --source-url <url> --source-token <token>] [--db <path> | --url <url> --token <token>]",
    "  ownbrain restore abort --confirm [--db <path> | --url <url> --token <token>]",
    "",
    "Restores a validated OwnBrain JSON export into an EMPTY target store B with atomic locking, chunk resume, and post-restore verification.",
    "Restore vs Merge: `ownbrain restore` requires an empty target store and supports large chunked files (locally verified up to 20,001 items on SQLite and local D1). For adding into a non-empty store, use Merge (`import_memory` / `/api/import`, capped at 20,000 items/call; MCP request transport cap is 2 MiB).",
    "Batch limits: default 1,000 items (--batch-size: 1-2,000) and 1,500,000 UTF-8 JSON bytes (--max-batch-bytes: 4,096-3,500,000 bytes; HTTP chunk cap 4 MiB).",
    "Tokens may be passed via OWNBRAIN_TOKEN (target B) and OWNBRAIN_SOURCE_TOKEN (source A). Source A is never modified or stopped; you decide when to retire A.",
    "Note: `--standalone` only confirms target B matches the export file (it does not verify source A).",
  ].join("\n"),
  restoreMutuallyExclusiveSource:
    "Specify either --source-db or --source-url, not both.",
  restoreSameSourceTarget:
    "Refused: target database ({path}) points to the same file as the source database. Choose a separate target path with --db or OWNBRAIN_DB_PATH.",
  restoreSourceTokenRequired:
    "--source-url requires a source admin token via --source-token or OWNBRAIN_SOURCE_TOKEN.",
  restoreFileNotFound: "Restore file not found: {path}",
  restoreInvalidJson: "Restore file is not valid JSON: {detail}",
  restorePrecheckFailedHeader:
    "Restore aborted BEFORE locking target — export file failed pre-check:",
  restoreStatusNone: "No active restore session on target store.",
  restoreStatusActive:
    "Active restore session {id}: batch {next}/{totalBatches} (total items: {totalItems}, batch_size: {batchSize}, max_batch_bytes: {maxBatchBytes}, require_source_check: {requireSourceCheck}, updated_at: {updatedAt}). Target is LOCKED for normal access.",
  restoreAbortNeedsConfirm:
    "Refused: pass --confirm to abort the active restore session and discard partial memories (device tokens are preserved).",
  restoreAborted:
    "Aborted restore session {id}. Partial restored memories were cleared, device tokens were preserved, and target is unlocked.",
  restoreVerifyMismatch:
    "Target verification failed while locked: {reasons}. Resume `ownbrain restore <file.json>` or run `ownbrain restore abort --confirm`.",
  restoreScopeFullStore: "full store",
  restoreScopeScene: 'scene "{scene}"',
  restoreCompleteSourceVerified:
    "Restore complete and target unlocked ({total} memories, snapshot_hash: {hash}). Target B matches export file, and source A ({scope}) was verified unchanged at {checkedAt}. Source A was not modified or stopped — you decide when to switch writers to B and retire A.",
  restoreCompleteStandalone:
    "Restore complete and target unlocked ({total} memories, snapshot_hash: {hash}). Target B matches export file only (standalone restore; source A was not verified and was not modified or stopped).",
  restoreLockedSourceChanged:
    "Target B matches export file, but target B remains LOCKED because source A changed after export (expected: {expected}, source actual: {actual}). To complete a clean cutover matching A: (1) pause writes to source A, (2) run `ownbrain restore abort --confirm` on target B, (3) export A to a NEW filename, and (4) re-run `ownbrain restore` with source verification before switching writers to B. OR run `ownbrain restore finalize --standalone` to unlock B accepting the file snapshot only (confirms B matches file, NOT latest A).",
  restoreLockedSourceUnreachable:
    "Target B matches export file, but target B remains LOCKED because source A could not be reached ({detail}). Retry `ownbrain restore finalize --source-...` once source A is reachable, run `ownbrain restore finalize --standalone` (confirms B matches file only, NOT source A), or run `ownbrain restore abort --confirm` on target B.",
  restoreLockedSourceRequired:
    "Target B matches export file, but target B remains LOCKED because this restore session requires source A verification. Pass `--source-db`/`--source-url` with `ownbrain restore finalize`, pass `--standalone` to explicitly unlock B matching the file only (without verifying source A), or run `ownbrain restore abort --confirm` on target B.",
  restoreFailed: "Restore failed: {detail}",
} as const;

export type MessageKey = keyof typeof en;
export type Messages = Record<MessageKey, string>;
