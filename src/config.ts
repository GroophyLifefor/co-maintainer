import { writeTextFileAtomic } from "./util/atomic.ts";
import { withFileLock } from "./util/file_lock.ts";
import { guardTestLocation } from "./util/test_location_guard.ts";
import {
  currentPlatform,
  getEnv,
  isNotFound,
  readTextFileSync,
  setEnv,
  type Platform,
} from "./util/runtime.ts";
import type { ExtensionRegistration } from "./extensions/registry.ts";
import type { McpServerConfig } from "./tools/mcp_config.ts";

/** Everything init/remake resolved for one repo, except secrets, an API
 * token is never written to config.json, only ever taken from --token or
 * an env file. Remembering this lets `remake owner/repo` run with no
 * flags and no interactive prompts, reusing what `init` was told. */
/** How the App posts a review: `auto` approves or requests changes by the
 * blocking rule on pull requests from the repository itself and only
 * comments on pull requests from forks, `auto-forks` does the same for forks
 * too, `comment` only comments. */
export type ReviewEventMode = "auto" | "comment" | "auto-forks";

export function reviewEventMode(
  config: UserConfig,
  repo: string,
): ReviewEventMode {
  const raw = config.repos?.[repo]?.reviewEvent ?? config.reviewEvent;
  return raw === "comment" || raw === "auto-forks" ? raw : "auto";
}

/** True when the review posts as a comment and never approves or blocks: the
 * repository is in comment mode, or the pull request comes from a fork and
 * the repository did not choose `auto-forks`. A fork's author decides what the
 * pull request says, so it does not get an approval by default. */
export function reviewPostsAsComment(
  config: UserConfig,
  repo: string,
  fork: boolean,
): boolean {
  const mode = reviewEventMode(config, repo);
  return mode === "comment" || (fork && mode !== "auto-forks");
}

/** True when the pull request's head is not in the repository itself. A head
 * whose repository is gone is a fork's. */
export function isForkPull(
  pull: Record<string, unknown> | undefined,
  repo: string,
): boolean {
  const head = pull?.head as Record<string, unknown> | undefined;
  const headRepo = (head?.repo as Record<string, unknown> | null | undefined)
    ?.full_name;
  return (
    typeof headRepo !== "string" ||
    headRepo.toLowerCase() !== repo.toLowerCase()
  );
}

/** What the last init or sync of a repository ran with. It is used only
 * where the account has no value of its own, so a later account change still
 * reaches the repository, and a repository set up with flags alone keeps
 * working without them. */
export type InitFallback = {
  ai?: RepoConfig["ai"];
  lowModel?: string;
  highModel?: string;
  auth?: RepoConfig["auth"];
};

