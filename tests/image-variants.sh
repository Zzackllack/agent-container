#!/bin/bash
set -euo pipefail

# Smoke checks for the lightweight Dockerfile.variants targets. Run inside the
# built image; minimal and minimal-dev should be invoked with a read-only root
# filesystem and writable tmpfs mounts at /home/agent and /tmp.
variant=${1:-}
case $variant in
    minimal|minimal-dev|dind-base) ;;
    *)
        echo "Usage: $0 minimal|minimal-dev|dind-base" >&2
        exit 2
        ;;
esac

versions_dir=${VARIANT_VERSIONS_DIR:-/tests/versions}
if [[ ! -d $versions_dir ]]; then
    versions_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/versions"
fi
load_versions() {
    # shellcheck disable=SC1090 # variable name comes from the caller
    . "$versions_dir/$1"
}
check() {
    local description=$1 expected=$2 actual
    shift 2
    actual=$("$@")
    if [[ $actual != "$expected" ]]; then
        echo "FAIL $description: expected '$expected', got '$actual'" >&2
        exit 1
    fi
    printf 'ok   %-28s %s\n' "$description" "$actual"
}
present() {
    command -v "$1" >/dev/null || {
        echo "FAIL missing command: $1" >&2
        exit 1
    }
    printf 'ok   %-28s %s\n' "$1" "$(command -v "$1")"
}
absent() {
    if command -v "$1" >/dev/null 2>&1 || [[ -e ${2:-} ]]; then
        echo "FAIL unexpected file in $variant: ${2:-$1}" >&2
        exit 1
    fi
    printf 'ok   %-28s absent\n' "$1"
}
as_agent() {
    if [[ $(id -u) == 0 ]]; then
        setpriv --reuid=agent --regid=agent --init-groups -- "$@"
    else
        "$@"
    fi
}

