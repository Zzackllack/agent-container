import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Files } from "./files.js";
import { createApp } from "./app.js";
import { SyncService, parseHostsYml, parseRepoUrl } from "./sync.js";
import type { Settings } from "./config.js";

// Fake test-only token in gh's format, assembled so no credential-shaped
// literal sits in the source. It is only ever written to a temp fixture
// hosts.yml or compared against captured request headers — never real.
const TOKEN = ["gho", "testtoken", "1234567890"].join("_");
const sha = (v: string) => createHash("sha256").update(v).digest("hex");

function repoFiles(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    "codex/AGENTS.md": "# Codex rules\n",
    "codex/config.toml": "model = \"gpt-test\"\n",
    "opencode/AGENTS.md": "# OpenCode rules\n",
    "opencode/opencode.jsonc": "{\n  // comment\n  \"theme\": \"dark\"\n}\n",
    ...overrides,
  };
}

interface FakeGitHub {
  fetch: typeof fetch;
  files: Record<string, string>;
  rawCalls: number;
  authHeaders: (string | null)[];
  treeStatus: number;
}

function fakeGitHub(initial: Record<string, string>): FakeGitHub {
  const fake = {
    files: { ...initial },
    rawCalls: 0,
    authHeaders: [] as (string | null)[],
    treeStatus: 200,
    fetch: (async (input: unknown, init?: { headers?: Record<string, string> }) => {
      const url = String(input);
      fake.authHeaders.push(init?.headers?.Authorization ?? null);
      if (url.includes("/git/trees/")) {
        if (fake.treeStatus !== 200)
          return new Response(JSON.stringify({ message: "Not Found" }), {
            status: fake.treeStatus,
            headers: { "content-type": "application/json" },
          });
        return new Response(
          JSON.stringify({
            truncated: false,
            tree: Object.entries(fake.files).map(([path, content]) => ({
              path,
              type: "blob",
              sha: sha(content),
            })),
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      const marker = "/contents/";
      const start = url.indexOf(marker);
      if (start >= 0) {
        fake.rawCalls++;
        const rawPath = url.slice(start + marker.length).split("?")[0];
        const path = rawPath.split("/").map(decodeURIComponent).join("/");
        const content = fake.files[path];
        if (content === undefined)
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        return new Response(content, { headers: { "content-type": "text/plain" } });
      }
      return new Response("unexpected url", { status: 500 });
    }) as unknown as typeof fetch,
  };
  return fake;
}

async function fixture(withGhLogin = true) {
  const root = await mkdtemp(join(tmpdir(), "agent-dashboard-sync-"));
  const config: Settings = {
    home: join(root, "home"),
    workspace: join(root, "workspace"),
    state: join(root, "state"),
    t3Internal: "http://127.0.0.1:1",
    t3Public: "http://localhost:3773",
    versions: join(root, "versions"),
  };
  await Promise.all([
    mkdir(join(config.home, ".codex"), { recursive: true }),
    mkdir(join(config.home, ".config/opencode"), { recursive: true }),
    mkdir(join(config.home, ".config/gh"), { recursive: true }),
    mkdir(config.workspace, { recursive: true }),
    mkdir(config.state, { recursive: true }),
  ]);
  if (withGhLogin) {
    await writeFile(
      join(config.home, ".config/gh/hosts.yml"),
      `github.com:\n  user: octocat\n  oauth_token: ${TOKEN}\n  git_protocol: https\n`,
      { mode: 0o600 },
    );
  }
  const gh = fakeGitHub(repoFiles());
  const files = new Files(config);
  const sync = new SyncService(config, files, gh.fetch);
  return {
    config,
    root,
    gh,
    files,
    sync,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

async function configure(sync: SyncService, files: Record<string, boolean> = {}) {
  return sync.saveSettings({
    repoUrl: "https://github.com/octocat/agent-config.git",
    branch: "main",
    intervalMinutes: 10,
    enabled: true,
    files,
  });
}

test("repo URL and hosts.yml parsing are strict", () => {
  assert.deepEqual(parseRepoUrl("https://github.com/octocat/agent-config"), {
    host: "github.com",
    owner: "octocat",
    repo: "agent-config",
  });
  assert.equal(parseRepoUrl("git@github.com:octocat/agent-config.git").repo, "agent-config");
  assert.equal(parseRepoUrl("https://ghe.example.com/team/cfg").host, "ghe.example.com");
  for (const bad of [
    "http://github.com/octocat/agent-config",
    "https://user:pass@github.com/octocat/agent-config",
    "https://github.com/octocat/agent-config?x=1",
    "https://github.com/octocat",
    "https://github.com/a/b/c",
    "https://localhost/octocat/agent-config",
    "https://127.0.0.1/octocat/agent-config",
    "https://192.168.1.5/octocat/agent-config",
    "",
  ]) {
    assert.throws(() => parseRepoUrl(bad), /Invalid repository URL/, bad);
  }
  const parsed = parseHostsYml(
    `example.com:\n  oauth_token: example-token\n"quoted.example.com":\n  user: q\n  oauth_token: "quoted-token"\ngithub.com:\n  user: octocat\n  oauth_token: ${TOKEN}\n`,
    "github.com",
  );
  assert.equal(parsed?.token, TOKEN);
  assert.equal(parsed?.user, "octocat");
  assert.equal(parseHostsYml("github.com:\n  user: x\n", "github.com"), null);
});

test("first sync creates missing globals, sends gh token, never exposes it", async () => {
  const f = await fixture();
  try {
    await configure(f.sync);
    const status = await f.sync.runOnce();
    assert.equal(status.lastRun?.ok, true, status.lastRun?.message);
    assert.equal(
      await readFile(join(f.config.home, ".codex/AGENTS.md"), "utf8"),
      "# Codex rules\n",
    );
    assert.equal(
      await readFile(join(f.config.home, ".config/opencode/opencode.jsonc"), "utf8"),
      repoFiles()["opencode/opencode.jsonc"],
    );
    assert.ok(f.gh.authHeaders.length > 0);
    assert.ok(f.gh.authHeaders.every((h) => h === `Bearer ${TOKEN}`));
    assert.ok(!JSON.stringify(status).includes(TOKEN));
    assert.equal(status.ghLogin.present, true);
    assert.equal(status.ghLogin.user, "octocat");
    assert.equal(
      status.files.find((x) => x.key === "codex:override")?.status,
      "remote-missing",
    );
    const rawAfterFirst = f.gh.rawCalls;
    const again = await f.sync.runOnce();
    assert.equal(again.lastRun?.ok, true);
    assert.equal(f.gh.rawCalls, rawAfterFirst, "unchanged remote files are not re-downloaded");
  } finally {
    await f.cleanup();
  }
});

test("local edits pause as conflicts; keep-local rebaselines; later remote fast-forwards", async () => {
  const f = await fixture();
  try {
    await configure(f.sync);
    await f.sync.runOnce();
    const doc = await f.files.read("codex:instructions");
    await f.files.save(doc.id, "# My local edit\n", doc.revision);

    let status = await f.sync.runOnce();
    const conflicted = status.files.find((x) => x.key === "codex:instructions");
    assert.equal(conflicted?.status, "conflict");
    assert.equal(
      await readFile(join(f.config.home, ".codex/AGENTS.md"), "utf8"),
      "# My local edit\n",
    );

    // Remote also changes while conflicted: still paused, still untouched.
    f.gh.files["codex/AGENTS.md"] = "# Remote v2\n";
    status = await f.sync.runOnce();
    assert.equal(
      status.files.find((x) => x.key === "codex:instructions")?.status,
      "conflict",
    );
    assert.equal(
      await readFile(join(f.config.home, ".codex/AGENTS.md"), "utf8"),
      "# My local edit\n",
    );

    status = await f.sync.resolve("codex:instructions", "keep-local");
    assert.equal(
      status.files.find((x) => x.key === "codex:instructions")?.status,
      "synced",
    );

    f.gh.files["codex/AGENTS.md"] = "# Remote v3\n";
    status = await f.sync.runOnce();
    assert.equal(status.lastRun?.ok, true, status.lastRun?.message);
    assert.equal(
      await readFile(join(f.config.home, ".codex/AGENTS.md"), "utf8"),
      "# Remote v3\n",
    );
    const history = await f.files.history("codex:instructions");
    assert.ok(history.length >= 1, "replaced local edit was backed up");
    assert.equal(await f.files.backup("codex:instructions", history[0].id), "# My local edit\n");
  } finally {
    await f.cleanup();
  }
});

test("first sync against a differing local file conflicts; overwrite resolve backs up", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.config.home, ".codex/AGENTS.md"), "# Pre-existing\n");
    await configure(f.sync);
    let status = await f.sync.runOnce();
    assert.equal(
      status.files.find((x) => x.key === "codex:instructions")?.status,
      "conflict",
    );
    assert.equal(
      await readFile(join(f.config.home, ".codex/AGENTS.md"), "utf8"),
      "# Pre-existing\n",
    );
    status = await f.sync.resolve("codex:instructions", "overwrite");
    assert.equal(
      status.files.find((x) => x.key === "codex:instructions")?.status,
      "synced",
    );
    assert.equal(
      await readFile(join(f.config.home, ".codex/AGENTS.md"), "utf8"),
      "# Codex rules\n",
    );
    const history = await f.files.history("codex:instructions");
    assert.equal(history.length, 1);
    assert.equal(await f.files.backup("codex:instructions", history[0].id), "# Pre-existing\n");
  } finally {
    await f.cleanup();
  }
});

test("upstream 404 surfaces a gh-login hint, leaks no token, changes nothing", async () => {
  const f = await fixture();
  try {
    f.gh.treeStatus = 404;
    await configure(f.sync);
    const status = await f.sync.runOnce();
    assert.equal(status.lastRun?.ok, false);
    assert.match(status.lastRun?.message ?? "", /gh login has access/);
    assert.ok(!(status.lastRun?.message ?? "").includes(TOKEN));
    assert.ok(!JSON.stringify(status).includes(TOKEN));
    await assert.rejects(
      readFile(join(f.config.home, ".codex/AGENTS.md"), "utf8"),
      /ENOENT/,
    );
  } finally {
    await f.cleanup();
  }
});

test("disabled files are not pulled; anonymous access works without a gh login", async () => {
  const f = await fixture(false);
  try {
    await configure(f.sync, { "codex:config": false });
    const status = await f.sync.runOnce();
    assert.equal(status.lastRun?.ok, true, status.lastRun?.message);
    assert.equal(status.ghLogin.present, false);
    assert.ok(f.gh.authHeaders.every((h) => h === null));
    assert.equal(
      status.files.find((x) => x.key === "codex:config")?.status,
      "disabled",
    );
    await assert.rejects(
      readFile(join(f.config.home, ".codex/config.toml"), "utf8"),
      /ENOENT/,
    );
    assert.equal(
      await readFile(join(f.config.home, ".codex/AGENTS.md"), "utf8"),
      "# Codex rules\n",
    );
  } finally {
    await f.cleanup();
  }
});

test("non-github hosts require a matching gh login before settings save", async () => {
  const f = await fixture(false);
  try {
    await assert.rejects(
      f.sync.saveSettings({
        repoUrl: "https://ghe.example.com/team/cfg",
        branch: "main",
        intervalMinutes: 10,
        enabled: true,
        files: {},
      }),
      /gh auth login --hostname ghe\.example\.com/,
    );
    assert.equal((await f.sync.getStatus()).configured, false);
  } finally {
    await f.cleanup();
  }
});

test("invalid remote config is rejected per file without applying it", async () => {
  const f = await fixture();
  try {
    f.gh.files["codex/config.toml"] = "this is = not valid toml [\n";
    await configure(f.sync);
    const status = await f.sync.runOnce();
    assert.equal(status.lastRun?.ok, false);
    const codexConfig = status.files.find((x) => x.key === "codex:config");
    assert.equal(codexConfig?.status, "error");
    assert.match(codexConfig?.message ?? "", /Invalid TOML/);
    await assert.rejects(
      readFile(join(f.config.home, ".codex/config.toml"), "utf8"),
      /ENOENT/,
    );
    // Other files still applied.
    assert.equal(
      await readFile(join(f.config.home, ".codex/AGENTS.md"), "utf8"),
      "# Codex rules\n",
    );
  } finally {
    await f.cleanup();
  }
});

test("sync API requires a session and validates settings without exposing the token", async () => {
  const f = await fixture();
  try {
    const app = await createApp(f.config);
    const json = {
      "Content-Type": "application/json",
      "X-Agent-Dashboard": "1",
    };
    assert.equal((await app.request("/api/sync")).status, 401);
    assert.equal(
      (
        await app.request("/api/sync/run", {
          method: "POST",
          headers: json,
          body: "{}",
        })
      ).status,
      401,
    );
    const password = (
      await readFile(join(f.config.state, "password"), "utf8")
    ).trim();
    const login = await app.request("/api/session", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ password }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("Set-Cookie")!.split(";")[0];
    const auth = { ...json, Cookie: cookie };

    // Missing dashboard JSON header on writes is rejected, as for documents.
    assert.equal(
      (
        await app.request("/api/sync", {
          method: "PUT",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: "{}",
        })
      ).status,
      403,
    );

    const invalid = await app.request("/api/sync", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({
        repoUrl: "https://localhost/me/repo",
        branch: "main",
        intervalMinutes: 10,
        enabled: true,
        files: {},
      }),
    });
    assert.equal(invalid.status, 422);
    assert.ok(!(await invalid.text()).includes(TOKEN));

    const saved = await app.request("/api/sync", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({
        repoUrl: "https://github.com/octocat/agent-config",
        branch: "main",
        intervalMinutes: 10,
        enabled: true,
        files: {},
      }),
    });
    assert.equal(saved.status, 200);
    const savedBody = await saved.text();
    assert.ok(!savedBody.includes(TOKEN));
    const status = JSON.parse(savedBody) as {
      configured: boolean;
      ghLogin: { present: boolean };
    };
    assert.equal(status.configured, true);
    assert.equal(status.ghLogin.present, true);
  } finally {
    await f.cleanup();
  }
});