export type RepoConfig = {
  /** Written by every init and sync, see `InitFallback`. */
  initFallback?: InitFallback;
  /** `comment` posts every App review as a plain comment: the bot never
   * approves and never requests changes, people decide the merge. Unset
   * follows the server default, then `auto`. */
  reviewEvent?: ReviewEventMode;
  auth?: "gh" | "pat";
  ai?:
    | "none"
    | "openrouter"
    | "openai"
    | "anthropic"
    | "opencode-zen"
    | "opencode-go"
    | "openai-compatible";
  lowModel?: string;
  highModel?: string;
  maxCommits?: number;
  maxPrMonths?: number;
  maxPullRequestChangeLines?: number;
  maxComments?: number;
  /** Overrides the server default for this repository. 1..16. */
  ghConcurrent?: number;
  /** Overrides the server default for this repository. 1..16. */
  aiConcurrent?: number;
  includeCodebase?: boolean;
  includePullRequests?: boolean;
  includePullRequestChanges?: boolean;
  includeCommitHistory?: boolean;
  includeHowRepoWorks?: boolean;
  onlyRequestChangedPr?: boolean;
  prState?: ("open" | "closed" | "merged")[];
  /** The regex that finds the agent instruction files. Blank turns
   * `INSTRUCTIONS.md` off, unset means the default. */
  agentInstructions?: string;
  /** Cap on `INSTRUCTIONS.md` in characters. Unset means the default, `0` or
   * a negative number means no limit. */
  agentInstructionsMaxChars?: number;
  /** Five field cron in UTC, checked by `serve` to queue a remake. */
  remakeCron?: string;
  /** A rejected custom schedule kept only so the settings form can show what
   * was typed. Never read by the scheduler. */
  remakeCronDraft?: string;
  /** How a review decides a blocking finding for this repository. Unset
   * follows the server default. */
  reviewBlocking?: "model" | "severity";
  /** The lines of the Metadata block a posted review of this repository
   * shows: `all`, `none` or a comma separated list. Unset follows the server
   * default. */
  reviewMetadata?: string;
  /** Show each finding's references (the guide rules, instructions,
   * codebase conventions or review instructions it rests on) in the review
   * comment. Unset or false keeps them out of the comment. They are stored
   * and shown on the dashboard either way. */
  reviewReferences?: boolean;
  /** When the first sync after `reviewReferences` was turned on re-read
   * every pull request so its rules get comment links. Set once, so turning
   * the setting off and on again never re-reads them a second time. */
  referencesBackfilledAt?: string;
  /** A repository's own review instructions, appended to the built-in
   * reviewer prompt as a `CUSTOM REVIEW INSTRUCTIONS` section. Unset or blank
   * means none. */
  reviewSystemPrompt?: string;
  /** Cap on `reviewSystemPrompt` in characters for this repository. Unset
   * means the default, `0` or a negative number means no limit. */
  reviewSystemPromptMaxChars?: number;
  /** A regular expression over changed file paths. A review drops matching
   * files before any diff or summary is built. Unset or blank means none. */
  reviewExclude?: string;
  /** Path globs (`**` + `/drizzle/meta/*.json`) a review leaves out of the
   * diff, like `reviewExclude` but without regex. `review --exclude` adds to
   * them for one run. Unset or empty means none. */
  reviewExcludeGlobs?: string[];
  /** Which diagram language this repository's reviews use. Unset means
   * `mermaid`. `set --repo` writes it, so App reviews can use it too. */
  diagramRuntime?: "mermaid" | "plantuml" | "plantuml-server";
  /** The PlantUML server `plantuml-server` links to. Unset means the public
   * one. */
  plantumlServer?: string;
  /** `svg` or `png`. Unset means `svg`. */
  plantumlOutputFormat?: "svg" | "png";
  /** Cap on one `read-full-diff` answer in characters for this repository.
   * Unset means the default, `0` or a negative number means no limit. */
  reviewReadDiffMaxChars?: number;
  /** Most characters one review tool result returns. Unset means the
   * default, `0` or a negative number means no limit. */
  reviewToolResultMaxChars?: number;
  /** Tool result characters per review, every limited tool together.
   * Codegraph is not counted yet. Unset means the default, `0` or a negative
   * number means no limit. */
  reviewToolBudgetChars?: number;
  /** The DIFF section of a review prompt, in characters. Unset means
   * 240000, `0` or a negative number means no limit. */
  reviewDiffMaxChars?: number;
  /** Where one file's patch is cut and marked partial, in characters. Unset
   * means 12000, `0` or a negative number means no limit. */
  reviewFilePatchMaxChars?: number;
  /** Most context lines `search-non-code` returns around a match. Unset means
   * the default, `0` or a negative number means no limit. */
  reviewSearchMaxContextLines?: number;
  /** The repository's MCP servers, read from the file `set --mcp-config`
   * names. Their `env` values are never printed. */
  mcpServers?: Record<string, McpServerConfig>;
  /** `serve` offers MCP tools to a pull request from a fork only when this
   * is true. */
  mcpAllowForks?: boolean;
  /** Every N-th `sync` whose guide input changed rewrites the review guide
   * in full, the others edit it. Unset means 10, `1` always rewrites, `0`
   * never rewrites after `init`. */
  guideFullEvery?: number;
  /** Repositories, as `owner/repo`, whose pull requests a review of this one
   * may read as companions: named by a `Companion:` line in the pull request
   * body, or found by the same head branch name. At most 5. */
  companions?: string[];
};

