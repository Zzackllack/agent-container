# Working on agent-container

Debian development workspace for Codex/OpenCode/T3, plus a separate React/Hono
configuration dashboard. Keep it portable across unrelated Docker hosts.

## Commands

- Dashboard: use pnpm; run `pnpm check`, `pnpm test`, and `pnpm build` in `dashboard/`.
- Python helpers/tests: use `uv run`; shell scripts follow their existing sh/Bash dialect.
- Compose: `docker compose config --quiet` and the Sysbox override equivalent.
- Finish with `git diff --check`. Use the [verification guide](docs/development.md#verification)
  for image, installer, architecture, mount, and nested-Docker changes.
- After any Docker/BuildKit build or test container you start, clean up before
  handoff (see below). Do not leave the image or its build cache behind.

## Docker builds: clean up after yourself

This image is multi-gigabyte — a single `agent-container:check` build is ~6GB,
and local Docker state measured 41GB on disk (35GB of images, ~11.7GB of
reclaimable BuildKit cache) on 2026-12-11. The host NVMe is valuable and
finite; a warm build cache is not worth gigabytes of it. Rebuilding from
scratch is the accepted cost — do not preserve cache just to make the next
build faster, and do not leave test artifacts behind "in case" they are
needed again.

Before handing work back, remove everything your run created:

```sh
docker rm -f <test containers you created that did not use --rm>
docker image rm agent-container:check agent-container-dashboard:check # only tags you created
docker image prune -f        # dangling images from your builds
docker builder prune -a -f   # all build cache, not just unused layers
docker system df             # verify nothing of yours remains; report it if you could not clean it
```

Still fine to iterate with the image/cache *within* a task — clean up once,
at the end. Scope the removal to your own resources: never prune volumes,
containers, or images that pre-date your run or belong to the persistent
workspace, and never `docker compose down -v` against a real project. The
build cache is the exception — it is ephemeral and rebuildable, so prune it
all. If a prune command fails or would touch someone else's running work,
say so in the handoff instead of silently leaving gigabytes behind.

## Constraints

- Preserve persistent volumes, loopback bindings, and upstream T3 pairing.
  Never replace Sysbox with privileged mode or a host Docker socket mount.
- Keep Codex/OpenCode image-managed. T3's selected runtime lives in the home
  volume; rebuilding must not overwrite it. See [updates](docs/updates.md).
- Keep cloudflared image-managed and never let an agent run replace it. Tunnels
  need outbound port 7844 and expose no inbound port.
- Verify downloaded packages and both architecture hashes; keep new build inputs
  in the `.dockerignore` allowlist. See [installer rules](docs/development.md#image-and-installer-changes).
- Manage instructions as local files in persistent volumes through the dashboard.
  Preserve existing files; reject symlinks and paths outside the allowlist.
- Keep dashboard file access allowlisted, with private backups and revision
  checks; do not expose auth stores, arbitrary files, or command execution.
  Repository sync is the one exception for credentials: it may read the
  workspace `gh` token server-side only, send it solely to that host's
  GitHub API, and never return, log, or modify it. See
  [dashboard boundaries](docs/dashboard.md).
- Use fake credentials and disposable projects/volumes for tests. Report exactly
  what passed: local builds do not prove live Sysbox or authenticated agent tasks.
- Keep examples generic and credentials out of Git. Commit coherent changes with
  Conventional Commit messages; push, publish, or deploy only when requested.

Read [development details](docs/development.md) only as needed for the affected
component; [recorded validation](docs/validation.md) is historical evidence.
