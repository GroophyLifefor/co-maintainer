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
  renderCommandHelp,
  renderGlobalHelp,
  unknownCommandMessage,
  unknownOptionMessage,
} from "./commands/registry.ts";

const REVIEW_DIAGRAM_FLAGS = [
  "diagram-runtime",
  "plantuml-server",
  "plantuml-output-format",
];

function numberOption(value: string, name: string): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) {
    die(`${name} must be a non-negative integer`);
  }
  return number;
}

const commands = [
  "probe",
  "init",
  "sync",
  "remake",
  "review",
  "estimate",
  "add",
] as const;

/** The commands that take an organisation instead of a repository, with the
 * flags each takes a value for, and its switches. */
const ORG_FLAGS = {
  estimate: {
    values: [
      "org",
      "env",
      "gh-concurrent",
      "ai-concurrent",
      "auth",
      "github-pat",
      "ai",
      "token",
      "ai-key",
      "low-model",
      "high-model",
    ],
    switches: ["--all", "--json", "--debug", "--log-time"],
  },
  // No AI flags: the queued inits use the saved settings.
  add: {
    values: [
      "org",
      "env",
      "gh-concurrent",
      "ai-concurrent",
      "auth",
      "github-pat",
    ],
    switches: ["--all", "--yes", "--debug", "--log-time"],
  },
};

const needsOrg = (command: string) =>
  `${command} needs an organisation: --org <org>`;

/** An organisation command names no repository: its arguments, with
 * `--org <org>` joined into `--org=<org>`, and the organisation. */