export type UserConfig = {
  /** `openai-compatible` only: the server's base URL, without
   * `/chat/completions`. Changing it drops the saved key. */
  aiBaseUrl?: string;
  /** `openai-compatible` only: plain http to another machine is allowed,
   * and then the key is never sent. */
  aiAllowHttp?: boolean;
  /** `openai-compatible` only: what each model refused, learned on the way,
   * so later requests leave it out from the start. Tied to `aiBaseUrl`. */
  aiModelQuirks?: Record<string, { drop?: string[]; tools?: boolean }>;
  auth?: "gh" | "pat";
  ai?:
    | "none"
    | "openrouter"
    | "openai"
    | "anthropic"
    | "opencode-zen"
    | "opencode-go"
    | "openai-compatible";
  lowModel?: string;
  highModel?: string;
  /** Written only by `co-maintainer set --token=...`. Every other write
   * path (writeRepoConfig, init/remake) must never put a secret here. */
  token?: string;
  /** GitHub Personal Access Token, used when `--auth=pat`. Only ever
   * written by `set --github-pat=...`. */
  githubPat?: string;
  /** GitHub App credentials for `co-maintainer serve`, also only ever
   * written by `set`. `githubWebhookSecret` is optional. */
  githubAppId?: string;
  githubAppPrivateKey?: string;
  /** Path to the App private key file, kept as a path so the key is never
   * copied into config.json. An inline `githubAppPrivateKey` wins over it. */
  githubAppPrivateKeyPath?: string;
  githubWebhookSecret?: string;
  webhookUrl?: string;
  /** "Sign in with GitHub" for the dashboard, reusing the App's own OAuth
   * client, only `githubOAuthAllowedUser` may complete it. All three only
   * ever written by `set`. */
  githubOAuthClientId?: string;
  githubOAuthClientSecret?: string;
  githubOAuthAllowedUser?: string;
  /** Which sign-in methods `serve` accepts by default. A `--disable-auth`/
   * `--enable-auth` flag on the `serve` command overrides these per run. */
  passwordAuthDisabled?: boolean;
  githubAuthEnabled?: boolean;
  /** scrypt hash of the dashboard password, never the password itself. */
  dashboardPasswordHash?: string;
  /** The server default for `RepoConfig.reviewEvent`. */
  reviewEvent?: ReviewEventMode;
  /** When `set` last changed a sign-in credential. Dashboard sessions issued
   * before it are refused. */
  credentialsChangedAt?: string;
  /** Values someone cleared, kept with the time they were cleared. Nothing
   * reads them: no page shows them and no run uses them. They are kept so a
   * cleared model or setting is not lost for good by one click. Secrets are
   * never kept here. */
  clearedSettings?: Record<string, { value: unknown; clearedAt: string }>;
  /** Set once the provider and models older releases copied into each
   * repository were moved to `initFallback`. */
  repoModelCopiesMoved?: boolean;
  defaults?: {
    maxCommits?: number;
    maxPrMonths?: number;
    maxPullRequestChangeLines?: number;
    /** Server default for GitHub calls. 1..16. */
    ghConcurrent?: number;
    /** Server default for AI calls. 1..16. */
    aiConcurrent?: number;
  };
  /** Cap on jobs running at once across all types. Unset means no limit. */
  maxConcurrentJobs?: number;
  /** How long one AI request may wait for the provider, in minutes. Unset
   * means 15. */
  aiTimeoutMinutes?: number;
  /** A review queued longer than this many minutes is skipped with a note on
   * the pull request. Unset means 1440 (24 hours), and values under 60 are
   * raised to 60. */
  queueMaxAgeMinutes?: number;
  /** Content writes (reviews and comments) an installation may make in an
   * hour. Unset means 450, and never more than GitHub's 500. */
  contentWritesPerHour?: number;
  /** Known secret shapes in code, tool results and pull request text are
   * masked before a request reaches the model. Unset means on. */
  maskSecrets?: boolean;
  /** The reasoning effort every AI job asks for: none, low, default, high,
   * xhigh or max. `default` sends no reasoning field. Unset means high. */
  globalReasoningEffort?: string;
  /** What a review uses to decide a blocking finding. `model` lets
   * the model's own severity decide, `severity` uses a fixed threshold. */
  reviewBlocking?: "model" | "severity";
  /** The lines of the Metadata block a posted review shows: `all` (also when
   * unset), `none` or a comma separated list, see `review/metadata.ts`. */
  reviewMetadata?: string;
  /** The pinned codegraph version to install and detect, replacing the one
   * this build ships. Lets a security fix ship without a new release.
   * `CM_CODEGRAPH_VERSION` overrides it. */
  codegraphVersion?: string;
  /** Remote review CLI target (`co-maintainer set`). */
  remoteHost?: string;
  /** Bearer token for `/api/remote/*`. Only written by `set`. */
  remoteToken?: string;
  /** Hosts for which the unpublished-code notice was shown. */
  remoteNoticeShownFor?: string[];
  /** Remote client watchdog timeout. Dashboard may override. */
  remoteSyncTimeoutSeconds?: number;
  maxConcurrentRemoteReviewsPerToken?: number;
  remoteToolOutputMaxChars?: number;
  /** Whether remote clients may bring their own AI key. `off`
   * rejects one, `allow` accepts one and falls back to the server key when
   * absent, `require` refuses a review that does not carry one. The
   * `CM_REMOTE_BYOK_POLICY` env var overrides this, which is how a hosted
   * deployment forces the setting. */
  remoteByokPolicy?: ByokPolicy;
  /** Whether a remote review offers the model the tools a client declares,
   * such as its own MCP servers. `off` (the default) ignores them, `on`
   * offers them within the server's limits. The
   * `CM_REMOTE_CLIENT_TOOLS_POLICY` env var overrides this. */
  remoteClientToolsPolicy?: ClientToolsPolicy;
  /** Whether this server answers co-maintainer MCP reads from a remote token
   * with `mcp:read`. Unset means off. Only the dashboard writes it. */
  coMaintainerMcpAccess?: boolean;
  /** The review policy new repositories start with: a template
   * name or a policy object. Unset means the old per repository switches. */
  reviewPolicy?: string | Record<string, unknown>;
  /** The client's own AI key for remote review, sent only when
   * `--remote-byok` (or `remoteByokDefault`) turns it on for a run. Only
   * ever written by `set`. */
  remoteByok?: string;
  /** Whether `co-maintainer review --remote` sends `remoteByok` by default.
   * `--no-remote-byok` turns it off for one run without unsetting this. */
  remoteByokDefault?: boolean;
  repos?: Record<string, RepoConfig>;
  /** Registered extensions, oldest first. Only `co-maintainer extension`
   * writes it. */
  extensions?: ExtensionRegistration[];
  /** Whether an extension that was running when co-maintainer restarted runs
   * again. Unset means it does. A registration's own value wins. */
  extensionRerunOnRestart?: boolean;
};

