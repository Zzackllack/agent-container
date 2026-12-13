export type Format = "markdown" | "jsonc" | "toml";
export interface DocumentInfo {
  id: string;
  label: string;
  path: string;
  kind: "instructions" | "config";
  format: Format;
  scope: "global" | "project";
  agents: string[];
  exists: boolean;
  writable: boolean;
  source: "local" | "linked";
  reason?: string;
  linkTarget?: string;
}
export interface Document extends DocumentInfo {
  content: string;
  revision: string | null;
}
export type WarningLevel = "info" | "warning";
export interface InventoryWarning {
  /** Stable identifier; one entry exists per reason, never per folder. */
  code: "scan-depth" | "scan-limit" | "scan-permission";
  level: WarningLevel;
  message: string;
  /** Affected folders, collapsed behind a disclosure in the dashboard. */
  details?: string[];
  /** Folders left out of `details` because the list was capped. */
  hidden?: number;
}
export interface Inventory {
  documents: DocumentInfo[];
  warnings: InventoryWarning[];
}
export interface HistoryEntry {
  id: string;
  savedAt: string;
  bytes: number;
}
/** Where a pinned tool belongs on the overview board. */
export type ToolCategory = "agent" | "runtime" | "platform";

export interface ToolVersion {
  name: string;
  version: string;
}

export interface ImageTool {
  /** Brand id used by the client (`node`, `cloudflared`, …). */
  id: string;
  name: string;
  detail: string;
  category: ToolCategory;
  version: string;
  /** Secondary versions shipped alongside the main tool (pnpm, Compose, …). */
  extras?: ToolVersion[];
  note?: string;
}

export interface UtilityGroup {
  group: string;
  items: string[];
}

export interface Overview {
  t3: { reachable: boolean; version?: string; url: string };
  tools: ImageTool[];
  utilities: UtilityGroup[];
  home: string;
  workspace: string;
}

/** Logical global documents that can be pulled from the sync repository. */
export type SyncDocumentKey =
  | "codex:instructions"
  | "codex:override"
  | "opencode:instructions"
  | "codex:config"
  | "opencode:config";

export type SyncFileStatus =
  | "synced"
  | "pending"
  | "conflict"
  | "remote-missing"
  | "error"
  | "disabled"
  | "not-configured";

export interface SyncConfigInput {
  repoUrl: string;
  branch: string;
  intervalMinutes: number;
  enabled: boolean;
  files: Partial<Record<SyncDocumentKey, boolean>>;
  /** In-repository source path per document; omitted keys use the defaults. */
  paths?: Partial<Record<SyncDocumentKey, string>>;
}

export interface SyncFileInfo {
  key: SyncDocumentKey;
  label: string;
  remotePath: string | null;
  docId: string | null;
  enabled: boolean;
  status: SyncFileStatus;
  /** Shortened blob SHA of the remote content last seen; never a credential. */
  remoteSha?: string;
  lastCheckedAt?: string;
  lastAppliedAt?: string;
  message?: string;
}

export interface SyncInfo {
  configured: boolean;
  enabled: boolean;
  repoUrl: string | null;
  host: string | null;
  owner: string | null;
  repo: string | null;
  branch: string;
  intervalMinutes: number;
  /** Effective in-repository source path per document (configured or default). */
  paths: Record<SyncDocumentKey, string>;
  /** Whether a workspace gh login token was found for this host. The token itself is never exposed. */
  ghLogin: { present: boolean; user?: string; host: string | null; error?: string };
  running: boolean;
  lastRun: { startedAt: string; finishedAt: string; ok: boolean; message: string } | null;
  files: SyncFileInfo[];
}

export type SyncResolveAction = "overwrite" | "keep-local";