test("per-file repository paths can point anywhere in the repo", async () => {
  const f = await fixture();
  try {
    // A dotfiles-style layout instead of the default codex/+opencode/ one.
    f.gh.files = {
      "AGENTS.md": "# Shared root rules\n",
      "dotfiles/codex.toml": "model = \"custom-path\"\n",
      ".config/opencode/opencode.json": "{\n  \"theme\": \"light\"\n}\n",
    };
    const status = await f.sync.saveSettings({
      repoUrl: "https://github.com/octocat/dotfiles",
      branch: "main",
      intervalMinutes: 10,
      enabled: true,
      files: {},
      paths: {
        "codex:instructions": "AGENTS.md",
        "codex:config": "dotfiles/codex.toml",
        "opencode:config": ".config/opencode/opencode.json",
      },
    });
    assert.equal(status.paths["codex:instructions"], "AGENTS.md");
    assert.equal(status.paths["opencode:instructions"], "opencode/AGENTS.md");
    await f.sync.runOnce();
    assert.equal(
      await readFile(join(f.config.home, ".codex/AGENTS.md"), "utf8"),
      "# Shared root rules\n",
    );
    assert.equal(
      await readFile(join(f.config.home, ".codex/config.toml"), "utf8"),
      "model = \"custom-path\"\n",
    );
    // The .json extension selects the JSON local target, not JSONC.
    assert.equal(
      await readFile(join(f.config.home, ".config/opencode/opencode.json"), "utf8"),
      "{\n  \"theme\": \"light\"\n}\n",
    );
    await assert.rejects(
      readFile(join(f.config.home, ".config/opencode/opencode.jsonc"), "utf8"),
      /ENOENT/,
    );
  } finally {
    await f.cleanup();
  }
});