function orgArgs(
  command: keyof typeof ORG_FLAGS,
  args: string[],
): { org: string; rest: string[] } {
  const { values, switches } = ORG_FLAGS[command];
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
    const name = values.find((item) => flag === `--${item}`);
    if (name) {
      // Alone, spaced from its value, or with nothing after `=`.
      if (value.join("=")) continue;
      die(
        name === "org"
          ? needsOrg(command)
          : `--${name} needs a value after "=": --${name}=<value>`,
      );
    }
    if (switches.includes(arg)) continue;
    if (switches.includes(flag)) die(`${flag} takes no value`);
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

export async function parseArgs(args: string[]): Promise<Options> {
  const [command, repo, ...tail] = args;
  let rest = tail;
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
  if (!commands.includes(command as (typeof commands)[number])) {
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
  // `probe` (and only probe, for now) may omit the repo and let the current
  // directory's git remote name it.
  let repoName = repo;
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

  const { config, envPath } = prepareConfig(args);
  const env = (name: string): string | undefined => getEnv(name);
  const configDefault = config.defaults ?? {};
  // Remembered from a prior `init`/`remake` on this exact repo, never a
  // secret, so it can safely fill in everything except the API token.
  const repoConfig = config.repos?.[repoName] ?? {};
  const reviewBlocking = reviewBlockingFrom(
    env("CO_MAINTAINER_REVIEW_BLOCKING") ??
      repoConfig.reviewBlocking ??
      config.reviewBlocking,
  );

  let prNumber: number | undefined;
  if (command === "review") {
    const rawNumber = rest[0];
    if (rawNumber && /^\d+$/.test(rawNumber)) {
      rest.shift();
      prNumber = Number(rawNumber);
    }
  }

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
  const value = (name: string): number | undefined => {
    const arg = rest.find((item) => item.startsWith(`--${name}=`));
    return arg
      ? numberOption(arg.slice(name.length + 3), `--${name}`)
      : undefined;
  };
  const concurrencyValue = (name: string, fallback: number): number => {
    const arg = rest.find((item) => item.startsWith(`--${name}=`));
    if (!arg) return fallback;
    const raw = arg.slice(name.length + 3);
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
  };
  const text = (name: string): string | undefined =>
    rest.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3);
  const prStateOption = (
    args: string[],
    saved: ("open" | "closed" | "merged")[] | undefined,
  ): ("open" | "closed" | "merged")[] | undefined => {
    const prefix = "--pr-state=";
    const raw = args
      .find((arg) => arg.startsWith(prefix))
      ?.slice(prefix.length);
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
    return [...new Set(parts)] as ("open" | "closed" | "merged")[];
  };
  const choice = <T extends string>(
    name: string,
    allowed: readonly T[],
    fallback: T,
  ): T => {
    const prefix = `--${name}=`;
    const raw = rest
      .find((arg) => arg.startsWith(prefix))
      ?.slice(prefix.length);
    if (!raw) return fallback;
    if (!allowed.includes(raw as T)) {
      die(`${name} must be one of: ${allowed.join(", ")}`);
    }
    return raw as T;
  };

  for (const arg of rest) {
    const known =
      includeNames.some((name) => arg === `--${name}`) ||
      [
        ...(org ? ["org"] : []),
        "max-commits",
        "max-pr-months",
        "max-pull-request-change-lines",
        "max-comment",
        "pr-state",
        "improve-matrix",
        "env",
        "gh-concurrent",
        "ai-concurrent",
        "auth",
        "ai",
        "token",
        "ai-key",
        "github-pat",
        "low-model",
        "high-model",
        ...(command === "review" ? REVIEW_DIAGRAM_FLAGS : []),
        "agent-instructions",
        "agent-instructions-max-chars",
      ].some((name) => arg.startsWith(`--${name}=`));
    if (arg === "--codegraph") die("Unknown option: --codegraph");
    if (
      arg === "--debug" ||
      arg === "--log-time" ||
      arg === "--review-upstream" ||
      arg === "--disable-codegraph" ||
      arg === "--run" ||
      arg === "--json" ||
      arg === "--only-request-changed-pr" ||
      arg === "--no-only-request-changed-pr" ||
      arg === "--full-guide" ||
      arg === "--experimental-siwc" ||
      (arg === "--all" && org) ||
      (arg === "--yes" && command === "add")
    )
      continue;
    if (arg.startsWith("--") && !known) die(unknownOptionMessage(arg, command));
  }
  // Only `review` takes the diagram flags. The repository's stored choice is
  // read the same way, so a bad stored value stops the run and names itself.
  let diagram: ReturnType<typeof diagramOptionsFrom> = {};
  if (command === "review") {
    try {
      diagram = diagramOptionsFrom(
        {
          runtime: text("diagram-runtime"),
          server: text("plantuml-server"),
          format: text("plantuml-output-format"),
        },
        repoConfig,
        repoName,
      );
    } catch (error) {
      if (error instanceof DiagramSettingError) die(error.message);
      throw error;
    }
  }
  // `--json` must not prompt. `review` strips the flag before this parse and
  // sets the same switch itself.
  const json = rest.includes("--json");
  if (json) setCliInteractive(false);
  // `probe --run` would print the probe and then the init on one stdout, which
  // is not one JSON document.
  if (json && rest.includes("--run")) {
    die("--run cannot be used with --json");
  }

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
  // These never ask for a key or a model: two only read, and `add` takes the
  // saved ones.
  const readOnly =
    command === "probe" || command === "estimate" || command === "add";
  const configuredAi = configuredAiRaw as Options["ai"] | undefined;
  const configuredAuthRaw =
    env("CO_MAINTAINER_AUTH") ??
    repoConfig.auth ??
    config.auth ??
    lastInit.auth;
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
  const auth = choice("auth", ["gh", "pat"], configuredAuth ?? "gh");
  const githubPat =
    text("github-pat") ??
    env("GITHUB_TOKEN") ??
    env("GH_TOKEN") ??
    config.githubPat;
  if (auth === "pat" && !githubPat) {
    die(
      "--auth=pat requires a GitHub token. Pass --github-pat=..., set GITHUB_TOKEN/GH_TOKEN, " +
        "or run: co-maintainer set --github-pat=...",
    );
  }
  rejectRetiredProvider(text("ai"));
  let ai = choice("ai", AI_PROVIDERS, configuredAi ?? "none");
  if (!experimentalSiwc) {
    if (command === "review") {
      // Review was pinned to OpenRouter only so Hetzner never wrote one.
      // Hetzner is gone, so review follows the configured provider. With none
      // set it stays on OpenRouter, which every review before this one used.
      if (ai === "none") {
        if (explicitAi) {
          die(
            `review needs an AI provider. Pass --ai=${AI_PROVIDERS.filter((p) => p !== "none").join("|")}`,
          );
        }
        ai = "openrouter";
      }
    } else if (!explicitAi && !configuredAi && !readOnly) {
      const selected = await ask(
        `AI provider (${AI_PROVIDERS.filter((p) => p !== "none").join("|")})`,
        "openrouter",
      );
      rejectRetiredProvider(selected);
      if (!(AI_PROVIDERS as readonly string[]).includes(selected)) {
        die(`AI provider must be one of: ${AI_PROVIDERS.join(", ")}`);
      }
      ai = selected as Options["ai"];
    }
  }
  let aiToken =
    text("token") ??
    // `--ai-key` is the same key under its own name, as `set` takes it.
    text("ai-key") ??
    env("CO_MAINTAINER_TOKEN") ??
    providerKeyEnv(ai, env) ??
    savedTokenFor(config, ai);
  // The OPENROUTER_ names would hand an OpenRouter model id to another
  // provider, so they only count when OpenRouter is the one running.
  const openRouterModelEnv = (name: string): string | undefined =>
    ai === "openrouter" ? env(name) : undefined;
  let lowModel =
    text("low-model") ??
    openRouterModelEnv("OPENROUTER_LOW_MODEL") ??
    env("LOW_MODEL") ??
    repoConfig.lowModel ??
    config.lowModel ??
    (ai === lastInit.ai ? lastInit.lowModel : undefined);
  let highModel =
    text("high-model") ??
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
  } else if (ai !== "none" && !readOnly) {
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

  // A blank value is kept: it turns the instructions off and is remembered
  // that way, unlike a missing flag, which keeps the saved value.
  const agentInstructionsFlag = text("agent-instructions");
  const agentInstructions =
    agentInstructionsFlag ?? repoConfig.agentInstructions;
  if (agentInstructionsFlag !== undefined && agentInstructionsFlag.trim()) {
    const error = agentInstructionsError(agentInstructionsFlag);
    if (error) {
      die(`--agent-instructions is not a valid regular expression: ${error}`);
    }
  }
  const rawMaxChars = text("agent-instructions-max-chars");
  if (
    rawMaxChars !== undefined &&
    (rawMaxChars.trim() === "" || !Number.isInteger(Number(rawMaxChars)))
  ) {
    die("--agent-instructions-max-chars must be an integer");
  }

  const resolvedConcurrency = resolveConcurrency(repoName, config);
  return {
    command: command === "sync" ? "remake" : (command as Options["command"]),
    repo: repoName,
    ...(org ? { org, all: rest.includes("--all") } : {}),
    ...(rest.includes("--yes") ? { yes: true } : {}),
    prNumber,
    debug: rest.includes("--debug"),
    logTime: rest.includes("--log-time"),
    ...(rest.includes("--full-guide") ? { fullGuide: true } : {}),
    reviewUpstream: rest.includes("--review-upstream"),
    run: rest.includes("--run"),
    ...(json ? { json: true } : {}),
    useCodegraph:
      command === "review" ? !rest.includes("--disable-codegraph") : false,
    envPath,
    improveMatrix: value("improve-matrix") ?? 1,
    ghConcurrent: concurrencyValue("gh-concurrent", resolvedConcurrency.gh),
    aiConcurrent: concurrencyValue("ai-concurrent", resolvedConcurrency.ai),
    auth,
    githubPat,
    ai,
    aiToken,
    ...(experimentalSiwc ? { experimentalSiwc: true } : {}),
    lowModel,
    highModel,
    synthesisVersion: 17,
    includeCodebase: enabled("include-codebase"),
    includePullRequests: enabled("include-pull-requests"),
    includePullRequestChanges: enabled("include-pull-request-changes"),
    includeCommitHistory: enabled("include-commit-history"),
    includeHowRepoWorks: enabled("include-how-repo-works"),
    // `--no-only-request-changed-pr` turns a saved `true` off for this run.
    onlyRequestChangedPr: rest.includes("--no-only-request-changed-pr")
      ? false
      : rest.includes("--only-request-changed-pr") ||
        repoConfig.onlyRequestChangedPr === true,
    prState: prStateOption(rest, repoConfig.prState),
    maxCommits:
      value("max-commits") ?? repoConfig.maxCommits ?? configDefault.maxCommits,
    maxPrMonths:
      value("max-pr-months") ??
      repoConfig.maxPrMonths ??
      configDefault.maxPrMonths,
    maxPullRequestChangeLines:
      value("max-pull-request-change-lines") ??
      repoConfig.maxPullRequestChangeLines ??
      configDefault.maxPullRequestChangeLines,
    maxComments: value("max-comment") ?? repoConfig.maxComments,
    agentInstructions,
    agentInstructionsMaxChars:
      rawMaxChars !== undefined
        ? Number(rawMaxChars)
        : repoConfig.agentInstructionsMaxChars,
    reviewBlocking,
    reviewSystemPrompt: repoConfig.reviewSystemPrompt,
    ...diagram,
  };
}
