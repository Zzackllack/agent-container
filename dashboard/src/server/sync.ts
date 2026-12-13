import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { FileError, Files } from "./files.js";
import type { Settings } from "./config.js";
import type {
  SyncConfigInput,
  SyncDocumentKey,
  SyncFileInfo,
  SyncFileStatus,
  SyncInfo,
  SyncResolveAction,
} from "../shared/types.js";

// Pull-only sync of the global agent documents from a Git repository, fetched
// over the GitHub API using the workspace gh login token. The dashboard never
// writes the token anywhere, never returns it to the client, and only sends
// it to the API host that matches the repository host in hosts.yml.
const MAX_FILE_BYTES = 128 * 1024;
const MAX_TREE_BYTES = 2 * 1024 * 1024;
const MAX_HOSTS_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
const ALLOWED_INTERVALS = [0, 5, 10, 30, 60];

export class SyncError extends Error {
  constructor(
    public status: 400 | 409 | 422 | 500 | 502,
    message: string,
  ) {
    super(message);
  }
}

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

interface Mapping {
  key: SyncDocumentKey;
  label: string;
  candidates: string[];
  docIds: string[];
}

const MAPPINGS: Mapping[] = [
  {
    key: "codex:instructions",
    label: "Codex instructions",
    candidates: ["codex/AGENTS.md"],
    docIds: ["codex:instructions"],
  },
  {
    key: "codex:override",
    label: "Codex override",
    candidates: ["codex/AGENTS.override.md"],
    docIds: ["codex:override"],
  },
  {
    key: "opencode:instructions",
    label: "OpenCode instructions",
    candidates: ["opencode/AGENTS.md"],
    docIds: ["opencode:instructions"],
  },
  {
    key: "codex:config",
    label: "Codex configuration",
    candidates: ["codex/config.toml"],
    docIds: ["codex:config"],
  },
  {
    key: "opencode:config",
    label: "OpenCode configuration",
    candidates: ["opencode/opencode.jsonc", "opencode/opencode.json"],
    docIds: ["opencode:config:jsonc", "opencode:config:json"],
  },
];

interface StoredConfig {
  repoUrl: string;
  host: string;
  owner: string;
  repo: string;
  branch: string;
  intervalMinutes: number;
  enabled: boolean;
  files: Partial<Record<SyncDocumentKey, boolean>>;
  /**
   * Explicitly configured in-repository source paths. Sparse on purpose:
   * an absent key means "untouched default", which for the OpenCode
   * configuration still accepts either extension. Saving settings through
   * the UI stores every key, pinning paths exactly as shown.
   */
  paths: Partial<Record<SyncDocumentKey, string>>;
}

export function validateRemotePath(
  key: SyncDocumentKey,
  value: string,
  label: string,
): string {
  const path = value.trim();
  const fail = (why: string): never => {
    throw new SyncError(
      422,
      `Invalid repository path for ${label}: ${why} Use a relative path inside the repository, for example codex/AGENTS.md.`,
    );
  };
  if (!path) fail("the path is empty.");
  if (path.length > 300) fail("the path is too long.");
  if (path.startsWith("/")) fail("absolute paths are not accepted.");
  if (path.includes("\\")) fail("backslashes are not accepted; use forward slashes.");
  if (/[\0-\x1f\x7f]/.test(path)) fail("control characters are not accepted.");
  if (path.endsWith("/")) fail("the path must name a file, not a folder.");
  if (path.split("/").some((segment) => !segment || segment === "." || segment === ".."))
    fail("empty, “.” and “..” segments are not accepted.");
  if (key === "opencode:config" && !path.endsWith(".json") && !path.endsWith(".jsonc"))
    fail("the OpenCode configuration path must end in .json or .jsonc so the local target file is unambiguous.");
  return path;
}

function defaultPaths(): Record<SyncDocumentKey, string> {
  return Object.fromEntries(
    MAPPINGS.map((m) => [m.key, m.candidates[0]]),
  ) as Record<SyncDocumentKey, string>;
}

/** Configured paths overlaid on the defaults; used for display and comparisons. */
function effectivePaths(
  config: StoredConfig | null,
): Record<SyncDocumentKey, string> {
  return { ...defaultPaths(), ...config?.paths };
}

