/** The world `e2e:simulate` runs in.
 *
 * One sandbox directory that every config, cache, repository and database path
 * points at, so a run never touches the machine's real files. A repository is
 * a real git repository inside the sandbox. The simulated GitHub in
 * `github.ts` reads it, so trees, contents, pull request files and compares
 * are what git says, not fixtures.
 *
 * Everything runs in this process: the env is set on `process.env` before any
 * product module is used, and the product reads it at call time. Each flow
 * gets its own world, so one flow's files and databases never reach another
 * flow's checks. */
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { TEST_PKCS1_PEM } from "../fixtures/rsa_key.ts";
import { SimGithub } from "./github.ts";

export type SimRepo = {
  fullName: string;
  defaultBranch: string;
  /** The working repository on disk. GitHub's copy of the repository. */
  dir: string;
};

/** The credentials a run hands the product. Each is random per world, so a
 * leak check can search for it without matching ordinary text. */
export type Secrets = {
  pat: string;
  aiKey: string;
  webhookSecret: string;
  appId: string;
  appPrivateKey: string;
  /** Any further secret: a remote token, a minted installation token, the
   * judge's key. Add one with `addSecret`. */
  extra: Record<string, Secret>;
};

/** A secret and the hosts it may be sent to in a request header. An empty
 * list means it never leaves the process. */
export type Secret = { name: string; value: string; hosts: string[] };

/** Where the AI key may go. */
export const AI_HOSTS = [
  "openrouter.ai",
  "api.openai.com",
  "api.anthropic.com",
  "opencode.ai",
];

export type World = {
  root: string;
  /** Where every git process appends its trace2 events. */
  gitTracePath: string;
  repos: Map<string, SimRepo>;
  github: SimGithub;
  secrets: Secrets;
  createRepo(fullName: string, files: Record<string, string>): SimRepo;
  /** A working checkout of a simulated repository, as a developer has one,
   * under `<root>/work/<name>`. Its `origin` is the SSH form
   * `git@github.com:<repo>.git`, which the product reads as GitHub and which
   * no git process can reach. `remote: null` leaves no remote, a string sets
   * another. `branch` creates and switches to a new branch. Returns its
   * directory. */
  checkout(
    fullName: string,
    options?: { name?: string; branch?: string; remote?: string | null },
  ): string;
  git(repo: SimRepo, args: string[]): Buffer;
  /** Merges `patch` into the product's `config.json`. */
  writeConfig(patch: Record<string, unknown>): void;
  readConfig(): Record<string, unknown>;
  /** Every secret with the hosts it may go to, for the leak check. */
  secretValues(): Secret[];
  /** Adds a secret the leak check looks for. `hosts` are where a request
   * header may carry it. */
  addSecret(name: string, value: string, hosts?: string[]): void;
  /** Points `GITHUB_STEP_SUMMARY` at a file in the sandbox, for a flow that
   * checks what `--output=github` writes there, and returns its path. */
  useStepSummary(): string;
  /** Deletes the sandbox and puts the shell's environment back. */
  dispose(): void;
};

const token = (prefix: string) => `${prefix}${randomBytes(12).toString("hex")}`;

/** Prefixes of the variables the product reads for a credential, a host or
 * a behavior. A key in the shell (`OPENROUTER_API_KEY`, `GH_TOKEN`) would win
 * over the world's own, and `GITHUB_STEP_SUMMARY` would reach the real job
 * summary. `world.test.ts` greps the product for every variable it reads and
 * fails when one is not covered here. */
export const PRODUCT_ENV_PREFIXES = [
  "CM_",
  "CO_MAINTAINER_",
  "OPENROUTER_",
  "OPENCODE_",
  "OPENAI_",
  "ANTHROPIC_",
  "GITHUB_",
  "GH_",
  "GIT_",
  "XDG_",
];

/** Variables the product reads that no prefix above covers. */
export const PRODUCT_ENV_NAMES = [
  "CI",
  "NO_COLOR",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "LOW_MODEL",
  "HIGH_MODEL",
];

function productReads(key: string): boolean {
  return (
    PRODUCT_ENV_NAMES.includes(key) ||
    PRODUCT_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

export type WorldOptions = {
  /** The AI key a live run uses. Without it the world makes up one. */
  aiKey?: string;
};

/** The sandbox directory and the two directories that exist from the start. */
function createSandbox() {
  const root = mkdtempSync(join(tmpdir(), "cm-simulate-"));
  const gitTracePath = join(root, "git-trace.jsonl");
  const home = join(root, "home");
  const githubDir = join(root, "github");
  mkdirSync(home, { recursive: true });
  mkdirSync(githubDir, { recursive: true });
  return { root, gitTracePath, home, githubDir };
}

/** The world owns the environment until `dispose` puts the shell's back.
 * Returns the shell's. */
function takeEnvironment({
  root,
  gitTracePath,
  home,
  githubDir,
}: ReturnType<typeof createSandbox>): NodeJS.ProcessEnv {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (productReads(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    // The product never prompts and waits on stdin, in a terminal or in CI.
    CI: "1",
    CM_CONFIG_PATH: join(root, "config.json"),
    CM_REPOS_DIR: join(root, "repos"),
    CM_APP_DB: join(root, "app.db"),
    CM_CLONES_DIR: join(root, "clones"),
    CM_TOOLS_DIR: join(root, "tools"),
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    XDG_DATA_HOME: join(root, "xdg-data"),
    // Windows and macOS derive the cache and config directories from these.
    APPDATA: join(root, "appdata"),
    LOCALAPPDATA: join(root, "localappdata"),
    HOME: home,
    USERPROFILE: home,
    GIT_AUTHOR_NAME: "e2e simulate",
    GIT_AUTHOR_EMAIL: "simulate@example.com",
    GIT_COMMITTER_NAME: "e2e simulate",
    GIT_COMMITTER_EMAIL: "simulate@example.com",
    GIT_TRACE2_EVENT: gitTracePath,
    // The product clones `https://github.com/<repo>`. git rewrites that to the
    // sandbox's repositories, so a clone never leaves the machine and sees
    // the same commits the simulated API answers from.
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(githubDir).href}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
    // No git process can reach a real host: only `file` transport is
    // allowed (the rewrite above turns GitHub into a file URL first), ssh
    // fails at once, and git never asks for a password.
    GIT_ALLOW_PROTOCOL: "file",
    GIT_SSH_COMMAND: "false",
    GIT_TERMINAL_PROMPT: "0",
  });
  return saved;
}

function createSecrets({ aiKey }: WorldOptions): Secrets {
  return {
    pat: token("sim-pat-"),
    aiKey: aiKey ?? token("sim-ai-key-"),
    webhookSecret: token("sim-webhook-"),
    appId: "424242",
    appPrivateKey: TEST_PKCS1_PEM,
    extra: {},
  };
}

function gitIn(cwd: string, args: string[]): Buffer {
  const result = spawnSync("git", args, { cwd });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  }
  return result.stdout;
}

