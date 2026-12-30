# Published container images

The GitHub Actions workflow builds and tests the images on native Linux amd64
and arm64 runners, then publishes multi-platform manifests to GHCR:

| Image | Purpose |
| --- | --- |
| `ghcr.io/zzackllack/agent-container:latest` | Full Debian workspace with T3, Codex, OpenCode, language toolchains, Docker, and browser libraries (unchanged) |
| `ghcr.io/zzackllack/agent-container:minimal` | Headless OpenCode runtime for one-shot, CI, automation, and sandboxed agent jobs |
| `ghcr.io/zzackllack/agent-container:minimal-dev` | Headless coding/review worker: `minimal` plus Node 24/pnpm, Java/Maven, Go, and Python 3/pip |
| `ghcr.io/zzackllack/agent-container:dind-base` | Sysbox outer runner base with Docker Engine/CLI (no Buildx/Compose) and Node 24 at `/opt/node/bin/node` |
| `ghcr.io/zzackllack/agent-container-dashboard:latest` | Configuration dashboard |

The existing `:latest` full workspace image and its behavior are unchanged.
The lightweight tags are neutral, reusable image variants built from
`Dockerfile.variants`; they do not include T3, Codex, OpenHands, or the
dashboard. Docker is included only in `dind-base`.

## Run without building

Clone the repository for its Compose files, copy `.env.example` to `.env`, and
set this in `.env`:

```dotenv
COMPOSE_FILE=compose.yaml:compose.images.yaml
```

For a Linux host with Sysbox already installed, use:

```dotenv
COMPOSE_FILE=compose.yaml:compose.images.yaml:compose.sysbox.yaml
```

Then run:

```sh
docker compose pull
docker compose up -d --no-build --wait
docker compose exec --user agent workspace t3-pair
docker compose exec dashboard cat /var/lib/agent-dashboard/password
```

Use Compose 2.24.4 or newer. The image override uses `!reset` to remove local
build definitions; the base source-build setup remains available without it.
Set access bindings as described in [remote access](remote-access.md) and the
[dashboard guide](dashboard.md). Manage agent instructions through the [dashboard](dashboard.md).

## Lightweight image variants

Build and test these targets from the repository root with:

```sh
docker build -f Dockerfile.variants --target minimal -t agent-container:minimal .
docker build -f Dockerfile.variants --target minimal-dev -t agent-container:minimal-dev .
docker build -f Dockerfile.variants --target dind-base -t agent-container:dind-base .
```

Approximate sizes are compressed pull size / unpacked disk size (the full
`latest` image remains ~1.7 GB compressed / ~4.1 GiB unpacked):

| Tag | Includes | Excludes | Approx. size |
| --- | --- | --- | --- |
| `minimal` | Debian slim, bash/coreutils/findutils/grep/sed/awk/tar/gzip/xz/unzip/less/procps, ca-certificates, curl, git, ripgrep, jq, OpenCode, user `agent` (UID/GID 1000) | T3, Codex, OpenHands, gh, cloudflared, Docker, browser/Xvfb libs, Node, Java/Maven, Go, Python, Rust, build-essential/cmake | ~0.2 GB / ~0.5 GB |
| `minimal-dev` | Everything in `minimal`, plus Node 24 + pnpm, Java + Maven, Go, Python 3 + pip/venv | T3, Codex, OpenHands, Docker, gh, cloudflared, browser/Xvfb libs; Rust and build-essential are off by default | ~0.6 GB / ~1.45 GB |
| `dind-base` | Debian slim + bash/coreutils/ca-certificates, git, curl, existing `workspace-entrypoint`, Docker Engine + CLI (no Buildx/Compose), Node 24 at `/opt/node/bin/node`, user `agent` (UID/GID 1000) | OpenCode, Codex, OpenHands, T3, Java/Maven/Go/Python/Rust, browser/Xvfb libs, cloudflared, gh | ~0.2 GB / ~0.7 GB |

### `minimal`

For one-shot or CI agent jobs that only need an OpenCode runtime and basic
shell tools. The default user is `agent` and the home directory is writable when
needed. It is designed to work with a read-only root filesystem when
`/home/agent` and `/tmp` are writable tmpfs mounts:

```sh
docker run --rm --read-only \
  --tmpfs /home/agent:size=64m,mode=1777 \
  --tmpfs /tmp:size=64m,mode=1777 \
  -v "$PWD:/workspace" -w /workspace \
  ghcr.io/zzackllack/agent-container:minimal \
  opencode --version
```

No credentials or provider configuration are baked in; pass environment or
mount configuration at runtime.

### `minimal-dev`

Recommended headless coding/review worker when the job needs to build or test
common stacks. It adds Node 24 + pnpm, Java + Maven, Go, and Python 3 + pip to
`minimal`. Toolchains are selected at build time:

| Build argument | Default in `minimal-dev` |
| --- | --- |
| `WITH_NODE` | `1` |
| `WITH_JAVA` | `1` (includes Maven) |
| `WITH_GO` | `1` |
| `WITH_PYTHON` | `1` |
| `WITH_RUST` | `0` |
| `WITH_BUILD_ESSENTIAL` | `0` |

```sh
# Default headless dev/review worker
docker build -f Dockerfile.variants --target minimal-dev \
  -t agent-container:minimal-dev .

# Add Rust and C/C++ build tools only where needed
docker build -f Dockerfile.variants --target minimal-dev \
  --build-arg WITH_RUST=1 --build-arg WITH_BUILD_ESSENTIAL=1 \
  -t agent-container:minimal-dev-all .
```

Run it the same way as `minimal` with a read-only root and tmpfs home/tmp when
used for sandboxed jobs.

### `dind-base`

The Sysbox outer runner base for any tool that needs nested Docker. It keeps
the existing `workspace-entrypoint` lifecycle: start the container as root
(`user: "0:0"` or `--user 0:0`) with `WORKSPACE_DOCKER_ENABLED=true`; the
entrypoint starts the inner `dockerd` and then drops the application command to
`agent` (UID/GID 1000). It includes Docker Engine + CLI only, not Buildx or
Compose, and no host Docker socket is mounted.

Example on a Linux host with Sysbox installed:

```sh
docker run --rm --runtime=sysbox-runc --user 0:0 \
  -e WORKSPACE_DOCKER_ENABLED=true \
  -v agent-docker:/var/lib/docker \
  ghcr.io/zzackllack/agent-container:dind-base \
  /opt/node/bin/node --version
```

Use an explicit `command` for the tool running inside; without one the image
defaults to `bash`. The inner Docker data directory is `/var/lib/docker`; mount
a volume there if nested images/builds should persist between runs. Sysbox is a
host runtime and is not installed by this image. See [Sysbox setup](sysbox.md).

## Tags and updates

- `latest`: most recent successful publishing run from `main` (full workspace
  image, unchanged).
- `minimal`, `minimal-dev`, `dind-base`: most recent successful publishing run
  of the lightweight variants from `main`.
- `build-<run-id>-<attempt>`: a particular tested build of both architectures
  for the full workspace or dashboard image.
- `build-<run-id>-<attempt>-[variant]`: a particular tested build for a
  lightweight variant (`-minimal`, `-minimal-dev`, `-dind-base`).
- `build-<run-id>-<arch>` (full/dashboard) and
  `build-<run-id>-<variant>-<arch>` (lightweight variants) are intermediate
  single-platform images used to assemble the multi-platform manifests. They
  are keyed by run rather than attempt so rerunning only a failed job reuses
  the other platform. The publish job resolves both platform images to their
  manifest digests before creating the multi-platform tags.

The workflow runs for image-related changes on `main` and on manual dispatch.
Pull requests run the native builds and checks without publishing. A new
manifest is promoted only after all image and architecture jobs pass. Actions
are SHA-pinned; pushes use the repository's `GITHUB_TOKEN`, not a stored
personal token.

To select a particular build, set both overrides in `.env`:

```dotenv
WORKSPACE_IMAGE=ghcr.io/zzackllack/agent-container:build-<run-id>-<attempt>
DASHBOARD_IMAGE=ghcr.io/zzackllack/agent-container-dashboard:build-<run-id>-<attempt>
```

For a lightweight variant, use its immutable build tag or digest directly:

```sh
docker pull ghcr.io/zzackllack/agent-container:build-<run-id>-<attempt>-minimal-dev
docker pull ghcr.io/zzackllack/agent-container@sha256:<manifest-digest>
```

For an exact immutable reference, use each image's `@sha256:...` digest instead.
Update with `docker compose pull` followed by `docker compose up -d --no-build --wait`.
Volumes are retained. The workspace image updates its image-managed CLIs;
an existing home retains its selected T3 runtime and uses T3's own updater.
See [nightly updates](updates.md) and [persistent storage](storage.md).

## Package visibility

GHCR package visibility is separate from repository visibility. The workflow
links each image to its source repository; check the first publication's package
settings and verify anonymous pulls. This repository's packages inherited public
access. If a fork's package remains private, its owner can change that in package
settings. Subsequent pushes retain visibility. Forks publish under their own
lowercased owner namespace; their Compose overrides need to point there.

CI verifies the workspace tools, mock-daemon lifecycle, dashboard-managed
instruction files, Context7 configuration with fake credentials, and dashboard
recreation. It also checks the lightweight variants: OpenCode in `minimal` and
`minimal-dev` under a read-only root with tmpfs home/tmp, toolchain versions in
`minimal-dev`, absence of Docker/agents from the headless images, and the
`workspace-entrypoint` and Docker/Node pieces of `dind-base`. These checks do
not prove live Sysbox nesting or authenticated provider tasks; those remain
[server-side checks](sysbox.md#verify-on-the-host).