test("invalid per-file repository paths are rejected with a clear message", async () => {
  const f = await fixture();
  try {
    const base = {
      repoUrl: "https://github.com/octocat/agent-config",
      branch: "main",
      intervalMinutes: 10,
      enabled: true,
      files: {},
    };
    for (const paths of [
      { "codex:instructions": "../AGENTS.md" },
      { "codex:instructions": "/AGENTS.md" },
      { "codex:instructions": "a\\b.md" },
      { "codex:instructions": "a//b.md" },
      { "codex:instructions": "folder/" },
      { "codex:instructions": "" },
      { "opencode:config": "opencode/config.yaml" },
    ] as Array<Record<string, string>>) {
      await assert.rejects(
        f.sync.saveSettings({ ...base, paths }),
        /Invalid repository path/,
        JSON.stringify(paths),
      );
    }
    assert.equal((await f.sync.getStatus()).configured, false);
  } finally {
    await f.cleanup();
  }
});

// Review regression: repointing a file's repository path must drop that
// file's old sync state, or a later Keep local can be silently overwritten.
test("changing a repository path drops stale state and re-records against the new source", async () => {
  const f = await fixture();
  try {
    await configure(f.sync);
    await f.sync.runOnce();
    const doc = await f.files.read("codex:instructions");
    await f.files.save(doc.id, "# My local edit\n", doc.revision);
    let status = await f.sync.runOnce();
    assert.equal(
      status.files.find((x) => x.key === "codex:instructions")?.status,
      "conflict",
    );

    // Repoint Codex instructions at a different in-repository file.
    f.gh.files["rules/codex.md"] = "# New source rules\n";
    status = await f.sync.saveSettings({
      repoUrl: "https://github.com/octocat/agent-config.git",
      branch: "main",
      intervalMinutes: 10,
      enabled: true,
      files: {},
      paths: { "codex:instructions": "rules/codex.md" },
    });
    const repointed = status.files.find((x) => x.key === "codex:instructions");
    assert.equal(repointed?.status, "pending", "stale conflict state is dropped");
    assert.equal(repointed?.remotePath, "rules/codex.md");
    assert.equal(status.paths["codex:instructions"], "rules/codex.md");
    // Other files keep their synced state.
    assert.equal(
      status.files.find((x) => x.key === "codex:config")?.status,
      "synced",
    );

    // Next sync sees a first-sync difference against the NEW source and
    // pauses as a conflict recorded against the new path, local untouched.
    status = await f.sync.runOnce();
    const conflicted = status.files.find((x) => x.key === "codex:instructions");
    assert.equal(conflicted?.status, "conflict");
    assert.equal(conflicted?.remotePath, "rules/codex.md");
    assert.equal(
      await readFile(join(f.config.home, ".codex/AGENTS.md"), "utf8"),
      "# My local edit\n",
    );

    // Keep local under the new source, then sync again with the remote
    // unchanged: the kept file must not be overwritten.
    await f.sync.resolve("codex:instructions", "keep-local");
    status = await f.sync.runOnce();
    assert.equal(
      status.files.find((x) => x.key === "codex:instructions")?.status,
      "synced",
    );
    assert.equal(
      await readFile(join(f.config.home, ".codex/AGENTS.md"), "utf8"),
      "# My local edit\n",
    );
  } finally {
    await f.cleanup();
  }
});

