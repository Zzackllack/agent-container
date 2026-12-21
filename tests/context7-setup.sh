#!/bin/bash
set -euo pipefail
# Run as agent inside the built image; fixtures use no real API credentials.
test_dir=$(mktemp -d "$HOME/context7-check.XXXXXX")
server_pid=
stop_server() {
    if [[ -n $server_pid ]]; then
        kill "$server_pid" 2>/dev/null || true
        wait "$server_pid" 2>/dev/null || true
        server_pid=
    fi
}
cleanup_test() {
    local status=$?
    if (( status != 0 )); then
        echo "FAIL: context7-setup test exited with status $status" >&2
        for log_file in setup.log setup.err codex.json codex.err debug-config.log probe.log failure.log; do
            if [[ -f $test_dir/$log_file ]]; then
                echo "--- $log_file ---" >&2
                cat "$test_dir/$log_file" >&2 || true
            fi
        done
    fi
    stop_server
    opencode service stop >/dev/null 2>&1 || true
    rm -rf "$test_dir"
}
trap cleanup_test EXIT
# `opencode debug config` can return before V2's asynchronous config/plugin
# activation settles (the retained service also watches files asynchronously).
# Stop the service so each attempt forces a fresh loader, then retry until
# the filter matches. On final failure, print the captured output: debug
# config redacts authorization headers, and every credential here is a fake.
wait_debug_config() {
    local outfile=$1 filter=$2 label=$3 attempt
    for ((attempt = 0; attempt < 30; attempt++)); do
        opencode service stop >/dev/null 2>&1 || true
        if opencode debug config > "$outfile" 2> "$test_dir/debug-config.log" \
            && jq -e "$filter" "$outfile" >/dev/null; then
            return 0
        fi
        sleep 0.5
    done
    echo "FAIL: OpenCode debug config never satisfied: $label" >&2
    echo "--- debug config output ---" >&2
    cat "$outfile" >&2 || true
    echo "--- debug config stderr ---" >&2
    cat "$test_dir/debug-config.log" >&2 || true
    return 1
}
export HOME="$test_dir/home" CODEX_HOME="$test_dir/home/.codex"
export XDG_CONFIG_HOME="$test_dir/home/.config" XDG_DATA_HOME="$test_dir/data"
export XDG_STATE_HOME="$test_dir/state" XDG_CACHE_HOME="$test_dir/cache"
unset CONTEXT7_API_KEY OPENCODE_CONFIG OPENCODE_CONFIG_DIR OPENCODE_CONFIG_CONTENT
mkdir -p "$CODEX_HOME" "$XDG_CONFIG_HOME/opencode"
cat > "$CODEX_HOME/config.toml" <<'TOML'
# Keep this preference.
model = "fixture-model"
[mcp_servers.existing]
command = "echo"
args = ["existing"]
TOML
cat > "$XDG_CONFIG_HOME/opencode/opencode.jsonc" <<'JSONC'
{
  // Keep this preference too.
  "model": "fixture/model",
  "mcp": { "existing": { "type": "local", "command": ["echo", "existing"], "enabled": false } },
}
JSONC
if ! printf 'fixture-context7-key\n' | context7-setup --stdin > "$test_dir/setup.log" 2> "$test_dir/setup.err"; then
    echo "FAIL: initial context7-setup exited nonzero (logs dumped by exit trap)" >&2
    exit 1
fi
if rg -q fixture-context7-key "$test_dir/setup.log" "$test_dir/setup.err"; then
    echo "FAIL: fixture key leaked into context7-setup output (stdout or stderr)" >&2
    exit 1
fi
key_file="$XDG_CONFIG_HOME/agent-container/context7.key"
for private_file in "$key_file" "$CODEX_HOME/config.toml" "$XDG_CONFIG_HOME/opencode/opencode.jsonc"; do
    mode=$(stat -c %a "$private_file")
    if [[ $mode != 600 ]]; then
        echo "FAIL: $private_file has mode $mode, expected 600" >&2
        exit 1
    fi
done
if ! rg --quiet 'Keep this preference' "$CODEX_HOME/config.toml"; then
    echo "FAIL: Codex config lost its preserved comment after setup" >&2
    cat "$CODEX_HOME/config.toml" >&2 || true
    exit 1