export type ByokPolicy = "off" | "allow" | "require";

export type ClientToolsPolicy = "off" | "on";

/** The provider's own key variable. It is read only when that provider runs,
 * so a key meant for one provider is never sent to another. */
export function providerKeyEnv(
  ai: string,
  env: (name: string) => string | undefined = getEnv,
): string | undefined {
  if (ai === "openrouter") return env("OPENROUTER_API_KEY");
  if (ai === "opencode-zen" || ai === "opencode-go") {
    return env("OPENCODE_API_KEY");
  }
  return undefined;
}

/** The AI key `serve` uses for its jobs and its setup checks, in the order the
 * CLI resolves it: `CO_MAINTAINER_TOKEN`, then the provider's own variable,
 * then the saved key. Without this a server started with the key in its
 * environment reported AI as not configured and failed every job. */
export function resolvedAiToken(
  config: Pick<UserConfig, "ai" | "token">,
  ai: string | undefined = config.ai,
): string | undefined {
  // openai-compatible: only the saved key. It is dropped when the base URL
  // changes, and a key from the environment would follow the new address.
  if (ai === "openai-compatible") return savedTokenFor(config, ai);
  return (
    getEnv("CO_MAINTAINER_TOKEN") ??
    (ai ? providerKeyEnv(ai) : undefined) ??
    savedTokenFor(config, ai ?? "openrouter")
  );
}

/** Where an effective setting came from. */
export type SettingSource = "env" | "repo" | "global" | "init" | "default";

export type ResolvedSetting<T> = {
  value: T;
  source: SettingSource;
  /** The variable that set it, when `source` is `env`. */
  envName?: string;
};

function firstSet<T>(
  candidates: [T | undefined, SettingSource, string?][],
  fallback: T,
): ResolvedSetting<T> {
  for (const [value, source, envName] of candidates) {
    if (value !== undefined && value !== null && value !== "") {
      return envName ? { value, source, envName } : { value, source };
    }
  }
  return { value: fallback, source: "default" };
}

/** The AI, model, blocking and auth settings one repository runs with, in the
 * one order every surface uses: environment, then the repository's own value,
 * then the global value, then what its last init ran with, then the default. The CLI puts its flags in front of
 * this, `serve` and the dashboard use it as is. Without one shared order the
 * App, remote and push reviews read the global value while the CLI read the
 * repository's, so one repository ran on two models. */