/**
 * The remote source(s) for one mapping under the current configuration.
 * An explicitly configured path is pinned as-is — including an explicit
 * opencode.jsonc, which then no longer falls back to opencode.json. Only a
 * config that predates per-file paths (no stored path at all) keeps the
 * either-extension behaviour for the OpenCode configuration.
 */
function resolvedCandidates(
  config: StoredConfig | null,
  mapping: Mapping,
): Array<{ candidate: string; docId: string }> {
  const custom = config?.paths?.[mapping.key];
  if (!custom) {
    return mapping.candidates.map((candidate, i) => ({
      candidate,
      docId: mapping.docIds[i],
    }));
  }
  const docId =
    mapping.key === "opencode:config"
      ? custom.endsWith(".jsonc")
        ? "opencode:config:jsonc"
        : "opencode:config:json"
      : mapping.docIds[0];
  return [{ candidate: custom, docId }];
}

interface FileState {
  key: SyncDocumentKey;
  remotePath: string;
  docId: string;
  remoteSha?: string;
  /** Local revision hash at the last successful sync; null until first sync. */
  baseLocalHash: string | null;
  status: SyncFileStatus;
  message?: string;
  lastCheckedAt?: string;
  lastAppliedAt?: string;
}

interface StoredState {
  version: 1;
  config: StoredConfig | null;
  files: Partial<Record<SyncDocumentKey, FileState>>;
  lastRun: SyncInfo["lastRun"];
}

export interface RepoRef {
  host: string;
  owner: string;
  repo: string;
}

function isBlockedHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local"))
    return true;
  const v4 = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  return h === "::1" || h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd");
}

export function parseRepoUrl(input: string): RepoRef {
  const fail = (why: string): never => {
    throw new SyncError(422, `Invalid repository URL: ${why}`);
  };
  const raw = input.trim();
  if (!raw || raw.length > 500) fail("empty or too long");
  let host = "";
  let pathPart = "";
  if (raw.startsWith("git@")) {
    const match = raw.match(/^git@([^:\s]+):([^\s]+)$/);
    if (!match) fail("expected git@host:owner/repo");
    host = match![1];
    pathPart = match![2];
  } else if (raw.startsWith("ssh://")) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      fail("not a valid URL");
    }
    if (url!.username !== "git" || url!.search || url!.hash)
      fail("expected ssh://git@host/owner/repo");
    host = url!.hostname;
    pathPart = url!.pathname.replace(/^\//, "");
  } else {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      fail("not a valid URL. Paste an https://github.com/owner/repo URL.");
    }
    if (url!.protocol !== "https:") fail("only https URLs are supported");
    if (url!.username || url!.password)
      fail("URLs with embedded credentials are not accepted; use the workspace gh login");
    if (url!.search || url!.hash) fail("query strings and fragments are not accepted");
    if (url!.port && url!.port !== "443") fail("custom ports are not accepted");
    host = url!.hostname;
    pathPart = url!.pathname.replace(/^\//, "");
  }
  host = host.toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(host) || host.includes("..") || host.startsWith(".") || host.startsWith("-"))
    fail("invalid host");
  if (isBlockedHost(host))
    fail("private or loopback hosts are not accepted");
  const clean = pathPart.replace(/\/$/, "").replace(/\.git$/, "");
  const segments = clean.split("/");
  if (segments.length !== 2 || segments.some((s) => !s))
    fail("expected exactly owner/repo");
  const [owner, repo] = segments;
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner))
    fail("invalid owner name");
  if (!/^[A-Za-z0-9._-]+$/.test(repo) || repo === "." || repo === "..")
    fail("invalid repository name");
  return { host, owner, repo };
}

export function validateBranch(branch: string): string {
  const b = branch.trim();
  if (
    !b ||
    b.length > 200 ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(b) ||
    b.includes("..") ||
    b.includes("//") ||
    b.endsWith("/") ||
    b.endsWith(".lock")
  ) {
    throw new SyncError(
      422,
      "Invalid branch name. Use a plain branch name such as main, without spaces or control characters.",
    );
  }
  return b;
}

export function apiBaseForHost(host: string): string {
  return host === "github.com" ? "https://api.github.com" : `https://${host}/api/v3`;
}

function unquote(value: string): string {
  const v = value.trim();
  if (
    (v.startsWith('"') && v.endsWith('"') && v.length >= 2) ||
    (v.startsWith("'") && v.endsWith("'") && v.length >= 2)
  )
    return v.slice(1, -1);
  return v;
}