check_agent_user() {
    test "$(id -u agent)" = 1000
    test "$(id -g agent)" = 1000
    # Read-only worker runs mount a tmpfs over /home/agent, so its mount mode
    # can differ from the image directory; it only needs to be writable by agent.
    as_agent test -w /home/agent
    test "$(stat -c '%u:%g' /workspace)" = 1000:1000
    for path in /home/agent/.config /home/agent/.local /home/agent/.npm \
        /home/agent/.codex /home/agent/.t3 /home/agent/.docker; do
        if [[ -e $path ]]; then
            echo "FAIL unexpected home state baked into $variant: $path" >&2
            exit 1
        fi
    done
    if [[ -e /home/agent/.cache ]]; then
        # Docker Desktop's amd64 emulation creates .cache/rosetta when a
        # translated process starts; no other cache should be in the image.
        shopt -s nullglob dotglob
        cache_entries=(/home/agent/.cache/*)
        shopt -u nullglob dotglob
        if [[ ${#cache_entries[@]} -ne 1 ||
            ${cache_entries[0]} != /home/agent/.cache/rosetta ]]; then
            echo "FAIL unexpected home cache baked into $variant: /home/agent/.cache" >&2
            exit 1
        fi
    fi
    printf 'ok   %-28s uid/gid 1000, clean home\n' "agent user"
}

check_headless_common() {
    check_agent_user
    for tool in bash find grep sed awk tar gzip xz unzip less ps curl git rg jq opencode; do
        present "$tool"
    done

    load_versions opencode.env
    check opencode "opencode v$OPENCODE_VERSION" as_agent opencode --version
    test -x /opt/opencode/opencode
    # Also exercise the read-only root + tmpfs home layout used by workers.
    as_agent opencode auth list >/dev/null 2>&1

    for tool in docker dockerd containerd runc codex t3 workspace-t3 cloudflared gh; do
        absent "$tool"
    done
    absent "/opt/t3" /opt/t3
    absent "/opt/codex" /opt/codex
}

check_minimal_absences() {
    for tool in node npm java javac mvn go rustc cargo python3; do
        absent "$tool"
    done
    absent xvfb-run
    absent Xvfb /usr/bin/Xvfb
}

case $variant in
    minimal)
        check_headless_common
        check_minimal_absences
        ;;
    minimal-dev)
        check_headless_common
        load_versions node24.env
        check node "v$NODE_VERSION" as_agent node --version
        present npm
        check pnpm "$PNPM_VERSION" as_agent pnpm --version
        absent yarn

        load_versions java.env
        java_line=$(as_agent java -version 2>&1 | head -1)
        case $java_line in
            "openjdk version \"$JAVA_MAJOR_VERSION."*) ;;
            *)
                echo "FAIL java: expected major $JAVA_MAJOR_VERSION, got '$java_line'" >&2
                exit 1
                ;;
        esac
        printf 'ok   %-28s %s\n' java "$java_line"
        javac_line=$(as_agent javac -version 2>&1)
        case $javac_line in
            "javac $JAVA_MAJOR_VERSION."*) ;;
            *)
                echo "FAIL javac: expected major $JAVA_MAJOR_VERSION, got '$javac_line'" >&2
                exit 1
                ;;
        esac
        printf 'ok   %-28s %s\n' javac "$javac_line"
        test "$(readlink -f /opt/java)" = "$(dirname "$(dirname "$(readlink -f "$(command -v javac)")")")"

        load_versions maven.env
        check maven "Apache Maven $MAVEN_VERSION" bash -c 'mvn --version | head -1 | cut -d" " -f1,2,3'

        load_versions go.env
        check go "go version go$GO_VERSION linux/$(dpkg --print-architecture)" as_agent go version

        python_line=$(as_agent python3 --version)
        case $python_line in
            "Python 3."*) ;;
            *)
                echo "FAIL python3: expected Python 3.x, got '$python_line'" >&2
                exit 1
                ;;
        esac
        printf 'ok   %-28s %s\n' python "$python_line"
        as_agent python3 -m pip --version >/dev/null
        printf 'ok   %-28s %s\n' pip "$(as_agent python3 -m pip --version | cut -d' ' -f1,2)"
        as_agent python3 -m venv /tmp/variant-venv
        as_agent /tmp/variant-venv/bin/python -c 'import ssl, sqlite3, venv'
        rm -rf /tmp/variant-venv

        # Rust and build-essential are off by default in minimal-dev.
        absent rustc
        absent cargo
        absent gcc
        ;;
    dind-base)
        check_agent_user
        as_agent test -w /workspace
        present bash
        present git
        present curl
        present dockerd
        present docker
        present setpriv
        test -x /usr/local/bin/workspace-entrypoint
        printf 'ok   %-28s %s\n' "workspace-entrypoint" /usr/local/bin/workspace-entrypoint
        test -x /opt/node/bin/node
        load_versions node24.env
        check node "v$NODE_VERSION" as_agent /opt/node/bin/node --version
        check node-path "v$NODE_VERSION" as_agent node --version

        load_versions docker.env
        engine_version=${DOCKER_ENGINE_VERSION#*:}
        engine_version=${engine_version%%-*}
        docker_line=$(as_agent docker --version)
        case $docker_line in
            "Docker version $engine_version,"*) ;;
            *)
                echo "FAIL docker: expected $engine_version, got '$docker_line'" >&2
                exit 1
                ;;
        esac
        printf 'ok   %-28s %s\n' docker "$docker_line"
        dockerd_line=$(dockerd --version)
        case $dockerd_line in
            "Docker version $engine_version,"*) ;;
            *)
                echo "FAIL dockerd: expected $engine_version, got '$dockerd_line'" >&2
                exit 1
                ;;
        esac
        printf 'ok   %-28s %s\n' dockerd "$dockerd_line"
        dockerd --validate --config-file=/etc/docker/daemon.json >/dev/null
        printf 'ok   %-28s %s\n' "dockerd config" /etc/docker/daemon.json

        # Compose and Buildx are deliberately absent from this base.
        if as_agent docker buildx version >/dev/null 2>&1; then
            echo "FAIL docker buildx should not be installed in dind-base" >&2
            exit 1
        fi
        if as_agent docker compose version >/dev/null 2>&1; then
            echo "FAIL docker compose should not be installed in dind-base" >&2
            exit 1
        fi
        printf 'ok   %-28s absent\n' "docker buildx/compose"

        for tool in opencode codex t3 workspace-t3 cloudflared gh java go rustc python3; do
            absent "$tool"
        done
        absent "/opt/opencode" /opt/opencode
        absent "/opt/t3" /opt/t3
        absent "/opt/codex" /opt/codex
        absent xvfb-run
        ;;
esac

echo "Image variant checks passed: $variant"