export function resolveRepoSettings(
  config: UserConfig,
  repo: string | undefined,
  env: (name: string) => string | undefined = getEnv,
): {
  ai: ResolvedSetting<string>;
  lowModel: ResolvedSetting<string | undefined>;
  highModel: ResolvedSetting<string | undefined>;
  reviewBlocking: ResolvedSetting<string | undefined>;
  reviewMetadata: ResolvedSetting<string | undefined>;
  auth: ResolvedSetting<string>;
} {
  const repoConfig = (repo ? config.repos?.[repo] : undefined) ?? {};
  const fallback = repoConfig.initFallback ?? {};
  const ai = firstSet<string>(
    [
      [env("CO_MAINTAINER_AI"), "env", "CO_MAINTAINER_AI"],
      [repoConfig.ai, "repo"],
      [config.ai, "global"],
      [fallback.ai, "init"],
    ],
    "none",
  );
  // The OPENROUTER_ names would hand an OpenRouter model id to another
  // provider, so they only count when OpenRouter is the one running.
  const model = (level: "low" | "high") => {
    const upper = level.toUpperCase();
    const key = level === "low" ? "lowModel" : "highModel";
    return firstSet<string | undefined>(
      [
        [
          ai.value === "openrouter"
            ? env(`OPENROUTER_${upper}_MODEL`)
            : undefined,
          "env",
          `OPENROUTER_${upper}_MODEL`,
        ],
        [env(`${upper}_MODEL`), "env", `${upper}_MODEL`],
        [repoConfig[key], "repo"],
        [config[key], "global"],
        // The init's model belongs to the init's provider, so it is only
        // used with that provider.
        [ai.value === fallback.ai ? fallback[key] : undefined, "init"],
      ],
      undefined,
    );
  };
  return {
    ai,
    lowModel: model("low"),
    highModel: model("high"),
    reviewBlocking: firstSet<string | undefined>(
      [
        [
          env("CO_MAINTAINER_REVIEW_BLOCKING"),
          "env",
          "CO_MAINTAINER_REVIEW_BLOCKING",
        ],
        [repoConfig.reviewBlocking, "repo"],
        [config.reviewBlocking, "global"],
      ],
      undefined,
    ),
    reviewMetadata: firstSet<string | undefined>(
      [
        [
          env("CO_MAINTAINER_REVIEW_METADATA"),
          "env",
          "CO_MAINTAINER_REVIEW_METADATA",
        ],
        [repoConfig.reviewMetadata, "repo"],
        [config.reviewMetadata, "global"],
      ],
      undefined,
    ),
    auth: firstSet<string>(
      [
        [env("CO_MAINTAINER_AUTH"), "env", "CO_MAINTAINER_AUTH"],
        [repoConfig.auth, "repo"],
        [config.auth, "global"],
        [fallback.auth, "init"],
      ],
      "gh",
    ),
  };
}

/** The provider a review runs on. A review cannot run without AI, so `none`
 * or nothing at all falls back to OpenRouter, as the CLI review does. The App,
 * remote and push reviews all go through here, so `ai=none` means the same in
 * each of them. */
export function reviewAiProvider(ai: string): string {
  return ai && ai !== "none" ? ai : "openrouter";
}

/** The provider the saved key belongs to. A config from before providers
 * were saved holds an OpenRouter key, and so does one where AI was switched
 * off, which the dashboard writes for such a config. */
export function savedKeyProvider(config: Pick<UserConfig, "ai">): string {
  return config.ai && config.ai !== "none" ? config.ai : "openrouter";
}

/** The saved key belongs to the saved provider, so a run on any other
 * provider never receives it. */
export function savedTokenFor(
  config: Pick<UserConfig, "ai" | "token">,
  ai: string,
): string | undefined {
  return savedKeyProvider(config) === ai ? config.token : undefined;
}

/** True when a provider is chosen and a key reaches it from anywhere. */
export function aiConfigured(
  config: Pick<UserConfig, "ai" | "token" | "aiBaseUrl">,
): boolean {
  // openai-compatible needs its address, and a key only if the server does.
  if (config.ai === "openai-compatible") return Boolean(config.aiBaseUrl);
  return Boolean(config.ai && config.ai !== "none" && resolvedAiToken(config));
}

/** True when `serve` can read repositories: a `gh` login, a saved PAT, or the
 * GitHub App. The App is enough on a server, because init, sync and remake
 * read as the App when no other login is saved. */
export function githubAccessConfigured(config: UserConfig): boolean {
  return Boolean(
    config.auth === "gh" ||
    (config.auth === "pat" && config.githubPat) ||
    (config.githubAppId && resolveAppPrivateKey(config)),
  );
}

/** Who pays for a remote review's AI calls. `CM_REMOTE_BYOK_POLICY`
 * overrides the saved config, so a hosted server cannot be talked out of its
 * policy by a config edit. An unset or unreadable value falls back to the
 * config, then to `off`. */
