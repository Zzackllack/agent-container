# Configuration dashboard

The dashboard edits instruction and configuration files in the same home and
workspace volumes the agents use. It is a separate Compose service: React, Vite,
TypeScript, plain CSS, CodeMirror, and a small Hono API on Node.js 26. The
workspace image does not need Node.js for this service.

## Open it

```sh
docker compose up -d --build --wait
docker compose exec dashboard cat /var/lib/agent-dashboard/password
```

Open <http://localhost:3780> and enter that password. Keep any configured Compose
overrides on these commands. The random password is generated on first start,
stored with mode `0600`, and never printed in service logs. Dashboard login and
T3 pairing are separate: the **Open T3 Code** link still requires T3 authorization.
Sessions last twelve hours and survive container recreation with the same state.

To rotate the password, remove only its file and restart the dashboard:

```sh
docker compose exec dashboard rm /var/lib/agent-dashboard/password
docker compose restart dashboard
docker compose exec dashboard cat /var/lib/agent-dashboard/password
```

Existing dashboard sessions become invalid after the restart. The dashboard
does not change provider credentials or mint T3 pairing grants.

## Files and editing

| Location | Purpose |
| --- | --- |
| `/home/agent/.codex/AGENTS.md` | Codex global instructions |
| `/home/agent/.codex/AGENTS.override.md` | Codex global override, which takes precedence when non-empty |
| `/home/agent/.config/opencode/AGENTS.md` | OpenCode global instructions |
| `/workspace/**/AGENTS.md` | Workspace, repository, and nested project instructions |
| `/home/agent/.codex/config.toml` | Codex configuration |
| `/home/agent/.config/opencode/opencode.json` or `.jsonc` | OpenCode configuration |

T3 uses the installed providers; edit their instruction files here. This first
version does not edit T3's database/settings, authentication files, host settings,
or arbitrary paths. Custom provider home/config directory overrides are not
discovered automatically. The file list describes locations, not a calculation
of every agent's effective instruction hierarchy. In particular, OpenCode's
ancestor search and Codex's traversal differ; use repository `AGENTS.md` for
rules both should see in that repository. Project discovery is limited to
`/workspace`; T3 worktrees stored elsewhere in the home are not listed.

Select a file, edit it, and use **Review & save** to inspect the diff before
writing. Markdown has a preview; embedded HTML is escaped and remote images
are not fetched. TOML and JSONC syntax is checked before saving, preserving your
comments and formatting. Validation does not check the full provider schema or
whether a particular model, plugin, or MCP server works. If neither OpenCode
config exists, the dashboard offers JSONC; it avoids creating a second global
configuration alongside an existing one.

Before replacing an existing file, the API saves a private backup. **Version
history** loads an older version as a draft; review and save it to restore.
Backups are retained until you remove them from the state volume, so include
their storage in your disk budget. An external edit normally produces a conflict
instead of overwriting the newer contents. Reloading discards the current draft;
copy anything you want to preserve first. Revision checks are not a filesystem
lock against another process writing at the exact instant of replacement.

Use **Rescan files** after adding repositories or editing files outside the UI.
Scanning stops at six directory levels, 2,000 directories, or 400 documents and
skips hidden/generated/dependency directories. Reaching a bound adds a single
collapsed note above the file list naming the folders involved, so a workspace
with deep paths does not fill the page with one banner per folder. Missing files
are offered at the workspace root and detected Git repository roots. The editor
limit is 128 KiB.
Start a fresh agent session after instruction edits. Configuration changes may
also require restarting the affected provider or workspace service.

## Appearance and branding

The top bar holds a three-way colour switch: follow the system, light, or
dark. The choice is stored in the browser's local storage and applies before the
first paint; nothing about it is written to the volumes. Palettes are
`light-dark()` token pairs in `dashboard/src/client/styles/tokens.css`, so
components reference a semantic token instead of a hex value. That includes the
editor's syntax palette (`--code-*`), so highlighted files stay readable in
both themes.

T3 Code, Codex, OpenCode, GitHub CLI, and the language/platform toolchains on
the overview appear with their own marks. The artwork is copied from the
vendors' own repositories or simple-icons and stays decorative; sources and
licences are listed in `dashboard/src/client/brand/README.md`. Glyph marks sit
on a neutral chip with a theme-aware brand tint; Codex and GitHub use the same
near-black tile as T3 Code and OpenCode so the set reads as one row.

## Overview

The overview reports the live T3 Code version and reachability, then the
toolchain pinned into the workspace image: coding agents, language runtimes,
and platform tools (Docker, cloudflared, GitHub CLI), plus the Debian utilities
every session shares. Versions come from the same `versions/*.env` files the
installers consume; the dashboard does not inspect a running container. Rebuild
the image to change a pin, and remember that optional build arguments
(`WITH_JAVA`, `WITH_GO`, `WITH_RUST`) can leave a tool out of a custom image.

## Instruction files

Global instructions are local files in the persistent home volume. Use the
Codex and OpenCode entries to edit each provider's defaults; project rules live
in the workspace. See [agent instructions](instructions.md) for locations and
migration from older Git-synced setups. Symlinks are shown as linked and
cannot be read or edited.

## Repository sync (optional)

The **Repository sync** page can pull the global documents above from a Git
repository into this workspace. It is off until you save a repository there;
local editing otherwise works exactly as before. Sync is pull-only and
fetch-based: the dashboard server calls the GitHub API over HTTPS (no `git`
binary, no command execution, no redirects followed) and writes only the
allowlisted global documents — never workspace or project files.

