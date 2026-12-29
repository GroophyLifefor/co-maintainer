import type { Options } from "../types.ts";
import { prepareConfig, savedTokenFor } from "../config.ts";
import {
  MAX_CONCURRENCY,
  MIN_CONCURRENCY,
  resolveConcurrency,
} from "../services/concurrency.ts";
import { getEnv } from "../util/runtime.ts";
import { askLine } from "./prompt.ts";
import { die } from "./error.ts";
import {
  AI_PROVIDERS,
  providerKeyEnv,
  rejectRetiredProvider,
} from "../ai/provider.ts";
import { availableModelSlugs } from "../ai/oauth/sign-in-with-chatgpt.ts";
import { detectRemoteRepo } from "../local/git_ops.ts";
import { canonicalRepoName } from "../util/repo_name.ts";
import { reviewBlockingFrom } from "../review/blocking.ts";
import { DiagramSettingError, diagramOptionsFrom } from "../review/diagram.ts";
import { agentInstructionsError } from "../knowledge/instruction_files.ts";
import {
  findCommand,
  type FlagSpec,
  renderCommandHelp,
  renderGlobalHelp,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./commands/registry.ts";

function numberOption(value: string, name: string): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) {
    die(`${name} must be a non-negative integer`);
  }
  return number;
}

export const PARSED_COMMANDS = [
  "probe",
  "init",
  "sync",
  "remake",
  "review",
  "estimate",
  "add",
] as const;

/** The flags the command's registry entry lists, the only ones it accepts. */
function flagsOf(command: string): FlagSpec[] {
  return findCommand(command)?.groups.flatMap((group) => group.flags) ?? [];
}

/** Whether `arg` is a listed flag in the form it takes: `--name=value` with a
 * value, `--name` alone without one. */
function accepts(command: string, arg: string): boolean {
  const [head, ...value] = arg.split("=");
  return flagsOf(command).some(
    (flag) =>
      head === `--${flag.name}` &&
      (flag.value !== undefined) === value.length > 0,
  );
}

const needsOrg = (command: string) =>
  `${command} needs an organisation: --org <org>`;

/** An organisation command names no repository: its arguments, with
 * `--org <org>` joined into `--org=<org>`, and the organisation. */
function orgArgs(
  command: "estimate" | "add",
  args: string[],
): { org: string; rest: string[] } {
  const flags = flagsOf(command);
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const next = args[i + 1];
    if (args[i] === "--org" && next && !next.startsWith("-")) {
      rest.push(`--org=${next}`);
      i++;
    } else rest.push(args[i]);
  }
  for (const arg of rest) {
    const [flag, ...value] = arg.split("=");
    const spec = flags.find((item) => flag === `--${item.name}`);
    if (spec?.value !== undefined) {
      // Alone, spaced from its value, or with nothing after `=`.
      if (value.join("=")) continue;
      die(
        spec.name === "org"
          ? needsOrg(command)
          : `--${spec.name} needs a value after "=": --${spec.name}=<value>`,
      );
    }
    if (accepts(command, arg)) continue;
    if (spec) die(`${flag} takes no value`);
    die(unknownOptionMessage(arg, command));
  }
  const org = rest.find((arg) => arg.startsWith("--org="))?.slice(6);
  if (!org || !/^[A-Za-z0-9_.-]+$/.test(org)) {
    die(needsOrg(command));
  }
  return { org, rest };
}

let cliInteractive = true;

/** `--json` must not prompt. */
export function setCliInteractive(value: boolean): void {
  cliInteractive = value;
}

/** The current setting, so a test can put back what it found. */
export function isCliInteractive(): boolean {
  return cliInteractive;
}

async function ask(
  label: string,
  fallback?: string,
  required = false,
): Promise<string> {
  // No terminal to ask in, with or without `--json`: the same default either
  // way, so the outcome never depends on the output format.
  if (!cliInteractive || process.stdin.isTTY !== true) {
    if (fallback !== undefined && fallback !== "") return fallback;
    die(
      `Missing ${label}. Pass it as a CLI option when running without an interactive terminal`,
    );
  }
  const value = await askLine(label, fallback);
  if (required && !value) die(`${label} is required`);
  return value;
}

type Config = ReturnType<typeof prepareConfig>["config"];
type RepoConfig = NonNullable<Config["repos"]>[string];
type PrState = "open" | "closed" | "merged";