fi
if ! rg --quiet 'Keep this preference too' "$XDG_CONFIG_HOME/opencode/opencode.jsonc"; then
    echo "FAIL: OpenCode config lost its preserved comment after setup" >&2
    cat "$XDG_CONFIG_HOME/opencode/opencode.jsonc" >&2 || true
    exit 1
fi
# Keys belong in one private file, not literal config values or setup output.
if rg -q fixture-context7-key "$CODEX_HOME/config.toml" "$XDG_CONFIG_HOME/opencode/opencode.jsonc"; then
    echo "FAIL: fixture key appears literally in a provider config" >&2
    exit 1
fi
if ! codex mcp get context7 --json > "$test_dir/codex.json" 2> "$test_dir/codex.err"; then
    echo "FAIL: codex mcp get context7 exited nonzero" >&2
    exit 1
fi
if ! jq -e '.transport.url == "https://mcp.context7.com/mcp" and .transport.bearer_token_env_var == "CONTEXT7_API_KEY"' "$test_dir/codex.json" >/dev/null; then
    echo "FAIL: Codex context7 transport does not match the expected url/env var" >&2
    cat "$test_dir/codex.json" >&2 || true
    exit 1
fi
if ! codex mcp get existing --json > /dev/null; then
    echo "FAIL: codex mcp get existing exited nonzero" >&2
    exit 1
fi
wait_debug_config "$test_dir/opencode.json" \
    '[.[] | select(.type == "document") | .info] | any(.model.providerID == "fixture" and .model.model == "model" and .mcp.servers.existing.disabled == true and .mcp.servers.context7.headers.Authorization == "***")' \
    "fixture model, existing server disabled, context7 authorization redacted"
if ! rg -Fq 'Bearer {env:CONTEXT7_API_KEY}' "$XDG_CONFIG_HOME/opencode/opencode.jsonc"; then
    echo "FAIL: opencode.jsonc does not reference CONTEXT7_API_KEY via the environment" >&2
    exit 1
fi

# Debug output redacts headers. A local MCP child proves the launcher exports the
# stored key to OpenCode, without sending fixture credentials to a remote service.
verify_key_loading() {
    local expected=$1 port observed
    jq -n --arg output "$test_dir/key-observed" '{mcp: {servers: {
      context7: {type: "remote", url: "https://mcp.context7.com/mcp", disabled: true},
      probe: {type: "local", command: ["sh", "-c", "printf '\''%s'\'' \"$CONTEXT7_API_KEY\" > \"$1.tmp\" && mv \"$1.tmp\" \"$1\"", "probe", $output]}
    }}}' > "$test_dir/probe.json"
    # Stop any retained service from an earlier check with a different key, and
    # give each probe its own port so an old listener cannot answer the poll.
    opencode service stop >/dev/null 2>&1 || true
    port=$(shuf -i 30000-60000 -n 1)
    while (echo > "/dev/tcp/127.0.0.1/$port") >/dev/null 2>&1; do
        port=$(shuf -i 30000-60000 -n 1)
    done
    # V2 activates configuration plugins asynchronously. An immediate `mcp list`
    # can be empty; exercise a live server as T3 does and wait for activation.
    # The probe publishes its result with rename so the poll never reads a
    # partially written key file.
    OPENCODE_PASSWORD=fixture-server-password OPENCODE_CONFIG="$test_dir/probe.json" \
        opencode serve --hostname 127.0.0.1 --port "$port" > "$test_dir/probe.log" 2>&1 &
    server_pid=$!
    for ((attempt = 0; attempt < 150; attempt++)); do
        curl --silent --user opencode:fixture-server-password \
            "http://127.0.0.1:$port/api/mcp" >/dev/null || true
        [[ -f $test_dir/key-observed ]] && break
        sleep 0.2
    done
    stop_server
    opencode service stop >/dev/null 2>&1 || true
    if [[ ! -f $test_dir/key-observed ]]; then
        echo "FAIL: MCP probe never observed CONTEXT7_API_KEY; probe log follows" >&2
        cat "$test_dir/probe.log" >&2 || true
        exit 1
    fi
    observed=$(cat "$test_dir/key-observed")
    if [[ $observed != "$expected" ]]; then
        echo "FAIL: MCP probe observed a different CONTEXT7_API_KEY than expected" >&2
        exit 1
    fi
    rm "$test_dir/key-observed"
}
verify_key_loading fixture-context7-key
cp "$CODEX_HOME/config.toml" "$test_dir/codex-before"
cp "$XDG_CONFIG_HOME/opencode/opencode.jsonc" "$test_dir/opencode-before"
printf 'rotated-context7-key\n' | context7-setup --stdin >/dev/null
cmp "$test_dir/codex-before" "$CODEX_HOME/config.toml"
cmp "$test_dir/opencode-before" "$XDG_CONFIG_HOME/opencode/opencode.jsonc"
verify_key_loading rotated-context7-key
CONTEXT7_API_KEY=override-fixture-key verify_key_loading override-fixture-key

