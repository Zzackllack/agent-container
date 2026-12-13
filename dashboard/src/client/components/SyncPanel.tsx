import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Check,
  CloudDownload,
  KeyRound,
  Loader2,
  RefreshCw,
  Save,
} from "lucide-react";
import { api } from "../api";
import { Modal } from "./Dialog";
import type {
  SyncDocumentKey,
  SyncFileInfo,
  SyncInfo,
  SyncResolveAction,
} from "../../shared/types";

const STATUS_LABEL: Record<SyncFileInfo["status"], string> = {
  synced: "Synced",
  pending: "Not checked yet",
  conflict: "Conflict — needs you",
  "remote-missing": "Not in repository",
  error: "Error",
  disabled: "Sync off",
  "not-configured": "Not configured",
};

function formatTime(value?: string): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}

export function SyncPanel({ refresh }: { refresh: () => void }) {
  const [info, setInfo] = useState<SyncInfo | null>(null);
  const [repoUrl, setRepoUrl] = useState("");
  const [branch, setBranch] = useState("main");
  const [interval, setInterval] = useState(10);
  const [enabled, setEnabled] = useState(true);
  const [fileToggles, setFileToggles] = useState<
    Partial<Record<SyncDocumentKey, boolean>>
  >({});
  const [paths, setPaths] = useState<Partial<Record<SyncDocumentKey, string>>>(
    {},
  );
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<"save" | "run" | SyncResolveAction | null>(
    null,
  );
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmResolve, setConfirmResolve] = useState<{
    key: SyncDocumentKey;
    action: SyncResolveAction;
    label: string;
  } | null>(null);

  const applyInfo = useCallback((next: SyncInfo) => {
    setInfo(next);
    setRepoUrl(
      next.configured && next.repoUrl
        ? next.repoUrl
        : "",
    );
    setBranch(next.branch || "main");
    setInterval(next.intervalMinutes);
    setEnabled(next.enabled || !next.configured);
    setFileToggles(
      Object.fromEntries(next.files.map((f) => [f.key, f.enabled])),
    );
    setPaths({ ...next.paths });
  }, []);

  const load = useCallback(async () => {
    setError("");
    try {
      applyInfo(await api<SyncInfo>("sync"));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [applyInfo]);

  useEffect(() => {
    void load();
  }, [load]);

  async function saveSettings() {
    if (!repoUrl.trim()) {
      setError("Enter a repository URL first, for example https://github.com/you/agent-config.");
      return;
    }
    if (!branch.trim()) {
      setError("Enter a branch name, for example main.");
      return;
    }
    setBusy("save");
    setError("");
    setNotice("");
    try {
      const next = await api<SyncInfo>("sync", {
        method: "PUT",
        body: {
          repoUrl: repoUrl.trim(),
          branch: branch.trim(),
          intervalMinutes: interval,
          enabled,
          files: fileToggles,
          paths,
        },
      });
      applyInfo(next);
      setNotice(
        enabled && interval > 0
          ? `Settings saved. The dashboard will check the repository every ${interval} minutes. Use Sync now to check immediately.`
          : "Settings saved. Automatic checking is off — use Sync now whenever you want to pull.",
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function syncNow() {
    setBusy("run");
    setError("");
    setNotice("");
    try {
      const next = await api<SyncInfo>("sync/run", {
        method: "POST",
        body: {},
      });
      applyInfo(next);
      refresh();
      if (next.lastRun && !next.lastRun.ok) {
        setError(next.lastRun.message);
      } else {
        setNotice(
          next.lastRun?.message ??
            "Sync finished. Start a fresh agent session to pick up changed instructions.",
        );
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function resolve() {
    if (!confirmResolve) return;
    const { key, action } = confirmResolve;
    setBusy(action);
    setError("");
    setNotice("");
    try {
      const next = await api<SyncInfo>("sync/resolve", {
        method: "POST",
        body: { key, action },
      });
      applyInfo(next);
      refresh();
      setConfirmResolve(null);
      setNotice(
        action === "overwrite"
          ? "Replaced with the repository version. The previous local file is available under Version history in the editor."
          : "Kept the local version as the new baseline. Future repository changes will replace it.",
      );
    } catch (err) {
      setError((err as Error).message);
      setConfirmResolve(null);
    } finally {
      setBusy(null);
    }
  }

  if (loading)
    return (
      <div className="loading" role="status">
        <Loader2 size={16} className="spin" /> Loading sync settings…
      </div>
    );

  const running = busy !== null || info?.running;
  const lastRun = info?.lastRun && info.lastRun.startedAt ? info.lastRun : null;

  return (
    <div className="sync-page">
      <header className="page-header">
        <div>
          <h1>Repository sync</h1>
          <p>
            Pull your global agent instructions and configuration from a Git
            repository into this workspace. The repository is the source of
            truth; local edits that collide with it pause sync instead of
            being overwritten.
          </p>
        </div>
        <span className="file-count">
          {info?.configured
            ? enabled && interval > 0
              ? `Every ${interval} min`
              : "Manual only"
            : "Not set up"}
        </span>
      </header>

      {error ? (
        <div className="notice error" role="alert">
          <AlertTriangle size={15} />
          <span>{error}</span>
          <button className="text-button" onClick={() => void load()}>
            Retry
          </button>
        </div>
      ) : null}
      {notice ? (
        <div className="notice success" role="status">
          <Check size={15} />
          {notice}
        </div>
      ) : null}
      {lastRun && !error && !notice ? (
        <div
          className={`notice ${lastRun.ok ? "success" : "error"}`}
          role={lastRun.ok ? "status" : "alert"}
        >
          {lastRun.ok ? <Check size={15} /> : <AlertTriangle size={15} />}
          <span>
            {lastRun.message}
            {formatTime(lastRun.finishedAt)
              ? ` (${formatTime(lastRun.finishedAt)})`
              : ""}
          </span>
        </div>
      ) : null}

      <section className="card sync-card" aria-label="GitHub login">
        <div className="card-heading">
          <div>
            <h2>
              <KeyRound size={15} /> Workspace GitHub login
            </h2>
            <p className="card-subtitle">
              Sync reuses the login from <code>gh auth login</code> in the
              workspace terminal. The token stays on this server: it is never
              shown here, logged, or sent anywhere except that host&apos;s
              GitHub API.
            </p>
          </div>
          <span
            className={`badge ${info?.ghLogin.present ? "blue" : "locked"}`}
          >
            {info?.ghLogin.present
              ? `Ready${info.ghLogin.user ? ` — ${info.ghLogin.user}` : ""}`
              : "No login found"}
          </span>
        </div>
        {info?.ghLogin.error ? (
          <p className="sync-hint error-text" role="alert">
            {info.ghLogin.error}
          </p>
        ) : info?.ghLogin.present ? (
          <p className="sync-hint">
            Connected for host <code>{info.ghLogin.host}</code>. Private
            repositories work as long as that account can read the repository.
          </p>
        ) : (
          <p className="sync-hint">
            No usable <code>gh</code> login for{" "}
            <code>{info?.host ?? "github.com"}</code> was found in the shared
            home volume. In a workspace terminal run:{" "}
            <code>gh auth login --hostname github.com --git-protocol https --web</code>
            . Public repositories can still sync anonymously, with lower rate
            limits.
          </p>
        )}
      </section>

      <section className="card sync-card" aria-label="Sync settings">
        <div className="card-heading">
          <div>
            <h2>Repository</h2>
            <p className="card-subtitle">
              Use a small repository just for these files. The default source
              paths are <code>codex/AGENTS.md</code>,{" "}
              <code>codex/config.toml</code>, <code>opencode/AGENTS.md</code>,
              and <code>opencode/opencode.jsonc</code> — each file&apos;s path
              can be changed in the Files list below. Workspace and project
              files in this workspace are never synced.
            </p>
          </div>
        </div>
        <form
          className="sync-form"
          onSubmit={(event) => {
            event.preventDefault();
            void saveSettings();
          }}
        >
          <label className="sync-field">
            <span>Repository URL</span>
            <input
              value={repoUrl}
              onChange={(e) => setRepoUrl(e.target.value)}
              placeholder="https://github.com/you/agent-config"
              disabled={!!running}
              aria-describedby="repo-hint"
            />
            <small id="repo-hint">
              Private repositories are fine — access comes from the workspace{" "}
              <code>gh</code> login above. Do not paste tokens into this URL.
            </small>
          </label>
          <div className="sync-row">
            <label className="sync-field">
              <span>Branch</span>
              <input
                value={branch}
                onChange={(e) => setBranch(e.target.value)}
                disabled={!!running}
              />
            </label>
            <label className="sync-field">
              <span>Check every</span>
              <select
                value={interval}
                onChange={(e) => setInterval(Number(e.target.value))}
                disabled={!!running}
              >
                <option value={0}>Manual only</option>
                <option value={5}>5 minutes</option>
                <option value={10}>10 minutes</option>
                <option value={30}>30 minutes</option>
                <option value={60}>60 minutes</option>
              </select>
            </label>
            <label className="sync-check">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
                disabled={!!running}
              />
              <span>Automatic checking on</span>
            </label>
          </div>
          <div className="sync-actions">
            <button
              type="submit"
              className="button secondary"
              disabled={!!running || busy === "save"}
            >
              <Save size={14} /> {busy === "save" ? "Saving…" : "Save settings"}
            </button>
            <button
              type="button"
              className="button primary"
              onClick={() => void syncNow()}
              disabled={!!running || !info?.configured}
              title={
                info?.configured
                  ? "Pull from the repository now"
                  : "Save a repository first, then sync"
              }
            >
              {busy === "run" ? (
                <Loader2 size={14} className="spin" />
              ) : (
                <RefreshCw size={14} />
              )}{" "}
              {busy === "run" ? "Syncing…" : "Sync now"}
            </button>
          </div>
          {!info?.configured ? (
            <p className="sync-hint">
              Nothing is synced yet. Save a repository, then press Sync now.
              If a local file already differs from the repository, sync pauses
              it as a conflict for your decision instead of overwriting it.
            </p>
          ) : null}
        </form>
      </section>

      <section className="card sync-card" aria-label="Synced files">
        <div className="card-heading">
          <div>
            <h2>Files</h2>
            <p className="card-subtitle">
              Tick a file to include it in the next sync, then remove the tick
              and save settings to stop pulling it (the local copy is kept).
              The path under each file is where sync reads it from in the
              repository — change it if your layout differs, then save
              settings. Configuration files can contain secrets — only sync
              them if this repository is private and you accept that risk.
            </p>
          </div>
          <span className="badge">
            <CloudDownload size={12} /> Pull only
          </span>
        </div>
        <ul className="sync-files">
          {(info?.files ?? []).map((file) => (
            <li key={file.key} className="sync-file">
              <label className="sync-file-check">
                <input
                  type="checkbox"
                  checked={fileToggles[file.key] ?? file.enabled}
                  disabled={!!running}
                  onChange={(e) =>
                    setFileToggles((prev) => ({
                      ...prev,
                      [file.key]: e.target.checked,
                    }))
                  }
                  aria-label={`Sync ${file.label}`}
                />
                <span>
                  <strong>{file.label}</strong>
                  <small>
                    <code>{file.remotePath}</code>
                    {file.remoteSha ? ` · rev ${file.remoteSha}` : ""}
                    {formatTime(file.lastCheckedAt)
                      ? ` · checked ${formatTime(file.lastCheckedAt)}`
                      : ""}
                  </small>
                </span>
              </label>
              <span
                className={`badge sync-status-${file.status}`}
                aria-label={`Status: ${STATUS_LABEL[file.status]}`}
              >
                {STATUS_LABEL[file.status]}
              </span>
              {file.status === "conflict" ? (
                <span className="sync-file-actions">
                  <button
                    className="button secondary small"
                    disabled={!!running}
                    onClick={() =>
                      setConfirmResolve({
                        key: file.key,
                        action: "keep-local",
                        label: file.label,
                      })
                    }
                  >
                    Keep local
                  </button>
                  <button
                    className="button primary small"
                    disabled={!!running}
                    onClick={() =>
                      setConfirmResolve({
                        key: file.key,
                        action: "overwrite",
                        label: file.label,
                      })
                    }
                  >
                    Overwrite with remote
                  </button>
                </span>
              ) : null}
              <label className="sync-path">
                <span className="sr-only">
                  Repository path for {file.label}
                </span>
                <input
                  value={paths[file.key] ?? file.remotePath ?? ""}
                  disabled={!!running}
                  spellCheck={false}
                  onChange={(e) =>
                    setPaths((prev) => ({ ...prev, [file.key]: e.target.value }))
                  }
                />
              </label>
              {file.message ? (
                <p className="sync-file-message">{file.message}</p>
              ) : null}
            </li>
          ))}
        </ul>
        <p className="section-note">
          Changed instructions apply to fresh agent sessions. Configuration
          changes may require restarting the affected provider or workspace.
          Replaced files are backed up under Version history in the editor.
        </p>
      </section>

      <Modal
        open={confirmResolve !== null}
        onOpenChange={(value) => {
          if (!value && busy === null) setConfirmResolve(null);
        }}
        title={
          confirmResolve?.action === "overwrite"
            ? "Overwrite the local file?"
            : "Keep the local file?"
        }
        description={
          confirmResolve?.action === "overwrite"
            ? `The local copy of ${confirmResolve?.label ?? "this file"} will be replaced with the repository version. The current local file is kept in Version history.`
            : `The local copy of ${confirmResolve?.label ?? "this file"} becomes the baseline, so no pull happens until the repository version changes again. Future repository changes will then replace it.`
        }
      >
        <div className="dialog-actions">
          <button
            className="button secondary"
            onClick={() => setConfirmResolve(null)}
            disabled={busy !== null}
          >
            Cancel
          </button>
          <button
            className="button primary"
            onClick={() => void resolve()}
            disabled={busy !== null}
          >
            {busy !== null ? "Working…" : "Confirm"}
          </button>
        </div>
      </Modal>
    </div>
  );
}