function env(name: string): string | undefined {
  return getEnv(name);
}

/** Prints the help, or stops on an unknown command. */
function checkCommand(
  command: string | undefined,
  repo: string | undefined,
  rest: string[],
): asserts command is string {
  if (
    !command ||
    command === "help" ||
    command === "--help" ||
    command === "-h" ||
    repo === "--help" ||
    repo === "-h"
  ) {
    console.log(renderGlobalHelp());
    process.exit(0);
  }
  if (!PARSED_COMMANDS.includes(command as (typeof PARSED_COMMANDS)[number])) {
    die(unknownCommandMessage(command));
  }
  if (rest.includes("--help") || rest.includes("-h")) {
    console.log(renderCommandHelp(command) ?? renderGlobalHelp());
    process.exit(0);
  }
  if (repo === "--help" || repo === "-h") {
    console.log(renderCommandHelp(command) ?? renderGlobalHelp());
    process.exit(0);
  }
}

/** The repository or organisation the command runs on, and the arguments that
 * are left after it. */
async function resolveRepository(
  command: string,
  args: string[],
): Promise<{ repoName: string; org: string | undefined; rest: string[] }> {
  let repoName: string | undefined = args[1];
  let rest = args.slice(2);
  // `probe` (and only probe, for now) may omit the repo and let the current
  // directory's git remote name it.
  let org: string | undefined;
  if (command === "estimate" || command === "add") {
    ({ org, rest } = orgArgs(command, args.slice(1)));
    // No repository is named, so no repository's saved settings apply.
    repoName = `${org}/*`;
  }
  if ((!repoName || repoName.startsWith("-")) && command === "probe") {
    repoName = await detectRemoteRepo(process.cwd());
  }
  if (!repoName || !/^[^/]+\/[^/]+$/.test(repoName)) {
    die("Repository must look like owner/repo");
  }
  if (!org) repoName = canonicalRepoName(repoName);
  return { repoName, org, rest };
}

/** The saved config, and the defaults remembered for this repository. */
function readDefaults(args: string[], repoName: string) {
  const { config, envPath } = prepareConfig(args);
  const configDefault = config.defaults ?? {};
  // Remembered from a prior `init`/`remake` on this exact repo, never a
  // secret, so it can safely fill in everything except the API token.
  const repoConfig: RepoConfig = config.repos?.[repoName] ?? {};
  const reviewBlocking = reviewBlockingFrom(
    env("CO_MAINTAINER_REVIEW_BLOCKING") ??
      repoConfig.reviewBlocking ??
      config.reviewBlocking,
  );
  return { config, envPath, configDefault, repoConfig, reviewBlocking };
}

/** `review` may name a pull request before its flags. It is taken off `rest`. */
function takePrNumber(command: string, rest: string[]): number | undefined {
  if (command !== "review") return undefined;
  const rawNumber = rest[0];
  if (!rawNumber || !/^\d+$/.test(rawNumber)) return undefined;
  rest.shift();
  return Number(rawNumber);
}

/** Naming any include flag turns the others off. Naming none keeps the saved
 * choice, which is on by default. */
function includeFlags(rest: string[], repoConfig: RepoConfig) {
  const includeNames = [
    "include-codebase",
    "include-pull-requests",
    "include-pull-request-changes",
    "include-commit-history",
    "include-how-repo-works",
  ];
  const explicitlyIncluded = rest.some((arg) =>
    includeNames.some((name) => arg === `--${name}`),
  );
  const includeKeys = {
    "include-codebase": "includeCodebase",
    "include-pull-requests": "includePullRequests",
    "include-pull-request-changes": "includePullRequestChanges",
    "include-commit-history": "includeCommitHistory",
    "include-how-repo-works": "includeHowRepoWorks",
  } as const;
  const enabled = (name: keyof typeof includeKeys) =>
    explicitlyIncluded
      ? rest.includes(`--${name}`)
      : (repoConfig[includeKeys[name]] ?? true);
  return {
    includeCodebase: enabled("include-codebase"),
    includePullRequests: enabled("include-pull-requests"),
    includePullRequestChanges: enabled("include-pull-request-changes"),
    includeCommitHistory: enabled("include-commit-history"),
    includeHowRepoWorks: enabled("include-how-repo-works"),
  };
}

