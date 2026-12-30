# agent-container

![agent-container — AI coding agents. Contained.](assets/banner.png)

A Debian 13 workspace for Codex CLI, OpenCode v2, and T3 Code nightly, with a web
configuration dashboard and persistent agent sessions and project files. Run it
on existing hardware; optionally use Sysbox on Linux for Docker-based builds
and integration tests without mounting the host Docker socket.

## Quick start

Requires Docker with Compose and Linux container support (`amd64` or `arm64`).
Use the [published images](docs/images.md) to skip local builds.
From the repository root:

```sh
cp .env.example .env
docker compose up -d --build --wait
docker compose exec --user agent workspace t3-pair
```

Open the printed pairing URL for T3 Code (default: `localhost:3773`). Open the
configuration dashboard at <http://localhost:3780> and get its password with:

```sh
docker compose exec dashboard cat /var/lib/agent-dashboard/password
```

Both ports bind to loopback by default. Next, [log in to your providers](docs/getting-started.md#configure-the-agents).
For nested Docker, follow the [Sysbox setup](docs/sysbox.md); the base stack
starts without an internal Docker daemon.

## Lightweight image variants

The published full workspace image at `:latest` is unchanged. For smaller jobs
the same repository also publishes neutral, reusable variants built from
`Dockerfile.variants`:

| Tag | Purpose | Approx. compressed / unpacked |
| --- | --- | --- |
| `agent-container:minimal` | Headless OpenCode runtime for one-shot, CI, automation, or sandboxed agent jobs | ~0.2 GB / ~0.5 GB |
| `agent-container:minimal-dev` | Recommended headless coding/review worker: `minimal` plus Node 24/pnpm, Java/Maven, Go, and Python 3/pip | ~0.6 GB / ~1.45 GB |
| `agent-container:dind-base` | Sysbox outer runner base with Docker Engine/CLI and Node 24 at `/opt/node/bin/node` | ~0.2 GB / ~0.7 GB |

`minimal` and `minimal-dev` contain no Docker daemon/CLI, T3, Codex, or browser
libraries. `dind-base` keeps the existing `workspace-entrypoint` Sysbox startup
and drops to UID/GID 1000. See [published images](docs/images.md#lightweight-image-variants)
for includes/excludes, build arguments, usage examples, and digest references.

## Documentation

- [Getting started](docs/getting-started.md): pairing, shell access, provider login.
- [Docker-in-Docker with Sysbox](docs/sysbox.md): Linux setup and nested workloads.
- [Configuration dashboard](docs/dashboard.md): instructions, settings, backups.
- [Remote access](docs/remote-access.md): web/native clients, HTTPS, T3 Connect.
- [Persistent storage](docs/storage.md) and [updates](docs/updates.md).
- [All guides](docs/README.md): GitHub, Context7, development, validation.

Saved state survives recreation. **`docker compose down -v` deletes the volumes.**
Sysbox shares the host kernel; see [isolation limits](docs/architecture.md#isolation-and-practical-limits).
