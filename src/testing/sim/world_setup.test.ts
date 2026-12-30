/** What `createWorld` builds: the sandbox, the environment it owns, every
 * member of the returned world, its failure messages and `dispose`. */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import { TEST_PKCS1_PEM } from "../fixtures/rsa_key.ts";
import { AI_HOSTS, createWorld } from "./world.ts";

/** Puts the environment back and removes the sandboxes after the test, also
 * when `createWorld` itself or an assertion fails. */
function isolate(t: TestContext): void {
  const before = { ...process.env };
  const scratch = mkdtempSync(join(tmpdir(), "cm-world-setup-"));
  t.after(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in before)) delete process.env[key];
    }
    Object.assign(process.env, before);
    rmSync(scratch, { recursive: true, force: true });
  });
  // `os.tmpdir()` reads these, so every sandbox is made inside `scratch`.
  Object.assign(process.env, { TMPDIR: scratch, TMP: scratch, TEMP: scratch });
}

test("the sandbox and the environment the world owns, and dispose", (t) => {
  isolate(t);
  process.env.GH_TOKEN = "shell-token";
  process.env.WORLD_SETUP_KEPT = "kept";
  const shell = { ...process.env };
  const world = createWorld();
  const { root } = world;
  try {
    assert.equal(dirname(root), tmpdir());
    assert.match(basename(root), /^cm-simulate-/);
    assert.deepEqual(readdirSync(root).sort(), ["github", "home"]);
    assert.equal(world.gitTracePath, join(root, "git-trace.jsonl"));
    const owned = {
      CI: "1",
      CM_CONFIG_PATH: join(root, "config.json"),
      CM_REPOS_DIR: join(root, "repos"),
      CM_APP_DB: join(root, "app.db"),
      CM_CLONES_DIR: join(root, "clones"),
      CM_TOOLS_DIR: join(root, "tools"),
      XDG_CONFIG_HOME: join(root, "xdg-config"),
      XDG_CACHE_HOME: join(root, "xdg-cache"),
      XDG_DATA_HOME: join(root, "xdg-data"),
      APPDATA: join(root, "appdata"),
      LOCALAPPDATA: join(root, "localappdata"),
      HOME: join(root, "home"),
      USERPROFILE: join(root, "home"),
      GIT_AUTHOR_NAME: "e2e simulate",
      GIT_AUTHOR_EMAIL: "simulate@example.com",
      GIT_COMMITTER_NAME: "e2e simulate",
      GIT_COMMITTER_EMAIL: "simulate@example.com",
      GIT_TRACE2_EVENT: world.gitTracePath,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.${pathToFileURL(join(root, "github")).href}/.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/",
      GIT_ALLOW_PROTOCOL: "file",
      GIT_SSH_COMMAND: "false",
      GIT_TERMINAL_PROMPT: "0",
    };
    for (const [key, value] of Object.entries(owned)) {
      assert.equal(process.env[key], value, key);
    }
    assert.equal(process.env.GH_TOKEN, undefined);
    assert.equal(process.env.WORLD_SETUP_KEPT, "kept");
    process.env.WORLD_SETUP_ADDED = "added inside";
  } finally {
    world.dispose();
  }
  assert.equal(existsSync(root), false);
  assert.deepEqual({ ...process.env }, shell);
});