export function remoteByokPolicy(
  config: Pick<UserConfig, "remoteByokPolicy" | "ai"> = readConfig(),
): ByokPolicy {
  // An openai-compatible server is an address the client cannot see. A
  // client's own key must not be sent to it.
  if (config.ai === "openai-compatible") return "off";
  // An env value that is not one of the three known policies is treated as
  // unreadable and falls back to the config, so a typo cannot silently turn a
  // configured `require` into `off`. An explicit `off` still overrides.
  const env = getEnv("CM_REMOTE_BYOK_POLICY");
  const raw =
    env === "off" || env === "allow" || env === "require"
      ? env
      : config.remoteByokPolicy;
  return raw === "allow" || raw === "require" ? raw : "off";
}

/** Whether a remote review offers the tools a client declares.
 * `CM_REMOTE_CLIENT_TOOLS_POLICY` overrides the saved config, as the BYOK
 * policy's variable does. An unset or unreadable value falls back to the
 * config, then to `off`. */
export function remoteClientToolsPolicy(
  config: Pick<UserConfig, "remoteClientToolsPolicy"> = readConfig(),
): ClientToolsPolicy {
  const env = getEnv("CM_REMOTE_CLIENT_TOOLS_POLICY");
  const raw =
    env === "off" || env === "on" ? env : config.remoteClientToolsPolicy;
  return raw === "on" ? "on" : "off";
}

function homeDir(env: (name: string) => string | undefined): string {
  const home = env("HOME") ?? env("USERPROFILE");
  if (!home) throw new Error("Could not determine the home directory");
  return home;
}

/** The real environment under another name, so the test location guard can
 * resolve every platform's directory without checking itself again. */
const readEnv = (name: string) => getEnv(name);

/** Platform/env injection keeps the OS branches testable: the
 * migration's `"windows"` vs `"win32"` trap is invisible otherwise. */
export function getConfigDir(
  os: Platform = currentPlatform(),
  env: (name: string) => string | undefined = getEnv,
): string {
  if (env === getEnv) {
    guardTestLocation("config", (other) => getConfigDir(other, readEnv));
  }
  const home = homeDir(env);
  switch (os) {
    case "windows":
      return env("APPDATA") ?? `${home}\\AppData\\Roaming`;
    case "darwin":
      return `${home}/Library/Application Support`;
    default:
      return env("XDG_CONFIG_HOME") ?? `${home}/.config`;
  }
}

export function getCacheDir(
  os: Platform = currentPlatform(),
  env: (name: string) => string | undefined = getEnv,
): string {
  if (env === getEnv) {
    guardTestLocation("cache", (other) => getCacheDir(other, readEnv));
  }
  const home = homeDir(env);
  switch (os) {
    case "windows":
      return env("LOCALAPPDATA") ?? `${home}\\AppData\\Local`;
    case "darwin":
      return `${home}/Library/Caches`;
    default:
      return env("XDG_CACHE_HOME") ?? `${home}/.cache`;
  }
}

/** `CM_CONFIG_PATH` overrides the path, tests point it at a temp file so
 * they never read or write the real config.json. */
export function configPath(): string {
  return (
    getEnv("CM_CONFIG_PATH") ?? `${getConfigDir()}/co-maintainer/config.json`
  );
}

/** Where generated skills (SKILL.md, CODEBASE.md, review guides) live.
 * Never relative to the current directory, a globally installed CLI can be
 * invoked from anywhere, including directories it has no permission to
 * write into (e.g. C:\Windows\System32). */
export function reposDir(): string {
  return getEnv("CM_REPOS_DIR") ?? `${getConfigDir()}/co-maintainer/repos`;
}

/** Third-party binaries co-maintainer installs for itself, never onto the
 * user's global PATH. Each tool lives under its own version directory so an
 * upgrade installs alongside the old one instead of over it, and a rollback is
 * just pointing at the previous directory. */
export function toolsDir(): string {
  return getEnv("CM_TOOLS_DIR") ?? `${getConfigDir()}/co-maintainer/tools`;
}

/** A short, stable directory name for a repository. Full `owner-repo` names
 * blow the Windows 260 character path limit once a deep source tree is checked
 * out under them: typescript-eslint's longest path is 169 characters on its
 * own, which leaves under 91 for everything above it. */