function text(rest: string[], name: string): string | undefined {
  return rest
    .find((item) => item.startsWith(`--${name}=`))
    ?.slice(name.length + 3);
}

function value(rest: string[], name: string): number | undefined {
  const arg = rest.find((item) => item.startsWith(`--${name}=`));
  return arg
    ? numberOption(arg.slice(name.length + 3), `--${name}`)
    : undefined;
}

function concurrencyValue(
  rest: string[],
  name: string,
  fallback: number,
): number {
  const raw = text(rest, name);
  if (raw === undefined) return fallback;
  const number = Number(raw);
  if (
    raw.trim() === "" ||
    !Number.isInteger(number) ||
    number < MIN_CONCURRENCY ||
    number > MAX_CONCURRENCY
  ) {
    die(
      `--${name} must be an integer between ${MIN_CONCURRENCY} and ${MAX_CONCURRENCY}`,
    );
  }
  return number;
}

function prStateOption(
  rest: string[],
  saved: PrState[] | undefined,
): PrState[] | undefined {
  const raw = text(rest, "pr-state");
  if (raw === undefined) return saved && saved.length > 0 ? saved : undefined;
  const allowed = ["open", "closed", "merged"] as const;
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (
    parts.length === 0 ||
    parts.some((part) => !allowed.includes(part as (typeof allowed)[number]))
  ) {
    die("pr-state must be a comma-separated list of: open, closed, merged");
  }
  return [...new Set(parts)] as PrState[];
}

function excludePrsOption(rest: string[]): number[] | undefined {
  const raw = text(rest, "exclude-pr");
  if (raw === undefined) return undefined;
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0 || parts.some((part) => !/^[1-9]\d*$/.test(part))) {
    die("--exclude-pr must be a comma-separated list of pull request numbers");
  }
  return [...new Set(parts.map(Number))].sort((a, b) => a - b);
}

function choice<T extends string>(
  rest: string[],
  name: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const raw = text(rest, name);
  if (!raw) return fallback;
  if (!allowed.includes(raw as T)) {
    die(`${name} must be one of: ${allowed.join(", ")}`);
  }
  return raw as T;
}

function rejectUnknownFlags(command: string, rest: string[]): void {
  for (const arg of rest) {
    if (arg.startsWith("--") && !accepts(command, arg)) {
      die(unknownOptionMessage(arg, command));
    }
  }
}

/** Only `review` takes the diagram flags. The repository's stored choice is
 * read the same way, so a bad stored value stops the run and names itself. */
function diagramFlags(
  command: string,
  rest: string[],
  repoConfig: RepoConfig,
  repoName: string,
): ReturnType<typeof diagramOptionsFrom> {
  if (command !== "review") return {};
  try {
    return diagramOptionsFrom(
      {
        runtime: text(rest, "diagram-runtime"),
        server: text(rest, "plantuml-server"),
        format: text(rest, "plantuml-output-format"),
      },
      repoConfig,
      repoName,
    );
  } catch (error) {
    if (error instanceof DiagramSettingError) die(error.message);
    throw error;
  }
}

/** `--json` must not prompt. `review` strips the flag before this parse and
 * sets the same switch itself. */
function jsonFlag(rest: string[]): boolean {
  const json = rest.includes("--json");
  if (json) setCliInteractive(false);
  // `probe --run` would print the probe and then the init on one stdout, which
  // is not one JSON document.
  if (json && rest.includes("--run")) {
    die("--run cannot be used with --json");
  }
  return json;
}

/** The provider asked for on the command line, and the saved one. */
function configuredProvider(
  rest: string[],
  config: Config,
  repoConfig: RepoConfig,
) {
  const explicitAi = rest.some((arg) => arg.startsWith("--ai="));
  const experimentalSiwc = rest.includes("--experimental-siwc");
  if (experimentalSiwc && explicitAi) {
    die("--experimental-siwc cannot be combined with --ai");
  }
  // The last init's values come after the account's, the same order serve
  // uses (`resolveRepoSettings`).
  const lastInit = repoConfig.initFallback ?? {};
  const configuredAiRaw =
    env("CO_MAINTAINER_AI") ?? repoConfig.ai ?? config.ai ?? lastInit.ai;
  rejectRetiredProvider(configuredAiRaw);
  if (
    configuredAiRaw &&
    !(AI_PROVIDERS as readonly string[]).includes(configuredAiRaw)
  ) {
    die(
      `CO_MAINTAINER_AI/config.ai must be one of: ${AI_PROVIDERS.join(", ")}`,
    );
  }
  const configuredAi = configuredAiRaw as Options["ai"] | undefined;
  return { explicitAi, experimentalSiwc, lastInit, configuredAi };
}

