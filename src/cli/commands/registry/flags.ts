/** Flag groups and builders more than one command's spec shares. */
import { AI_PROVIDERS } from "../../../ai/provider.ts";
import type { FlagGroup, FlagSpec } from "../registry.ts";

export const OUTPUT_FLAGS: FlagGroup = {
  title: "Output and diagnostics",
  flags: [
    {
      name: "json",
      description: "Print machine-readable JSON instead of prose.",
    },
    { name: "debug", description: "Print the underlying gh and HTTP calls." },
    { name: "log-time", description: "Print how long each phase took." },
    {
      name: "env",
      value: "PATH",
      description:
        "Read environment variables from a .env file first. A variable already set wins.",
    },
  ],
};

/** `serve` runs until stopped and prints no result, so it has no `--json`. */
export const SERVE_OUTPUT_FLAGS: FlagGroup = {
  title: OUTPUT_FLAGS.title,
  flags: [
    {
      name: "debug",
      description:
        "Turn on the /__ui component gallery. CM_DEBUG=1 does the same.",
    },
  ],
};

/** `review` alone can print for a CI run. */
export const REVIEW_OUTPUT_FLAGS: FlagGroup = {
  title: OUTPUT_FLAGS.title,
  flags: [
    ...OUTPUT_FLAGS.flags,
    {
      name: "output",
      value: "github",
      description:
        "Print GitHub workflow annotations and write the job summary instead of prose. Cannot be used with --json.",
    },
    {
      name: "include-extension-markdowns",
      description:
        "With --json, keep each extension's markdown. It is empty otherwise.",
    },
  ],
};

export const AI_KEY_FLAGS: FlagSpec[] = [
  { name: "token", value: "KEY", description: "The provider API key." },
  {
    name: "ai-key",
    value: "KEY",
    description: "The same key as --token, named for what it is.",
  },
  {
    name: "low-model",
    value: "ID",
    description: "Model for extraction work.",
  },
  {
    name: "high-model",
    value: "ID",
    description: "Model for the review itself.",
  },
];

export const AI_FLAGS: FlagGroup = {
  title: "AI",
  flags: [
    {
      name: "ai",
      value: AI_PROVIDERS.join("|"),
      default: "none",
      description: "Which provider writes the review. `none` turns AI off.",
    },
    ...AI_KEY_FLAGS,
  ],
};

/** A review cannot run without AI, so `none`, or nothing saved, means
 * OpenRouter there, the provider every review used before providers. */
export const REVIEW_AI_FLAGS: FlagGroup = {
  title: "AI",
  flags: [
    {
      name: "ai",
      value: AI_PROVIDERS.filter((provider) => provider !== "none").join("|"),
      description:
        "Which provider writes the review. With no provider saved, OpenRouter. A review cannot run without one.",
    },
    ...AI_KEY_FLAGS,
  ],
};

export const PR_FILTER_FLAGS: FlagGroup = {
  title: "Pull request filter",
  flags: [
    {
      name: "pr-state",
      value: "open,closed,merged",
      description: "Which pull request states to read.",
    },
    {
      name: "only-request-changed-pr",
      description:
        "Read only the pull requests with at least one CHANGES_REQUESTED review. Saved for the repository.",
    },
    {
      name: "no-only-request-changed-pr",
      description:
        "Read every pull request again, turning a saved --only-request-changed-pr off.",
    },
  ],
};

/** `init` and `sync` author every guide with AI, so no provider is not a
 * choice there. */
export const AI_FLAGS_REQUIRED: FlagGroup = {
  title: "AI",
  flags: [
    {
      name: "ai",
      value: AI_PROVIDERS.filter((provider) => provider !== "none").join("|"),
      description:
        "Which provider writes the guides. Required: init and sync cannot run without one.",
    },
    ...AI_KEY_FLAGS,
  ],
};

/** `--experimental-siwc`: run on a ChatGPT plan through Sign in with ChatGPT
 * instead of an API key. Its own group so it reads as not yet settled. */
export const EXPERIMENTAL_FLAGS: FlagGroup = {
  title: "Experimental",
  flags: [
    {
      name: "experimental-siwc",
      description:
        "Run on your ChatGPT plan through Sign in with ChatGPT instead of an API key. Cannot be combined with --ai. Set up with co-maintainer oauth.",
    },
  ],
};

export const GITHUB_FLAGS: FlagGroup = {
  title: "GitHub access",
  flags: [
    {
      name: "auth",
      value: "gh|pat",
      default: "gh",
      description: "Use the gh CLI or a personal access token.",
    },
    {
      name: "github-pat",
      value: "TOKEN",
      description: "The token when --auth=pat.",
    },
  ],
};

/** Flags a command takes beyond its own groups. `parseArgs` accepts exactly
 * what a command lists, so each of them is listed with what it does there. */
export function alsoAccepted(flags: FlagSpec[]): FlagGroup {
  return { title: "Also accepted", flags };
}

/** The flags that only say something to another command. */
export function noEffect(command: string, names: string[]): FlagSpec[] {
  return names.map((name) => ({
    name,
    ...(name === "improve-matrix" ? { value: "N" } : {}),
    description: `No effect on ${command}.`,
  }));
}

/** The flags about what to read, for a command that runs `init` or `sync`
 * itself. `when` says in which run that happens. */
export function sourceFlags(when: string): FlagSpec[] {
  return [
    { name: "include-codebase", description: `${when}, read the source tree.` },
    {
      name: "include-pull-requests",
      description: `${when}, read pull request history.`,
    },
    {
      name: "include-pull-request-changes",
      description: `${when}, read the diffs of those pull requests.`,
    },
    {
      name: "include-commit-history",
      description: `${when}, read commit history.`,
    },
    {
      name: "include-how-repo-works",
      description: `${when}, read the docs and layout.`,
    },
    {
      name: "agent-instructions",
      value: "REGEX",
      description: `${when}, the paths to read as agent instruction files.`,
    },
    {
      name: "agent-instructions-max-chars",
      value: "N",
      description: `${when}, the cap on INSTRUCTIONS.md in characters.`,
    },
    {
      name: "max-comment",
      value: "N",
      description: `${when}, cap the comments read per pull request.`,
    },
    {
      name: "pr-state",
      value: "open,closed,merged",
      description: `${when}, which pull request states to read.`,
    },
    {
      name: "only-request-changed-pr",
      description: `${when}, read only pull requests with a CHANGES_REQUESTED review.`,
    },
    {
      name: "no-only-request-changed-pr",
      description: `${when}, turn a saved --only-request-changed-pr off.`,
    },
  ];
}

export const CONCURRENCY_FLAGS: FlagGroup = {
  title: "Performance",
  flags: [
    {
      name: "gh-concurrent",
      value: "N",
      description: "Concurrent GitHub calls while estimating.",
    },
    {
      name: "ai-concurrent",
      value: "N",
      description: "Concurrent AI calls the estimate assumes.",
    },
  ],
};