- Repository layout: by default `codex/AGENTS.md`, `codex/AGENTS.override.md`,
  `codex/config.toml`, `opencode/AGENTS.md`, and `opencode/opencode.jsonc`
  (or `opencode.json`). Each file's repository path can be changed in the
  Files list (for example to match a dotfiles layout); paths must be relative
  paths inside the repository, and the OpenCode configuration path must end
  in `.json` or `.jsonc`, which also selects the local target filename. The
  local destination never changes — only the allowlisted global documents
  are written. Each file can also be excluded individually. Configuration
  files can contain secrets, so sync them only into a private repository.
- Access reuses the workspace `gh` login. The server reads the token for the
  repository host from `~/.config/gh/hosts.yml` in the shared home volume,
  read-only, and sends it only to that host's GitHub API. The token is never
  returned to the browser, logged, written back, or sent to any other host.
  A non-GitHub Enterprise host must already have a matching `gh` login;
  loopback/private-address hosts and URLs with embedded credentials are
  rejected. `github.com` also works anonymously for public repositories
  (lower rate limits). If `gh` kept its token in a keyring instead of
  `hosts.yml`, the page says so and sync stays off for private repositories.
- Polling defaults to every 10 minutes (5/10/30/60 or manual in the UI) and
  can be triggered immediately with **Sync now**. Runs never overlap, a
  changed tree is downloaded only for files whose blob changed, and every
  file passes the same 128 KiB limit and TOML/JSONC validation as editor
  saves. A file replaced by sync keeps the usual private backup.
- Conflicts never overwrite silently. Sync remembers the local revision it
  last applied per file: if a file was edited locally since then — or differs
  on the very first sync — that file pauses as a conflict for you to resolve
  with **Keep local** (adopt it as the new baseline) or **Overwrite with
  remote** (previous local copy stays in Version history). A file deleted
  from the repository is kept locally and reported as missing. Start a fresh
  agent session after synced instruction changes, as after editor saves.
- Sync settings and per-file state live in `sync.json` (mode `0600`) in the
  dashboard state volume; they contain no token. The sync API is behind the
  same dashboard session and write protections as the document API; error
  messages are sanitized and never include file contents or credentials.

## Storage and access

`agent-home` and `agent-workspace` are shared with the workspace service.
`dashboard-state` persists the password, backups, and sync settings/state
(no sync token) under `/var/lib/agent-dashboard`. All three volumes survive recreation; `down -v`
deletes them. Both services use UID/GID 1000 for application files. Existing
bind mounts need matching ownership; the dashboard never recursively changes
ownership. The dashboard runs without root, a Docker socket, or permission to
execute workspace commands. The one credential it touches is the workspace
`gh` login token, which repository sync reads server-side only (see above);
it is never exposed through the API or UI. It has a read-only root filesystem and writable
data volumes. Its filesystem/API checks do not isolate it from code already
running as the same user in the shared workspace.

The port binds to loopback by default. For another interface, set
`DASHBOARD_BIND_ADDRESS` and `DASHBOARD_PORT` in `.env`. The T3 link comes from
`T3_PUBLIC_URL`. For a reverse proxy, give the dashboard its own HTTPS origin:

```dotenv
DASHBOARD_BIND_ADDRESS=127.0.0.1
DASHBOARD_PORT=3780
DASHBOARD_PUBLIC_URL=https://box.example.com
T3_PUBLIC_URL=https://code.example.com
```

Proxy the dashboard origin to port 3780, preserving its path and host. Setting
`DASHBOARD_PUBLIC_URL` checks browser write origins and enables Secure session
cookies; use HTTPS consistently afterward. TLS/proxy setup is supplied by the
operator. Login grants access to configurations that can contain secrets;
treat dashboard access and backups accordingly. T3 Connect does not publish
this separate dashboard service.

## Development and checks

Use Node.js 26 and pnpm 12.29.0. The lockfile pins frontend/backend dependencies.
For development, use disposable paths rather than your actual agent home:

```sh
cd dashboard
pnpm install --frozen-lockfile
pnpm test
pnpm build
fixture=$(mktemp -d)
mkdir -p "$fixture/home" "$fixture/workspace" "$fixture/state"
AGENT_HOME="$fixture/home" AGENT_WORKSPACE="$fixture/workspace" \
  DASHBOARD_STATE="$fixture/state" IMAGE_VERSIONS=../versions \
  HOST=127.0.0.1 PORT=3780 node dist/server/index.js
```

Read the generated password from `$fixture/state/password` in another terminal.
For Vite hot reload, run `pnpm dev` alongside `pnpm dev:api` with the same fixture
variables (including `IMAGE_VERSIONS=../versions`), `PORT=3781`, and
`DASHBOARD_PUBLIC_URL=http://127.0.0.1:5173` on the API.

From the repository root:

```sh
docker build --check -f dashboard/Dockerfile .
docker build -f dashboard/Dockerfile -t agent-container-dashboard:check .
uv run tests/dashboard.py agent-container-dashboard:check
```

The packaged test uses uniquely named disposable containers/volumes and removes
only those resources. It covers login, shared file writes, stale revisions,
backups, complete container recreation, session persistence, and logout.

Local validation also covers API file boundaries, symlink/credential-path
rejection, JSONC/TOML syntax, project discovery, cross-origin writes,
repository-URL and `gh` login parsing, three-way sync conflicts, and that
sync responses never contain the token. The packaged test's synchronization
against a live GitHub repository remains a separate manual check.
Browser checks cover the editor, review/save, preview, history, and responsive layout with fixture files. Docker builds run on arm64
natively and amd64 under emulation. The base Compose stack is checked with an
isolated project; sharing volumes with a live Sysbox workspace and access from
remote devices remain separate deployment checks.