# Bad input or configuration must leave both configs and the key untouched.
cp "$key_file" "$test_dir/key-before"
printf '{ malformed\n' > "$XDG_CONFIG_HOME/opencode/opencode.jsonc"
cp "$XDG_CONFIG_HOME/opencode/opencode.jsonc" "$test_dir/malformed-before"
if printf 'must-not-publish\n' | context7-setup --stdin > "$test_dir/failure.log" 2>&1; then exit 1; fi
cmp "$test_dir/key-before" "$key_file"
cmp "$test_dir/codex-before" "$CODEX_HOME/config.toml"
cmp "$test_dir/malformed-before" "$XDG_CONFIG_HOME/opencode/opencode.jsonc"
if rg -q must-not-publish "$test_dir/failure.log"; then exit 1; fi
cp "$test_dir/opencode-before" "$XDG_CONFIG_HOME/opencode/opencode.jsonc"
printf 'model = [\n' > "$CODEX_HOME/config.toml"
cp "$CODEX_HOME/config.toml" "$test_dir/bad-codex-before"
if printf 'must-not-publish\n' | context7-setup --stdin >/dev/null 2>&1; then exit 1; fi
cmp "$test_dir/key-before" "$key_file"
cmp "$test_dir/bad-codex-before" "$CODEX_HOME/config.toml"
cmp "$test_dir/opencode-before" "$XDG_CONFIG_HOME/opencode/opencode.jsonc"
cp "$test_dir/codex-before" "$CODEX_HOME/config.toml"
if printf 'must-not-publish\n' | sudo context7-setup --stdin >/dev/null 2>&1; then exit 1; fi
if printf ' \n' | context7-setup --stdin >/dev/null 2>&1; then exit 1; fi
printf '{}\n' > "$XDG_CONFIG_HOME/opencode/opencode.json"
if printf 'must-not-publish\n' | context7-setup --stdin >/dev/null 2>&1; then exit 1; fi
cmp "$test_dir/key-before" "$key_file"
rm "$XDG_CONFIG_HOME/opencode/opencode.json" "$XDG_CONFIG_HOME/opencode/opencode.jsonc" "$CODEX_HOME/config.toml"
# A fresh workspace should not require a pre-existing OpenCode config.
printf 'fresh-fixture-key\n' | context7-setup --stdin >/dev/null
codex mcp get context7 --json >/dev/null
# These fixtures replace the config filename. wait_debug_config stops the
# retained service each attempt rather than depending on its async watcher.
wait_debug_config "$test_dir/fresh.json" \
    '[.[] | select(.type == "document") | .info] | any(.mcp.servers.context7.headers.Authorization == "***")' \
    "context7 authorization redacted in the fresh config"
verify_key_loading fresh-fixture-key
# V2 ignores legacy config.json: do not silently publish credentials to it.
mv "$XDG_CONFIG_HOME/opencode/opencode.json" "$XDG_CONFIG_HOME/opencode/config.json"
if printf 'must-not-publish\n' | context7-setup --stdin >/dev/null 2>&1; then exit 1; fi
mv "$XDG_CONFIG_HOME/opencode/config.json" "$XDG_CONFIG_HOME/opencode/opencode.json"
mv "$XDG_CONFIG_HOME/opencode/opencode.json" "$XDG_CONFIG_HOME/opencode/opencode.jsonc"
printf 'fresh-fixture-key\n' | context7-setup --stdin >/dev/null
wait_debug_config "$test_dir/legacy.json" \
    '[.[] | select(.type == "document") | .info] | any(.mcp.servers.context7.url == "https://mcp.context7.com/mcp")' \
    "context7 server present after renaming config.json to opencode.json"
test ! -e "$XDG_CONFIG_HOME/opencode/opencode.json"
echo 'Context7 configuration, preservation, rotation, and failure checks passed.'
