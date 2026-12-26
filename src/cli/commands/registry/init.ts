/** The `init` command's spec: usage, flags and examples for its help. */
import type { CommandSpec } from "../registry.ts";
import {
  OUTPUT_FLAGS,
  PR_FILTER_FLAGS,
  AI_FLAGS_REQUIRED,
  EXPERIMENTAL_FLAGS,
  GITHUB_FLAGS,
  alsoAccepted,
  noEffect,
} from "./flags.ts";

export const INIT_COMMAND: CommandSpec = {
  name: "init",
  summary: "Build the review guides for a repository for the first time.",
  usage: ["co-maintainer init owner/repo [options]"],
  groups: [
    {
      title: "Sources",
      flags: [
        { name: "include-codebase", description: "Read the source tree." },
        {
          name: "include-pull-requests",
          description: "Read pull request history.",
        },
        {
          name: "include-pull-request-changes",
          description: "Read the diffs of those pull requests.",
        },
        {
          name: "include-commit-history",
          description: "Read commit history.",
        },
        {
          name: "include-how-repo-works",
          description: "Read the docs and layout.",
        },
        {
          name: "agent-instructions",
          value: "REGEX",
          default: "(^|/)AGENTS\\.md$",
          description:
            "Paths on the default branch to read as agent instruction files for INSTRUCTIONS.md. Needs --include-codebase. A blank value turns it off. Saved for later syncs.",
        },
      ],
    },
    {
      title: "Limits",
      flags: [
        {
          name: "max-commits",
          value: "N",
          default: "all",
          description: "Cap how many commits are read.",
        },
        {
          name: "agent-instructions-max-chars",
          value: "N",
          default: "6000",
          description:
            "Cap on INSTRUCTIONS.md in characters. 0 or below means no limit. Saved for later syncs.",
        },
        {
          name: "max-pr-months",
          value: "N",
          default: "all",
          description: "Cap how far back pull requests are read.",
        },
        {
          name: "max-pull-request-change-lines",
          value: "N",
          default: "all",
          description: "Cap the diff size read.",
        },
        {
          name: "max-comment",
          value: "N",
          description: "Cap the comments read per pull request.",
        },
      ],
    },
    {
      ...PR_FILTER_FLAGS,
      flags: [
        ...PR_FILTER_FLAGS.flags,
        {
          name: "exclude-pr",
          value: "N,N,...",
          description:
            "Pull request numbers to leave out: their discussion, diff and reviews never reach the guides or the rules. For this run only, not saved. Every build writes the numbers it learned from to LEARNED_PRS.json beside the guide.",
        },
      ],
    },
    AI_FLAGS_REQUIRED,
    EXPERIMENTAL_FLAGS,
    GITHUB_FLAGS,
    OUTPUT_FLAGS,
    {
      title: "Performance",
      flags: [
        {
          name: "gh-concurrent",
          value: "N",
          default: "1",
          description:
            "Concurrent GitHub calls for this run only. It does not change the saved default.",
        },
        {
          name: "ai-concurrent",
          value: "N",
          default: "3",
          description:
            "Concurrent AI calls for this run only. It does not change the saved default.",
        },
      ],
    },
    alsoAccepted(
      noEffect("init", [
        "run",
        "full-guide",
        "review-upstream",
        "disable-codegraph",
        "improve-matrix",
      ]),
    ),
  ],
  examples: [
    "co-maintainer init owner/repo --include-codebase --include-pull-requests",
    "co-maintainer init owner/repo --include-codebase --ai=openrouter --token=...",
    "co-maintainer init owner/repo --max-pr-months=12 --agent-instructions='(^|/)(AGENTS|CLAUDE)\\.md$'",
  ],
};