// Review regression, second issue: an explicitly configured
// opencode/opencode.jsonc path is pinned — it must not fall back to
// opencode.json. Only a legacy stored config with no paths at all keeps
// the either-extension behaviour.
test("explicit opencode.jsonc path pins the JSONC source; legacy configs accept either", async () => {
  const f = await fixture();
  try {
    delete f.gh.files["opencode/opencode.jsonc"];
    f.gh.files["opencode/opencode.json"] = "{\n  \"theme\": \"light\"\n}\n";
    await f.sync.saveSettings({
      repoUrl: "https://github.com/octocat/agent-config",
      branch: "main",
      intervalMinutes: 10,
      enabled: true,
      files: {},
      paths: { "opencode:config": "opencode/opencode.jsonc" },
    });
    const status = await f.sync.runOnce();
    assert.equal(
      status.files.find((x) => x.key === "opencode:config")?.status,
      "remote-missing",
    );
    await assert.rejects(
      readFile(join(f.config.home, ".config/opencode/opencode.json"), "utf8"),
      /ENOENT/,
    );
  } finally {
    await f.cleanup();
  }

  const legacy = await fixture();
  try {
    delete legacy.gh.files["opencode/opencode.jsonc"];
    legacy.gh.files["opencode/opencode.json"] = "{\n  \"theme\": \"light\"\n}\n";
    // Stored config predating per-file paths: no "paths" field at all.
    await writeFile(
      join(legacy.config.state, "sync.json"),
      JSON.stringify({
        version: 1,
        config: {
          repoUrl: "https://github.com/octocat/agent-config",
          host: "github.com",
          owner: "octocat",
          repo: "agent-config",
          branch: "main",
          intervalMinutes: 10,
          enabled: true,
          files: {},
        },
        files: {},
        lastRun: null,
      }),
    );
    const legacySync = new SyncService(legacy.config, legacy.files, legacy.gh.fetch);
    const status = await legacySync.runOnce();
    assert.equal(
      status.files.find((x) => x.key === "opencode:config")?.status,
      "synced",
    );
    assert.equal(
      await readFile(join(legacy.config.home, ".config/opencode/opencode.json"), "utf8"),
      "{\n  \"theme\": \"light\"\n}\n",
    );
  } finally {
    await legacy.cleanup();
  }
});