function gitInRepo(repo: SimRepo, args: string[]): Buffer {
  return gitIn(repo.dir, args);
}

/** The product's `config.json` in the sandbox. */
function configAccess(root: string): Pick<World, "writeConfig" | "readConfig"> {
  const configPath = join(root, "config.json");
  const readConfig = (): Record<string, unknown> =>
    existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {};
  return {
    writeConfig(patch) {
      writeFileSync(
        configPath,
        `${JSON.stringify({ ...readConfig(), ...patch }, null, 2)}\n`,
      );
    },
    readConfig,
  };
}

/** Makes GitHub's copy of a repository, under `githubDir`. */
function repoCreator(
  githubDir: string,
  repos: Map<string, SimRepo>,
): World["createRepo"] {
  return (fullName, files) => {
    const repo: SimRepo = {
      fullName,
      defaultBranch: "main",
      dir: join(githubDir, fullName),
    };
    for (const [path, content] of Object.entries(files)) {
      const target = join(repo.dir, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    gitInRepo(repo, ["init", "-q", "-b", repo.defaultBranch]);
    // A partial clone and a fetch by sha are what the product asks of
    // GitHub. A plain repository refuses both unless told otherwise.
    gitInRepo(repo, ["config", "uploadpack.allowFilter", "true"]);
    gitInRepo(repo, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
    gitInRepo(repo, ["add", "-A"]);
    gitInRepo(repo, ["commit", "-q", "-m", "initial"]);
    repos.set(fullName, repo);
    return repo;
  };
}

/** Makes a developer's working checkout, under `<root>/work`. */
function checkoutCreator(root: string): World["checkout"] {
  return (fullName, options = {}) => {
    const name = options.name ?? fullName.replace("/", "-");
    const dir = join(root, "work", name);
    mkdirSync(dirname(dir), { recursive: true });
    // Cloned through the GitHub URL, so `origin/main` and the other
    // remote branches exist as they would in a real clone.
    gitIn(dirname(dir), ["clone", "-q", `https://github.com/${fullName}`, dir]);
    if (options.remote === null) gitIn(dir, ["remote", "remove", "origin"]);
    else {
      gitIn(dir, [
        "remote",
        "set-url",
        "origin",
        options.remote ?? `git@github.com:${fullName}.git`,
      ]);
    }
    if (options.branch) gitIn(dir, ["switch", "-q", "-c", options.branch]);
    return dir;
  };
}

/** The list the leak check searches for. */
function secretAccess(
  secrets: Secrets,
): Pick<World, "secretValues" | "addSecret"> {
  return {
    secretValues() {
      return [
        {
          name: "GitHub token",
          value: secrets.pat,
          hosts: ["api.github.com"],
        },
        { name: "AI key", value: secrets.aiKey, hosts: AI_HOSTS },
        // The webhook secret only signs. It is never sent.
        { name: "webhook secret", value: secrets.webhookSecret, hosts: [] },
        // One line of the key body: the whole PEM is rarely copied intact,
        // and the header line is not secret. The App sends a JWT it signs.
        {
          name: "App private key",
          value: secrets.appPrivateKey.split("\n")[1] ?? "",
          hosts: [],
        },
        ...Object.values(secrets.extra),
      ].filter((secret) => secret.value.length >= 8);
    },
    addSecret(name, value, hosts = []) {
      secrets.extra[name] = { name, value, hosts };
    },
  };
}

function stepSummary(root: string): World["useStepSummary"] {
  return () => {
    const path = join(root, "github-step-summary.md");
    process.env.GITHUB_STEP_SUMMARY = path;
    return path;
  };
}

function disposer(root: string, saved: NodeJS.ProcessEnv): World["dispose"] {
  return () => {
    rmSync(root, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
  };
}

export function createWorld(worldOptions: WorldOptions = {}): World {
  const sandbox = createSandbox();
  const { root, gitTracePath, githubDir } = sandbox;
  const saved = takeEnvironment(sandbox);
  const repos = new Map<string, SimRepo>();
  const secrets = createSecrets(worldOptions);
  const world: World = {
    root,
    gitTracePath,
    repos,
    secrets,
    github: undefined as unknown as SimGithub,
    git: gitInRepo,
    createRepo: repoCreator(githubDir, repos),
    checkout: checkoutCreator(root),
    ...configAccess(root),
    ...secretAccess(secrets),
    useStepSummary: stepSummary(root),
    dispose: disposer(root, saved),
  };
  world.github = new SimGithub(world);
  return world;
}