/** How GitHub is read, and the token for it. */
function githubAccess(
  command: string,
  prNumber: number | undefined,
  rest: string[],
  config: Config,
  repoConfig: RepoConfig,
) {
  const configuredAuthRaw =
    env("CO_MAINTAINER_AUTH") ??
    repoConfig.auth ??
    config.auth ??
    repoConfig.initFallback?.auth;
  if (configuredAuthRaw && !["gh", "pat"].includes(configuredAuthRaw)) {
    die("CO_MAINTAINER_AUTH/config.auth must be gh or pat");
  }
  // A pull request review reads GitHub through gh only. A saved `auth=pat`
  // is for init, sync and the server, so it is not used here, as the docs
  // say. An explicit --auth=pat on the command line is still refused.
  const configuredAuth = (
    command === "review" && prNumber !== undefined
      ? undefined
      : configuredAuthRaw
  ) as Options["auth"] | undefined;
  const auth = choice(rest, "auth", ["gh", "pat"], configuredAuth ?? "gh");
  const githubPat =
    text(rest, "github-pat") ??
    env("GITHUB_TOKEN") ??
    env("GH_TOKEN") ??
    config.githubPat;
  if (auth === "pat" && !githubPat) {
    die(
      "--auth=pat requires a GitHub token. Pass --github-pat=..., set GITHUB_TOKEN/GH_TOKEN, " +
        "or run: co-maintainer set --github-pat=...",
    );
  }
  return { auth, githubPat };
}

// These never ask for a key or a model: two only read, and `add` takes the
// saved ones.
const isReadOnly = (command: string) =>
  command === "probe" || command === "estimate" || command === "add";

/** The provider this run uses, asked for when nothing names one. */
async function chooseProvider(
  command: string,
  rest: string[],
  provider: ReturnType<typeof configuredProvider>,
): Promise<NonNullable<Options["ai"]>> {
  const { explicitAi, experimentalSiwc, configuredAi } = provider;
  rejectRetiredProvider(text(rest, "ai"));
  const ai = choice(rest, "ai", AI_PROVIDERS, configuredAi ?? "none");
  if (experimentalSiwc) return ai;
  if (command === "review") {
    // Review was pinned to OpenRouter only so Hetzner never wrote one.
    // Hetzner is gone, so review follows the configured provider. With none
    // set it stays on OpenRouter, which every review before this one used.
    if (ai !== "none") return ai;
    if (explicitAi) {
      die(
        `review needs an AI provider. Pass --ai=${AI_PROVIDERS.filter((p) => p !== "none").join("|")}`,
      );
    }
    return "openrouter";
  }
  if (explicitAi || configuredAi || isReadOnly(command)) return ai;
  const selected = await ask(
    `AI provider (${AI_PROVIDERS.filter((p) => p !== "none").join("|")})`,
    "openrouter",
  );
  rejectRetiredProvider(selected);
  if (!(AI_PROVIDERS as readonly string[]).includes(selected)) {
    die(`AI provider must be one of: ${AI_PROVIDERS.join(", ")}`);
  }
  return selected as NonNullable<Options["ai"]>;
}

/** The key and the two models, from the flags, the environment and the saved
 * settings, then asked for where the command needs them. */
