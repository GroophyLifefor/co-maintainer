/** The `review` command's spec: usage, flags and examples for its help. */
import type { CommandSpec } from "../registry.ts";
import {
  REVIEW_OUTPUT_FLAGS,
  REVIEW_AI_FLAGS,
  EXPERIMENTAL_FLAGS,
  GITHUB_FLAGS,
  alsoAccepted,
  noEffect,
  sourceFlags,
} from "./flags.ts";

export const REVIEW_COMMAND: CommandSpec = {
  name: "review",
  summary: "Review a pull request, or the local changes in this workspace.",
  usage: [
    "co-maintainer review owner/repo PR_NUMBER [options]",
    "co-maintainer review [options]",
  ],
  groups: [
    {
      title: "Target",
      flags: [
        {
          name: "repo",
          value: "owner/repo",
          description: "The repository the local changes belong to.",
        },
        {
          name: "branch",
          value: "NAME",
          description: "The branch the local changes are on.",
        },
        {
          name: "to-branch",
          value: "NAME",
          description: "Compare the local changes against this branch.",
        },
        {
          name: "fresh",
          description: "Ignore the previous review and start over.",
        },
      ],
    },
    {
      title: "Local only",
      flags: [
        {
          name: "remote",
          description:
            "Send the diff to the configured remote server instead of reviewing locally.",
        },
        {
          name: "remote-host",
          value: "URL",
          description:
            "Override the configured remote host for this run (needs --remote).",
        },
        {
          name: "remote-token",
          value: "TOKEN",
          description:
            "Override the configured remote token for this run (needs --remote).",
        },
        {
          name: "remote-byok",
          description:
            "Send your own AI key with a remote review (needs --remote).",
        },
        {
          name: "no-remote-byok",
          description:
            "Do not send your own AI key, even if remote-byok-default is on.",
        },
        {
          name: "sync-before-review",
          description: "Rebuild the guides before reviewing.",
        },
      ],
    },
    {
      title: "Codegraph",
      flags: [
        {
          name: "disable-codegraph",
          description: "Skip the codegraph index.",
        },
        {
          name: "allow-tool-install",
          description: "Install codegraph if it is missing.",
        },
      ],
    },
    {
      title: "Custom instructions",
      flags: [
        {
          name: "system-prompt-file",
          value: "PATH",
          description:
            "Append this file's contents to the review instructions for this run only.",
        },
        {
          name: "system-prompt-override-file",
          value: "PATH",
          description:
            "Replace the repository's review instructions with this file for this run only. The built-in instructions are kept.",
        },
        {
          name: "range",
          value: "BEFORE..AFTER",
          description:
            "With --remote: review a push (commit watch). The server keeps the review going if this run stops waiting.",
        },
        {
          name: "timeout-minutes",
          value: "N",
          description:
            "With --range: stop waiting after N minutes and leave the result to the dashboard, default 10. With --remote on a pull request: fail with exit code 3 after N minutes, no limit by default.",
        },
      ],
    },
    {
      title: "Intent",
      flags: [
        {
          name: "intent-file",
          value: "PATH",
          description:
            "Tell the review what the change is for, from a file or from standard input with -. It is context only, never a rule. Up to the repository's custom prompt cap. Not with --range.",
        },
      ],
    },
    {
      title: "Companions",
      flags: [
        {
          name: "with",
          value: "PATH[@BRANCH]",
          description:
            "Read the changes of another checkout as context, such as the docs or a client of this code. Without @BRANCH its current branch and working tree, with @BRANCH that branch against its default branch, without a checkout. Repeat it for each companion, up to 5. Not with --range.",
        },
      ],
    },
    {
      title: "Excluding files",
      flags: [
        {
          name: "exclude",
          value: "GLOB",
          description:
            "Leave changed files whose repo-relative path matches the glob out of the diff before the model reads it, such as a generated migration snapshot (--exclude='**/drizzle/meta/*.json'). Repeat it for each glob. * stays in one directory, ** crosses directories, no braces. Adds to the repository's saved globs (set --repo --review-exclude-glob). Works in local, PR and remote review.",
        },
      ],
    },
    {
      title: "Diagrams",
      flags: [
        {
          name: "diagram-runtime",
          value: "mermaid|plantuml|plantuml-server",
          default: "mermaid",
          description:
            "The diagram language the review uses. plantuml keeps the PlantUML source. plantuml-server turns it into an image link on a PlantUML server. Not with --remote.",
        },
        {
          name: "plantuml-server",
          value: "URL",
          default: "https://www.plantuml.com",
          description:
            "The PlantUML server for plantuml-server. An http or https URL. The diagram source travels in the image link.",
        },
        {
          name: "plantuml-output-format",
          value: "svg|png",
          default: "svg",
          description: "The image format for plantuml-server.",
        },
      ],
    },
    {
      title: "Depth",
      flags: [
        {
          name: "improve-matrix",
          value: "N",
          default: "1",
          description:
            "How many passes the review model makes over its own findings. Capped at 4, and each pass costs more.",
        },
        {
          name: "review-upstream",
          description:
            "On a pull request, review the code merged in from the base branch too, not only what the author wrote.",
        },
      ],
    },
    REVIEW_AI_FLAGS,
    EXPERIMENTAL_FLAGS,
    GITHUB_FLAGS,
    REVIEW_OUTPUT_FLAGS,
    alsoAccepted([
      ...sourceFlags("With --sync-before-review"),
      {
        name: "max-commits",
        value: "N",
        description: "With --sync-before-review, cap the commits read.",
      },
      {
        name: "max-pr-months",
        value: "N",
        description:
          "With --sync-before-review, cap how far back pull requests are read.",
      },
      {
        name: "max-pull-request-change-lines",
        value: "N",
        description: "With --sync-before-review, cap the diff size read.",
      },
      {
        name: "full-guide",
        description:
          "With --sync-before-review, rewrite the review guide in full.",
      },
      {
        name: "gh-concurrent",
        value: "N",
        description: "Concurrent GitHub calls for this run.",
      },
      {
        name: "ai-concurrent",
        value: "N",
        description: "Concurrent AI calls for this run.",
      },
      ...noEffect("review", ["run"]),
    ]),
  ],
  examples: [
    "co-maintainer review owner/repo 42 --json",
    "co-maintainer review --json --disable-codegraph",
    "co-maintainer review --remote --json",
    "co-maintainer review --remote --remote-host=https://review.example.com --remote-token=cmr_...",
    "co-maintainer review --remote --remote-byok --json",
    "co-maintainer review --remote --output=github",
    "co-maintainer review --remote --range=abc1234..def5678 --output=github",
    "co-maintainer review owner/repo 42 --system-prompt-file=extra.md",
    "co-maintainer review --system-prompt-override-file=strict.md",
    "co-maintainer review --intent-file=task.md",
    "co-maintainer review --with=../docs --with=../vscode-ext@feature/session-api",
    "co-maintainer review owner/repo 42 --diagram-runtime=plantuml-server --plantuml-output-format=png",
  ],
};