/** Minimal hosts.yml reader for the host section gh writes. Keeps only user/token. */
export function parseHostsYml(
  text: string,
  host: string,
): { user?: string; token: string } | null {
  let current: string | null = null;
  let user: string | undefined;
  let token: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const hostMatch = line.match(/^([^\s#:][^:]*):\s*$/);
    if (hostMatch && !/^\s/.test(line)) {
      current = hostMatch[1].trim().toLowerCase();
      if (current === host.toLowerCase()) {
        user = undefined;
        token = undefined;
      }
      continue;
    }
    if (current !== host.toLowerCase()) continue;
    const entry = line.match(/^\s+([A-Za-z0-9_]+):\s*(.*)$/);
    if (!entry) continue;
    const value = unquote(entry[2]);
    if (entry[1] === "oauth_token") token = value;
    else if (entry[1] === "user") user = value;
  }
  return token ? { user, token } : null;
}

interface GhLogin {
  present: boolean;
  user?: string;
  token?: string;
  error?: string;
}

type FetchFn = typeof fetch;

export class SyncService {
  private statePromise: Promise<StoredState> | null = null;
  private loadError: string | null = null;
  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(
    private config: Settings,
    private files: Files,
    private fetchFn: FetchFn = fetch,
  ) {}

  private statePath(): string {
    return join(this.config.state, "sync.json");
  }

  private async load(): Promise<StoredState> {
    if (!this.statePromise) {
      this.statePromise = (async (): Promise<StoredState> => {
        try {
          const text = await readFile(this.statePath(), "utf8");
          const parsed = JSON.parse(text) as StoredState;
          if (parsed.version !== 1 || typeof parsed !== "object" || !parsed)
            throw new Error("unexpected version");
          const storedConfig = parsed.config ?? null;
          return {
            version: 1,
            // Keep paths sparse: configs saved before per-file paths existed
            // have no stored paths and keep untouched-default behaviour.
            config: storedConfig
              ? { ...storedConfig, paths: storedConfig.paths ?? {} }
              : null,
            files: parsed.files ?? {},
            lastRun: parsed.lastRun ?? null,
          };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return { version: 1, config: null, files: {}, lastRun: null };
          }
          this.loadError =
            "The saved sync settings are corrupt. Save the settings again to replace them; your documents were not changed by sync.";
          return { version: 1, config: null, files: {}, lastRun: null };
        }
      })();
    }
    return this.statePromise;
  }

  private async persist(state: StoredState): Promise<void> {
    const task = async () => {
      await mkdir(this.config.state, { recursive: true, mode: 0o700 });
      const pending = join(this.config.state, `.sync-${randomUUID()}`);
      try {
        await writeFile(pending, JSON.stringify(state), {
          flag: "wx",
          mode: 0o600,
        });
        await rename(pending, this.statePath());
      } finally {
        await unlink(pending).catch(() => {});
      }
    };
    this.writeChain = this.writeChain.catch(() => {}).then(task);
    await this.writeChain;
  }

  private async readGhLogin(host: string): Promise<GhLogin> {
    const dirConfig = join(this.config.home, ".config");
    const dirGh = join(dirConfig, "gh");
    const path = join(dirGh, "hosts.yml");
    for (const dir of [dirConfig, dirGh]) {
      try {
        const info = await lstat(dir);
        if (info.isSymbolicLink() || !info.isDirectory())
          return { present: false, error: "The gh configuration directory is linked or is not a directory." };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return { present: false };
        throw error;
      }
    }
    let handle;
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isFile())
        return { present: false, error: "The gh login file is linked or is not a regular file." };
      if (info.size > MAX_HOSTS_BYTES)
        return { present: false, error: "The gh login file is unexpectedly large." };
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const text = await handle.readFile("utf8");
      const entry = parseHostsYml(text, host);
      if (!entry) return { present: false };
      if (!/^[A-Za-z0-9_.\-]{10,500}$/.test(entry.token))
        return { present: false, error: "The gh login token in hosts.yml is malformed. Run gh auth login again in the workspace." };
      return { present: true, token: entry.token, user: entry.user };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return { present: false };
      return { present: false, error: "The gh login file could not be read. Check its permissions in the workspace home volume." };
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  private apiBase(config: StoredConfig): string {
    return this.config.syncApiBase ?? apiBaseForHost(config.host);
  }

  private async ghRequest(
    config: StoredConfig,
    suffix: string,
    token: string | undefined,
    accept: string,
  ): Promise<Response> {
    const url = `${this.apiBase(config)}${suffix}`;
    const headers: Record<string, string> = {
      Accept: accept,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "agent-container-dashboard-sync",
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    try {
      return await this.fetchFn(url, {
        headers,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        redirect: "error",
      });
    } catch (error) {
      const name = (error as Error).name;
      throw new SyncError(
        502,
        name === "TimeoutError" || name === "AbortError"
          ? `Could not reach the GitHub API at ${config.host} in time. Check the repository URL and your connection, then try Sync now again.`
          : `Could not reach the GitHub API at ${config.host}. Check the repository URL and your connection, then try Sync now again.`,
      );
    }
  }

  private async errorMessage(
    response: Response,
    config: StoredConfig,
    token: string | undefined,
  ): Promise<string> {
    let detail = "";
    try {
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength > 64 * 1024) throw new Error("oversized error body");
      const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (body && typeof body === "object" && "message" in body) {
        detail = String((body as { message: unknown }).message)
          .replace(/[^\x20-\x7e]/g, " ")
          .slice(0, 180)
          .trim();
        if (token) detail = detail.split(token).join("[redacted]");
      }
    } catch {
      detail = "";
    }
    const suffix = detail ? ` GitHub said: ${detail}` : "";
    if (response.status === 401)
      return `GitHub rejected the workspace gh login (401). Run gh auth login in the workspace terminal, then Sync now again.${suffix}`;
    if (response.status === 403) {
      const remaining = response.headers.get("x-ratelimit-remaining");
      const reset = response.headers.get("x-ratelimit-reset");
      if (remaining === "0" && reset) {
        const when = new Date(Number(reset) * 1000).toLocaleString();
        return `GitHub API rate limit reached; it resets at ${when}.${suffix}`;
      }
      return `GitHub denied access (403). Confirm the workspace gh login can read ${config.owner}/${config.repo}.${suffix}`;
    }
    if (response.status === 404)
      return `Repository, branch, or file not found on ${config.host} (404). For a private repository, confirm the workspace gh login has access to ${config.owner}/${config.repo} and that the branch name is correct.${suffix}`;
    if (response.status === 429)
      return `GitHub asked us to slow down (429). Wait a moment, then Sync now again.${suffix}`;
    return `GitHub API returned ${response.status} for ${config.host}.${suffix}`;
  }

  private async fetchTree(
    config: StoredConfig,
    token: string | undefined,
  ): Promise<Map<string, string>> {
    const suffix = `/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/git/trees/${encodeURIComponent(config.branch)}?recursive=1`;
    const response = await this.ghRequest(config, suffix, token, "application/vnd.github+json");
    if (!response.ok)
      throw new SyncError(502, await this.errorMessage(response, config, token));
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength > MAX_TREE_BYTES)
      throw new SyncError(502, "The repository tree is too large to sync safely. Narrow the branch or repository.");
    let data: unknown;
    try {
      data = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new SyncError(502, "GitHub returned an unreadable repository listing.");
    }
    const tree = (data as { tree?: unknown; truncated?: unknown });
    if (tree.truncated === true)
      throw new SyncError(502, "The repository listing was truncated by GitHub; sync was aborted so nothing was changed.");
    if (!Array.isArray(tree.tree))
      throw new SyncError(502, "GitHub returned an unexpected repository listing; nothing was changed.");
    const map = new Map<string, string>();
    for (const entry of tree.tree as Array<{ path?: unknown; type?: unknown; sha?: unknown }>) {
      if (entry?.type === "blob" && typeof entry.path === "string" && typeof entry.sha === "string")
        map.set(entry.path, entry.sha);
    }
    return map;
  }

  private async fetchRaw(
    config: StoredConfig,
    token: string | undefined,
    remotePath: string,
  ): Promise<string> {
    const encoded = remotePath.split("/").map(encodeURIComponent).join("/");
    const suffix = `/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/contents/${encoded}?ref=${encodeURIComponent(config.branch)}`;
    const response = await this.ghRequest(config, suffix, token, "application/vnd.github.raw");
    if (!response.ok)
      throw new SyncError(502, await this.errorMessage(response, config, token));
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength > MAX_FILE_BYTES)
      throw new SyncError(422, `${remotePath} exceeds the 128 KiB dashboard limit and was not applied.`);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new SyncError(422, `${remotePath} is not valid UTF-8 text and was not applied.`);
    }
    if (text.includes("\0"))
      throw new SyncError(422, `${remotePath} contains binary content and was not applied.`);
    return text;
  }

  async getStatus(): Promise<SyncInfo> {
    const state = await this.load();
    const config = state.config;
    let ghLogin: SyncInfo["ghLogin"] = {
      present: false,
      host: config?.host ?? null,
    };
    if (config) {
      const login: GhLogin = await this.readGhLogin(config.host).catch(() => ({
        present: false,
        error: "The gh login file could not be read.",
      }));
      ghLogin = {
        present: login.present,
        user: login.user,
        host: config.host,
        error: login.error,
      };
    }
    const files: SyncFileInfo[] = MAPPINGS.map((mapping) => {
      const stored = state.files[mapping.key];
      const enabled = config ? (config.files[mapping.key] ?? true) : true;
      let status: SyncFileStatus;
      if (!config) status = "not-configured";
      else if (!enabled) status = "disabled";
      else status = stored?.status ?? "pending";
      const resolved = resolvedCandidates(config, mapping);
      return {
        key: mapping.key,
        label: mapping.label,
        remotePath: stored?.remotePath ?? resolved[0].candidate,
        docId: stored?.docId ?? resolved[0].docId,
        enabled,
        status,
        remoteSha: stored?.remoteSha?.slice(0, 12),
        lastCheckedAt: stored?.lastCheckedAt,
        lastAppliedAt: stored?.lastAppliedAt,
        message: stored?.message,
      };
    });
    return {
      configured: !!config,
      enabled: config?.enabled ?? false,
      repoUrl: config?.repoUrl ?? null,
      host: config?.host ?? null,
      owner: config?.owner ?? null,
      repo: config?.repo ?? null,
      branch: config?.branch ?? "main",
      intervalMinutes: config?.intervalMinutes ?? 10,
      paths: config ? { ...defaultPaths(), ...config.paths } : defaultPaths(),
      ghLogin,
      running: this.running,
      lastRun: this.loadError && !state.lastRun
        ? { startedAt: "", finishedAt: "", ok: false, message: this.loadError }
        : state.lastRun,
      files,
    };
  }

  async saveSettings(input: SyncConfigInput): Promise<SyncInfo> {
    if (this.running)
      throw new SyncError(409, "A sync is running. Wait for it to finish before changing settings.");
    if (!ALLOWED_INTERVALS.includes(input.intervalMinutes))
      throw new SyncError(422, "Interval must be Manual, 5, 10, 30, or 60 minutes.");
    const ref = parseRepoUrl(input.repoUrl);
    // Arbitrary hosts would turn the dashboard into an SSRF oracle with the
    // operator's browser session. github.com is safe to reach anonymously;
    // any other host must be one the workspace gh login already trusts.
    if (ref.host !== "github.com" && !this.config.syncApiBase) {
      const login = await this.readGhLogin(ref.host).catch(() => ({ present: false }) as GhLogin);
      if (!login.present)
        throw new SyncError(
          422,
          `No workspace gh login was found for ${ref.host}. Run gh auth login --hostname ${ref.host} in the workspace terminal first, then save again.`,
        );
    }
    const branch = validateBranch(input.branch || "main");
    const repoUrl = `https://${ref.host}/${ref.owner}/${ref.repo}`;
    const state = await this.load();
    const paths = Object.fromEntries(
      MAPPINGS.map((m) => [
        m.key,
        validateRemotePath(
          m.key,
          input.paths?.[m.key] ?? state.config?.paths?.[m.key] ?? m.candidates[0],
          m.label,
        ),
      ]),
    ) as Record<SyncDocumentKey, string>;
    const previous = state.config;
    const sameRepo =
      previous?.host === ref.host &&
      previous?.owner === ref.owner &&
      previous?.repo === ref.repo &&
      previous?.branch === branch;
    // A repointed path invalidates that file's stored state: its remotePath,
    // SHA and local baseline describe the old source. Keeping them would let
    // the next sync fast-forward over a file the user chose to keep local
    // under the new source. Paths are compared effectively (defaults filled
    // in), so switching opencode.jsonc <-> opencode.json also resets.
    const previousPaths = effectivePaths(previous);
    const retainedFiles = sameRepo
      ? (Object.fromEntries(
          Object.entries(structuredClone(state.files)).filter(
            ([key]) =>
              paths[key as SyncDocumentKey] ===
              previousPaths[key as SyncDocumentKey],
          ),
        ) as typeof state.files)
      : {};
    const next: StoredState = {
      version: 1,
      config: {
        repoUrl,
        host: ref.host,
        owner: ref.owner,
        repo: ref.repo,
        branch,
        intervalMinutes: input.intervalMinutes,
        enabled: input.enabled,
        files: Object.fromEntries(
          MAPPINGS.map((m) => [m.key, input.files[m.key] ?? true]),
        ),
        paths,
      },
      files: retainedFiles,
      lastRun: state.lastRun,
    };
    await this.persist(next);
    this.statePromise = Promise.resolve(next);
    this.loadError = null;
    this.schedule();
    return this.getStatus();
  }

  private setFile(
    state: StoredState,
    patch: Partial<FileState> & Pick<FileState, "key" | "remotePath" | "docId">,
  ): FileState {
    const current = state.files[patch.key];
    const next: FileState = {
      baseLocalHash: current?.baseLocalHash ?? null,
      status: "pending",
      ...current,
      ...patch,
    };
    state.files[patch.key] = next;
    return next;
  }

  private async syncOne(
    state: StoredState,
    config: StoredConfig,
    mapping: Mapping,
    tree: Map<string, string>,
    token: string | undefined,
  ): Promise<void> {
    const enabled = config.files[mapping.key] ?? true;
    const checkedAt = new Date().toISOString();
    const sources = resolvedCandidates(config, mapping);
    if (!enabled) {
      this.setFile(state, {
        key: mapping.key,
        remotePath: state.files[mapping.key]?.remotePath ?? sources[0].candidate,
        docId: state.files[mapping.key]?.docId ?? sources[0].docId,
        status: "disabled",
        message: "Sync is off for this file.",
        lastCheckedAt: checkedAt,
      });
      return;
    }
    const present = sources
      .map((source) => ({ candidate: source.candidate, docId: source.docId, sha: tree.get(source.candidate) }))
      .filter((entry) => entry.sha !== undefined);
    const previous = state.files[mapping.key];
    if (present.length === 0) {
      this.setFile(state, {
        key: mapping.key,
        remotePath: previous?.remotePath ?? sources[0].candidate,
        docId: previous?.docId ?? sources[0].docId,
        status: "remote-missing",
        message: `${sources[0].candidate} is not in ${config.owner}/${config.repo} (${config.branch}). Any local file was kept unchanged.`,
        lastCheckedAt: checkedAt,
      });
      return;
    }
    if (present.length > 1) {
      this.setFile(state, {
        key: mapping.key,
        remotePath: present[0].candidate,
        docId: present[0].docId,
        status: "error",
        message: "Both opencode.json and opencode.jsonc exist in the repository. Keep only one so the target file is unambiguous; nothing was changed.",
        lastCheckedAt: checkedAt,
      });
      return;
    }
    const remote = present[0];
    const remoteSha = remote.sha!;
    try {
      const local = await this.files.read(remote.docId);
      if (!local.writable)
        throw new SyncError(422, local.reason ?? "The local file is read-only or linked and cannot be replaced by sync.");
      const prev = state.files[mapping.key];
      const remoteUnchanged = prev?.remoteSha === remoteSha && prev?.remotePath === remote.candidate;
      if (remoteUnchanged) {
        if (prev && local.revision === prev.baseLocalHash) {
          this.setFile(state, {
            key: mapping.key, remotePath: remote.candidate, docId: remote.docId,
            remoteSha, status: prev.status === "conflict" ? "conflict" : "synced",
            message: prev.status === "conflict" ? prev.message : "Up to date.",
            lastCheckedAt: checkedAt,
          });
          return;
        }
        if (prev) {
          this.setFile(state, {
            key: mapping.key, remotePath: remote.candidate, docId: remote.docId,
            remoteSha, status: "conflict",
            message: "This file was edited locally since the last sync while the repository copy did not change. Review it, then choose Keep local or Overwrite with remote.",
            lastCheckedAt: checkedAt,
          });
          return;
        }
      }
      const content = await this.fetchRaw(config, token, remote.candidate);
      const remoteRevision = digest(content);
      const base = previous?.baseLocalHash ?? null;
      if (local.exists && local.revision === remoteRevision) {
        this.setFile(state, {
          key: mapping.key, remotePath: remote.candidate, docId: remote.docId,
          remoteSha, baseLocalHash: remoteRevision, status: "synced",
          message: "Local file already matches the repository.",
          lastCheckedAt: checkedAt,
        });
        return;
      }
      if (!local.exists) {
        await this.files.save(remote.docId, content, null);
        this.setFile(state, {
          key: mapping.key, remotePath: remote.candidate, docId: remote.docId,
          remoteSha, baseLocalHash: remoteRevision, status: "synced",
          message: "Created from the repository.",
          lastCheckedAt: checkedAt, lastAppliedAt: checkedAt,
        });
        return;
      }
      if (previous && local.revision === base && !remoteUnchanged) {
        await this.files.save(remote.docId, content, local.revision);
        this.setFile(state, {
          key: mapping.key, remotePath: remote.candidate, docId: remote.docId,
          remoteSha, baseLocalHash: remoteRevision, status: "synced",
          message: "Updated from the repository.",
          lastCheckedAt: checkedAt, lastAppliedAt: checkedAt,
        });
        return;
      }
      // Local has diverged (or this is the first sync against a differing file).
      this.setFile(state, {
        key: mapping.key, remotePath: remote.candidate, docId: remote.docId,
        remoteSha, status: "conflict",
        message: previous
          ? "This file changed both locally and in the repository since the last sync. Choose Keep local or Overwrite with remote."
          : "First sync: the local file differs from the repository. Choose Keep local to adopt it as the baseline, or Overwrite with remote to replace it (a backup is kept).",
        lastCheckedAt: checkedAt,
      });
    } catch (error) {
      if (error instanceof SyncError) {
        this.setFile(state, {
          key: mapping.key, remotePath: previous?.remotePath ?? remote.candidate,
          docId: previous?.docId ?? remote.docId,
          remoteSha: previous?.remoteSha, status: "error", message: error.message,
          lastCheckedAt: checkedAt,
        });
        return;
      }
      if (error instanceof FileError) {
        this.setFile(state, {
          key: mapping.key, remotePath: previous?.remotePath ?? remote.candidate,
          docId: previous?.docId ?? remote.docId,
          remoteSha: previous?.remoteSha,
          status: error.status === 409 ? "conflict" : "error",
          message: error.status === 409
            ? `${error.message} Sync paused this file; reload it in the editor, then Sync now again.`
            : error.message,
          lastCheckedAt: checkedAt,
        });
        return;
      }
      throw error;
    }
  }

  async runOnce(): Promise<SyncInfo> {
    if (this.running)
      throw new SyncError(409, "A sync is already running. Wait for it to finish, then try again.");
    const state = await this.load();
    if (this.loadError) throw new SyncError(500, this.loadError);
    const config = state.config;
    if (!config)
      throw new SyncError(422, "No sync repository is configured yet. Enter a repository URL and save the settings first.");
    this.running = true;
    const startedAt = new Date().toISOString();
    try {
      const login = await this.readGhLogin(config.host);
      if (login.error)
        throw new SyncError(500, `${login.error} Sync was aborted; nothing was changed.`);
      const tree = await this.fetchTree(config, login.token);
      for (const mapping of MAPPINGS) {
        await this.syncOne(state, config, mapping, tree, login.token);
      }
      const problems = MAPPINGS
        .map((m) => state.files[m.key])
        .filter((f) => f && (f.status === "error" || f.status === "conflict"));
      const finishedAt = new Date().toISOString();
      state.lastRun = {
        startedAt,
        finishedAt,
        ok: problems.length === 0,
        message: problems.length
          ? `${problems.length} file${problems.length === 1 ? "" : "s"} need attention. See the file list below.`
          : login.present
            ? "Sync finished with no problems."
            : "Sync finished with no problems. Note: no workspace gh login was found, so this used anonymous access (public repositories only).",
      };
      await this.persist(state);
      this.statePromise = Promise.resolve(state);
    } catch (error) {
      const finishedAt = new Date().toISOString();
      const message =
        error instanceof SyncError
          ? error.message
          : "Sync failed unexpectedly. Check the repository settings and try Sync now again; files already updated in this run keep their backups in Version history.";
      if (!(error instanceof SyncError))
        console.error("Dashboard sync failed:", (error as Error).name);
      state.lastRun = { startedAt, finishedAt, ok: false, message };
      await this.persist(state).catch(() => {});
      this.statePromise = Promise.resolve(state);
    } finally {
      this.running = false;
    }
    return this.getStatus();
  }

  async resolve(key: SyncDocumentKey, action: SyncResolveAction): Promise<SyncInfo> {
    if (this.running)
      throw new SyncError(409, "A sync is running. Wait for it to finish, then resolve the conflict.");
    const state = await this.load();
    if (this.loadError) throw new SyncError(500, this.loadError);
    const config = state.config;
    if (!config) throw new SyncError(422, "No sync repository is configured yet.");
    const mapping = MAPPINGS.find((m) => m.key === key);
    if (!mapping) throw new SyncError(422, "Unknown sync file.");
    const stored = state.files[key];
    const now = new Date().toISOString();
    const sources = resolvedCandidates(config, mapping);
    if (action === "keep-local") {
      const docId = stored?.docId ?? sources[0].docId;
      const local = await this.files.read(docId).catch((e: unknown) => {
        if (e instanceof FileError) throw new SyncError(e.status === 404 ? 422 : 500, e.message);
        throw e;
      });
      if (!local.exists)
        throw new SyncError(422, "There is no local file to keep. Use Overwrite with remote, or create the file in the editor first.");
      this.setFile(state, {
        key, remotePath: stored?.remotePath ?? sources[0].candidate, docId,
        remoteSha: stored?.remoteSha, baseLocalHash: local.revision, status: "synced",
        message: "Keeping the local version as the new baseline. Future repository changes will replace it.",
        lastCheckedAt: now,
      });
      await this.persist(state);
      this.statePromise = Promise.resolve(state);
      return this.getStatus();
    }
    // overwrite
    const login = await this.readGhLogin(config.host);
    const tree = await this.fetchTree(config, login.token);
    const present = sources
      .map((source) => ({ candidate: source.candidate, docId: source.docId, sha: tree.get(source.candidate) }))
      .filter((e) => e.sha !== undefined);
    if (present.length !== 1)
      throw new SyncError(422, present.length === 0
        ? "The file is not present in the repository on this branch, so there is nothing to overwrite with."
        : "Both opencode.json and opencode.jsonc exist in the repository. Keep only one, then try again.");
    const remote = present[0];
    const content = await this.fetchRaw(config, login.token, remote.candidate);
    const local = await this.files.read(remote.docId);
    try {
      await this.files.save(remote.docId, content, local.revision);
    } catch (error) {
      if (error instanceof FileError && error.status === 409)
        throw new SyncError(422, "The local OpenCode configuration uses the other filename (opencode.json vs opencode.jsonc). Rename or remove the existing local file in the editor/home volume, then overwrite again. Nothing was changed.");
      if (error instanceof FileError)
        throw new SyncError(422, error.message);
      throw error;
    }
    this.setFile(state, {
      key, remotePath: remote.candidate, docId: remote.docId, remoteSha: remote.sha,
      baseLocalHash: digest(content), status: "synced",
      message: "Overwritten with the repository version. The previous local file is in Version history.",
      lastCheckedAt: now, lastAppliedAt: now,
    });
    await this.persist(state);
    this.statePromise = Promise.resolve(state);
    return this.getStatus();
  }

  startPolling(): void {
    this.schedule(true);
  }

  stopPolling(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(initial = false): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    void this.load()
      .then(async (state) => {
        const config = state.config;
        if (!config?.enabled || !config.intervalMinutes) return;
        const delay = initial
          ? Math.min(10_000, config.intervalMinutes * 60_000)
          : config.intervalMinutes * 60_000;
        this.timer = setTimeout(() => {
          this.timer = null;
          void this.runOnce()
            .catch(() => {})
            .finally(() => this.schedule());
        }, delay);
        this.timer.unref?.();
      })
      .catch(() => {});
  }
}