async function aiSettings(
  command: string,
  rest: string[],
  ai: NonNullable<Options["ai"]>,
  provider: ReturnType<typeof configuredProvider>,
  config: Config,
  repoConfig: RepoConfig,
) {
  const { experimentalSiwc, lastInit } = provider;
  let aiToken =
    text(rest, "token") ??
    // `--ai-key` is the same key under its own name, as `set` takes it.
    text(rest, "ai-key") ??
    env("CO_MAINTAINER_TOKEN") ??
    providerKeyEnv(ai, env) ??
    savedTokenFor(config, ai);
  // The OPENROUTER_ names would hand an OpenRouter model id to another
  // provider, so they only count when OpenRouter is the one running.
  const openRouterModelEnv = (name: string): string | undefined =>
    ai === "openrouter" ? env(name) : undefined;
  let lowModel =
    text(rest, "low-model") ??
    openRouterModelEnv("OPENROUTER_LOW_MODEL") ??
    env("LOW_MODEL") ??
    repoConfig.lowModel ??
    config.lowModel ??
    (ai === lastInit.ai ? lastInit.lowModel : undefined);
  let highModel =
    text(rest, "high-model") ??
    openRouterModelEnv("OPENROUTER_HIGH_MODEL") ??
    env("HIGH_MODEL") ??
    repoConfig.highModel ??
    config.highModel ??
    (ai === lastInit.ai ? lastInit.highModel : undefined);
  if (experimentalSiwc) {
    // No API key: the OAuth credentials cover the run. The models still come
    // from the user, but the account's own list is shown first so the value
    // is easy to pick, and it is shown again on a bad model.
    if (command !== "probe" && (!lowModel || !highModel)) {
      const slugs = await availableModelSlugs().catch(() => [] as string[]);
      if (slugs.length) console.log(`ChatGPT models: ${slugs.join(", ")}`);
    }
    lowModel ??= await ask("low model", undefined, true);
    highModel ??= await ask("high model", undefined, true);
  } else if (command === "review") {
    // A local openai-compatible server may need no key, so it is not asked.
    if (ai !== "openai-compatible") {
      aiToken ??= await ask(`${ai} API key`, undefined, true);
    }
    // Review summarizes large files with the low model, so it needs one just
    // as init and sync do. Without a default to fall back on, ask here too.
    lowModel ??= await ask("low model", undefined, true);
    highModel ??= await ask("high model", undefined, true);
  } else if (ai !== "none" && !isReadOnly(command)) {
    // No house pick for any provider: models go stale and a shipped build
    // cannot fetch a fresher one, so the model to use is the user's call,
    // set once in config or passed every time (Murat, 2026-09-28).
    if (ai !== "openai-compatible") {
      aiToken ??= await ask(`${ai} API key`, undefined, true);
    }
    lowModel ??= await ask("low model", undefined, true);
    highModel ??= await ask("high model", undefined, true);
  }
  if (
    !experimentalSiwc &&
    command !== "review" &&
    ai !== "none" &&
    (!lowModel || !highModel || (!aiToken && ai !== "openai-compatible"))
  ) {
    die(
      "--token, --low-model, and --high-model are required when AI is enabled",
    );
  }
  return { aiToken, lowModel, highModel };
}

/** The agent instructions pattern and size limit, checked when a flag sets
 * them. */
function agentInstructionSettings(rest: string[], repoConfig: RepoConfig) {
  // A blank value is kept: it turns the instructions off and is remembered
  // that way, unlike a missing flag, which keeps the saved value.
  const agentInstructionsFlag = text(rest, "agent-instructions");
  const agentInstructions =
    agentInstructionsFlag ?? repoConfig.agentInstructions;
  if (agentInstructionsFlag !== undefined && agentInstructionsFlag.trim()) {
    const error = agentInstructionsError(agentInstructionsFlag);
    if (error) {
      die(`--agent-instructions is not a valid regular expression: ${error}`);
    }
  }
  const rawMaxChars = text(rest, "agent-instructions-max-chars");
  if (
    rawMaxChars !== undefined &&
    (rawMaxChars.trim() === "" || !Number.isInteger(Number(rawMaxChars)))
  ) {
    die("--agent-instructions-max-chars must be an integer");
  }
  return {
    agentInstructions,
    agentInstructionsMaxChars:
      rawMaxChars !== undefined
        ? Number(rawMaxChars)
        : repoConfig.agentInstructionsMaxChars,
  };
}

/** What the earlier steps settled, for `buildOptions`. */
type Parsed = ReturnType<typeof readDefaults> &
  ReturnType<typeof githubAccess> &
  Awaited<ReturnType<typeof aiSettings>> &
  ReturnType<typeof agentInstructionSettings> & {
    command: string;
    repoName: string;
    org: string | undefined;
    rest: string[];
    prNumber: number | undefined;
    excludePrs: number[] | undefined;
    diagram: ReturnType<typeof diagramOptionsFrom>;
    json: boolean;
    experimentalSiwc: boolean;
    ai: NonNullable<Options["ai"]>;
  };