export function repoSlug(repo: string): string {
  let hash = 2166136261;
  for (let index = 0; index < repo.length; index++) {
    hash ^= repo.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** Clones and worktrees are large, disposable and rebuildable in seconds, so
 * they belong beside the cache rather than in the config directory, which on
 * Windows is the roaming profile and gets synced across machines. */
export function clonesDir(): string {
  return getEnv("CM_CLONES_DIR") ?? `${getCacheDir()}/co-maintainer/clones`;
}

export function cloneDir(repo: string): string {
  return `${clonesDir()}/${repoSlug(repo)}`;
}

/** The directory holding one repository's PR worktrees. `clear` removes it
 * whole, so the layout lives in one place instead of at each call site. */
export function repoWorktreesDir(repo: string): string {
  return `${getCacheDir()}/co-maintainer/wt/${repoSlug(repo)}`;
}

/** Every repository's worktrees, for `clear all` and `uninstall`. */
export function worktreesDir(): string {
  return `${getCacheDir()}/co-maintainer/wt`;
}

export function worktreeDir(repo: string, pr: number): string {
  return `${repoWorktreesDir(repo)}/${pr}`;
}

export function cacheDbPath(): string {
  return `${getCacheDir()}/co-maintainer/cache.db`;
}

/** Transient pid files that keep one local review per repository root.
 * `uninstall` still takes them: they are co-maintainer data too. */
export function locksDir(): string {
  return `${getCacheDir()}/co-maintainer/locks`;
}

export function loadEnvFile(path: string): void {
  const contents = readTextFileSync(path);
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (getEnv(match[1]) === undefined) setEnv(match[1], value);
  }
}

/** No retry on a parse error: every write replaces the file whole, so a file
 * that does not parse is broken, not half written, and reading it again would
 * give the same answer. */
export function readConfig(): UserConfig {
  try {
    return movedRepoModelCopies(
      JSON.parse(readTextFileSync(configPath())) as UserConfig,
    );
  } catch (error) {
    if (isNotFound(error)) return {};
    throw new Error(`Could not read config ${configPath()}: ${String(error)}`);
  }
}

/** Before 0.7.20 only init and sync wrote a repository's provider, models
 * and auth: they copied what each run used, and the copy then outranked every
 * later account change. Read once more, those copies become the repository's
 * init fallback. The marker goes into the next write of config.json, so a value
 * set on purpose after that is never moved. */
export function movedRepoModelCopies(config: UserConfig): UserConfig {
  if (config.repoModelCopiesMoved) return config;
  const repos: Record<string, RepoConfig> = {};
  for (const [name, repo] of Object.entries(config.repos ?? {})) {
    const { ai, lowModel, highModel, auth, ...rest } = repo;
    const copied = { ai, lowModel, highModel, auth };
    const hasCopy = Object.values(copied).some((value) => value !== undefined);
    repos[name] = hasCopy
      ? {
          ...rest,
          initFallback: Object.fromEntries(
            Object.entries({ ...copied, ...rest.initFallback }).filter(
              ([, value]) => value !== undefined,
            ),
          ) as InitFallback,
        }
      : { ...rest };
  }
  return {
    ...config,
    ...(config.repos ? { repos } : {}),
    repoModelCopiesMoved: true,
  };
}

/** The App private key to sign with. An inline `githubAppPrivateKey` wins,
 * then the file named by `githubAppPrivateKeyPath`. Reading the file here
 * instead of copying it into config.json keeps a key on disk in one place.
 * `undefined` when neither is set or the named file cannot be read, which is
 * the same as "App not configured" to every caller. */
export function resolveAppPrivateKey(
  config: Pick<UserConfig, "githubAppPrivateKey" | "githubAppPrivateKeyPath">,
): string | undefined {
  if (config.githubAppPrivateKey) return config.githubAppPrivateKey;
  if (!config.githubAppPrivateKeyPath) return undefined;
  try {
    return readTextFileSync(config.githubAppPrivateKeyPath);
  } catch {
    return undefined;
  }
}

/** `true` when a path is configured but the file is missing or unreadable,
 * so `serve` can warn at startup instead of looking silently unconfigured. */
export function appPrivateKeyFileMissing(
  config: Pick<UserConfig, "githubAppPrivateKey" | "githubAppPrivateKeyPath">,
): boolean {
  if (config.githubAppPrivateKey || !config.githubAppPrivateKeyPath) {
    return false;
  }
  try {
    readTextFileSync(config.githubAppPrivateKeyPath);
    return false;
  } catch {
    return true;
  }
}

/** Settings that hold a credential. Clearing one deletes it: its value is
 * never kept in `clearedSettings`. */
const SECRET_KEYS = [
  "token",
  "githubPat",
  "githubAppPrivateKey",
  "githubWebhookSecret",
  "githubOAuthClientSecret",
  "dashboardPasswordHash",
  "remoteToken",
  "remoteByok",
] as const satisfies readonly (keyof UserConfig)[];

/** Drops the secrets older releases kept in `clearedSettings`. */
function withoutClearedSecrets(config: UserConfig): UserConfig {
  if (!config.clearedSettings) return config;
  const cleared = { ...config.clearedSettings };
  for (const key of SECRET_KEYS) delete cleared[key];
  return {
    ...config,
    clearedSettings: Object.keys(cleared).length > 0 ? cleared : undefined,
  };
}

/** `serve` reads config.json on every job while `set` can write it from
 * another process, so the file is replaced whole and a reader never sees half
 * of it. config.json can hold an API token (see UserConfig.token), so it stays
 * readable only by the current user where the platform supports it. */
async function writeConfig(config: UserConfig): Promise<void> {
  await writeTextFileAtomic(
    configPath(),
    `${JSON.stringify(withoutClearedSecrets(config), null, 2)}\n`,
    { mode: 0o600 },
  );
}

/** Every change to config.json reads, changes and writes it under one lock, so
 * the dashboard and the CLI saving at the same time keep both changes. */
function withConfigLock<T>(fn: () => Promise<T>): Promise<T> {
  return withFileLock(
    configPath(),
    "The config file is locked by another co-maintainer process. Try again.",
    fn,
  );
}

/** Merges `patch` into `repos[repo]` in config.json, dropping undefined
 * fields. Never call this with a token or other secret. */
export async function writeRepoConfig(
  repo: string,
  patch: RepoConfig,
): Promise<void> {
  await withConfigLock(async () => {
    const config = readConfig();
    const repos = { ...config.repos };
    repos[repo] = Object.fromEntries(
      Object.entries({ ...repos[repo], ...patch }).filter(
        ([, value]) => value !== undefined,
      ),
    );
    await writeConfig({ ...config, repos });
  });
}

/** Drops `repos[repo]` from config.json. `clear` uses this so the repository
 * goes back to "never inited": the next run resolves its flags again. Returns
 * whether there was an entry to drop. */
export async function removeRepoConfig(repo: string): Promise<boolean> {
  return await withConfigLock(async () => {
    const config = readConfig();
    if (!config.repos || !(repo in config.repos)) return false;
    const repos = { ...config.repos };
    delete repos[repo];
    await writeConfig({
      ...config,
      repos: Object.keys(repos).length > 0 ? repos : undefined,
    });
    return true;
  });
}

/** Drops every per-repo entry. `clear all` forgets every repository it knows. */
export async function removeAllRepoConfig(): Promise<boolean> {
  return await withConfigLock(async () => {
    const config = readConfig();
    if (!config.repos || Object.keys(config.repos).length === 0) return false;
    await writeConfig({ ...config, repos: undefined });
    return true;
  });
}

/** Merges `patch` into the top-level (global, cross-repo) config,
 * used by `co-maintainer set`. This is the only path allowed to persist
 * a token. */
/** Fields that are not kept in `clearedSettings`: secrets, and bookkeeping
 * that is cleared as part of normal work, not by a person. */
const NOT_KEPT_WHEN_CLEARED = new Set<string>([
  ...SECRET_KEYS,
  "clearedSettings",
  "credentialsChangedAt",
  "remoteNoticeShownFor",
  "aiModelQuirks",
  "repos",
]);

export async function writeUserConfig(
  patch: Partial<UserConfig>,
): Promise<void> {
  await withConfigLock(async () => {
    const config = readConfig();
    // A setting that had a value and is cleared now is soft-deleted: it moves
    // to `clearedSettings`, which nothing reads, instead of disappearing.
    // Secrets are the exception, see `SECRET_KEYS`.
    const cleared = { ...config.clearedSettings };
    const now = new Date().toISOString();
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined || NOT_KEPT_WHEN_CLEARED.has(key)) continue;
      const previous = config[key as keyof UserConfig];
      if (previous === undefined) continue;
      cleared[key] = { value: previous, clearedAt: now };
    }
    const merged = Object.fromEntries(
      Object.entries({
        ...config,
        ...patch,
        ...(Object.keys(cleared).length > 0
          ? { clearedSettings: cleared }
          : {}),
      }).filter(([, value]) => value !== undefined),
    ) as UserConfig;
    await writeConfig(merged);
  });
}

export function prepareConfig(args: string[]): {
  config: UserConfig;
  envPath?: string;
} {
  const envArg = args.find((arg) => arg.startsWith("--env="));
  const envPath = envArg?.slice("--env=".length);
  if (envPath) loadEnvFile(envPath);
  return { config: readConfig(), envPath };
}