test("the members of the world, its secrets, config and step summary", (t) => {
  isolate(t);
  const world = createWorld({ aiKey: "live-ai-key" });
  try {
    assert.deepEqual(Object.keys(world), [
      "root",
      "gitTracePath",
      "repos",
      "secrets",
      "github",
      "git",
      "createRepo",
      "checkout",
      "writeConfig",
      "readConfig",
      "secretValues",
      "addSecret",
      "useStepSummary",
      "dispose",
    ]);
    assert.equal(world.repos.size, 0);
    const { secrets } = world;
    assert.match(secrets.pat, /^sim-pat-[0-9a-f]{24}$/);
    assert.match(secrets.webhookSecret, /^sim-webhook-[0-9a-f]{24}$/);
    assert.equal(secrets.aiKey, "live-ai-key");
    assert.equal(secrets.appId, "424242");
    assert.equal(secrets.appPrivateKey, TEST_PKCS1_PEM);
    assert.deepEqual(secrets.extra, {});

    world.addSecret("short", "1234567");
    world.addSecret("remote", "remote-token", ["example.com"]);
    world.addSecret("judge", "judge-key");
    assert.deepEqual(world.secretValues(), [
      { name: "GitHub token", value: secrets.pat, hosts: ["api.github.com"] },
      { name: "AI key", value: "live-ai-key", hosts: AI_HOSTS },
      { name: "webhook secret", value: secrets.webhookSecret, hosts: [] },
      {
        name: "App private key",
        value: TEST_PKCS1_PEM.split("\n")[1],
        hosts: [],
      },
      { name: "remote", value: "remote-token", hosts: ["example.com"] },
      { name: "judge", value: "judge-key", hosts: [] },
    ]);

    assert.deepEqual(world.readConfig(), {});
    world.writeConfig({ a: 1, b: 2 });
    world.writeConfig({ b: 3 });
    assert.equal(
      readFileSync(join(world.root, "config.json"), "utf8"),
      '{\n  "a": 1,\n  "b": 3\n}\n',
    );
    assert.deepEqual(world.readConfig(), { a: 1, b: 3 });

    const summary = world.useStepSummary();
    assert.equal(summary, join(world.root, "github-step-summary.md"));
    assert.equal(process.env.GITHUB_STEP_SUMMARY, summary);
    assert.equal(existsSync(summary), false);
  } finally {
    world.dispose();
  }
  const other = createWorld();
  try {
    assert.match(other.secrets.aiKey, /^sim-ai-key-[0-9a-f]{24}$/);
  } finally {
    other.dispose();
  }
});

test("repositories, checkouts and a failing git command", (t) => {
  isolate(t);
  const world = createWorld();
  try {
    const repo = world.createRepo("acme/app", { "src/a.txt": "a\n" });
    assert.deepEqual(repo, {
      fullName: "acme/app",
      defaultBranch: "main",
      dir: join(world.root, "github", "acme/app"),
    });
    assert.equal(world.repos.get("acme/app"), repo);
    const git = (...args: string[]) => world.git(repo, args).toString().trim();
    assert.equal(git("log", "--format=%an %s", "main"), "e2e simulate initial");
    assert.equal(git("config", "uploadpack.allowFilter"), "true");
    assert.equal(git("config", "uploadpack.allowAnySHA1InWant"), "true");

    const at = (dir: string, ...args: string[]) =>
      world
        .git({ ...repo, dir }, args)
        .toString()
        .trim();
    const plain = world.checkout("acme/app");
    assert.equal(plain, join(world.root, "work", "acme-app"));
    assert.equal(
      at(plain, "config", "remote.origin.url"),
      "git@github.com:acme/app.git",
    );
    assert.equal(at(plain, "branch", "--show-current"), "main");
    assert.equal(
      at(plain, "rev-parse", "origin/main"),
      git("rev-parse", "main"),
    );
    const bare = world.checkout("acme/app", { name: "bare", remote: null });
    assert.equal(realpathSync(bare), realpathSync(join(plain, "..", "bare")));
    assert.equal(at(bare, "remote"), "");
    const other = world.checkout("acme/app", {
      name: "other",
      branch: "topic",
      remote: "https://example.com/x.git",
    });
    assert.equal(
      at(other, "config", "remote.origin.url"),
      "https://example.com/x.git",
    );
    assert.equal(at(other, "branch", "--show-current"), "topic");

    assert.throws(
      () => world.git(repo, ["rev-parse", "--verify", "-q", "missing"]),
      { message: "git rev-parse --verify -q missing: " },
    );
    assert.throws(() => world.checkout("acme/none"), {
      message: /^git clone -q https:\/\/github\.com\/acme\/none .*fatal:/s,
    });
  } finally {
    world.dispose();
  }
});