function buildOptions(parsed: Parsed): Options {
  const { command, repoName, org, rest, repoConfig, configDefault } = parsed;
  const resolvedConcurrency = resolveConcurrency(repoName, parsed.config);
  return {
    command: command === "sync" ? "remake" : (command as Options["command"]),
    repo: repoName,
    ...(org ? { org, all: rest.includes("--all") } : {}),
    ...(rest.includes("--yes") ? { yes: true } : {}),
    prNumber: parsed.prNumber,
    debug: rest.includes("--debug"),
    logTime: rest.includes("--log-time"),
    ...(rest.includes("--full-guide") ? { fullGuide: true } : {}),
    reviewUpstream: rest.includes("--review-upstream"),
    run: rest.includes("--run"),
    ...(parsed.json ? { json: true } : {}),
    useCodegraph:
      command === "review" ? !rest.includes("--disable-codegraph") : false,
    envPath: parsed.envPath,
    improveMatrix: value(rest, "improve-matrix") ?? 1,
    ghConcurrent: concurrencyValue(
      rest,
      "gh-concurrent",
      resolvedConcurrency.gh,
    ),
    aiConcurrent: concurrencyValue(
      rest,
      "ai-concurrent",
      resolvedConcurrency.ai,
    ),
    auth: parsed.auth,
    githubPat: parsed.githubPat,
    ai: parsed.ai,
    aiToken: parsed.aiToken,
    ...(parsed.experimentalSiwc ? { experimentalSiwc: true } : {}),
    lowModel: parsed.lowModel,
    highModel: parsed.highModel,
    synthesisVersion: 17,
    ...includeFlags(rest, repoConfig),
    // `--no-only-request-changed-pr` turns a saved `true` off for this run.
    onlyRequestChangedPr: rest.includes("--no-only-request-changed-pr")
      ? false
      : rest.includes("--only-request-changed-pr") ||
        repoConfig.onlyRequestChangedPr === true,
    prState: prStateOption(rest, repoConfig.prState),
    maxCommits:
      value(rest, "max-commits") ??
      repoConfig.maxCommits ??
      configDefault.maxCommits,
    maxPrMonths:
      value(rest, "max-pr-months") ??
      repoConfig.maxPrMonths ??
      configDefault.maxPrMonths,
    ...(parsed.excludePrs ? { excludePrs: parsed.excludePrs } : {}),
    maxPullRequestChangeLines:
      value(rest, "max-pull-request-change-lines") ??
      repoConfig.maxPullRequestChangeLines ??
      configDefault.maxPullRequestChangeLines,
    maxComments: value(rest, "max-comment") ?? repoConfig.maxComments,
    agentInstructions: parsed.agentInstructions,
    agentInstructionsMaxChars: parsed.agentInstructionsMaxChars,
    reviewBlocking: parsed.reviewBlocking,
    reviewSystemPrompt: repoConfig.reviewSystemPrompt,
    ...parsed.diagram,
  };
}

export async function parseArgs(args: string[]): Promise<Options> {
  const [command, repo, ...tail] = args;
  checkCommand(command, repo, tail);
  const { repoName, org, rest } = await resolveRepository(command, args);
  const defaults = readDefaults(args, repoName);
  const { config, repoConfig } = defaults;
  const prNumber = takePrNumber(command, rest);
  rejectUnknownFlags(command, rest);
  // Only `init` lists `--exclude-pr`, so the check above stops it elsewhere.
  const excludePrs = excludePrsOption(rest);
  const diagram = diagramFlags(command, rest, repoConfig, repoName);
  const json = jsonFlag(rest);
  const provider = configuredProvider(rest, config, repoConfig);
  const access = githubAccess(command, prNumber, rest, config, repoConfig);
  const ai = await chooseProvider(command, rest, provider);
  const models = await aiSettings(
    command,
    rest,
    ai,
    provider,
    config,
    repoConfig,
  );
  return buildOptions({
    ...defaults,
    ...access,
    ...models,
    ...agentInstructionSettings(rest, repoConfig),
    command,
    repoName,
    org,
    rest,
    prNumber,
    excludePrs,
    diagram,
    json,
    experimentalSiwc: provider.experimentalSiwc,
    ai,
  });
}
