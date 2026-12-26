/** The `sync` command's spec: usage, flags and examples for its help. */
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

export const SYNC_COMMAND: CommandSpec = {
  name: "sync",
  // `remake` is the 0.4.13 spelling. It still runs the same handler but is
  // not advertised, so nothing the user reads says "remake".
  aliases: ["remake"],
  summary: "Rebuild the review guides for a repository that already has them.",
  usage: ["co-maintainer sync owner/repo [options]"],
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
          description:
            "Paths on the default branch to read as agent instruction files for INSTRUCTIONS.md. Needs --include-codebase. A blank value turns it off. Left out, the last run's value is kept.",
        },
      ],
    },
    {
      title: "Limits",
      flags: [
        {
          name: "max-commits",
          value: "N",
          description: "Cap how many commits are read.",
        },
        {
          name: "agent-instructions-max-chars",
          value: "N",
          description:
            "Cap on INSTRUCTIONS.md in characters. 0 or below means no limit. Left out, the last run's value is kept.",
        },
        {
          name: "max-pr-months",
          value: "N",
          description: "Cap how far back pull requests are read.",
        },
        {
          name: "max-pull-request-change-lines",
          value: "N",
          description: "Cap the diff size read.",
        },
        {
          name: "max-comment",
          value: "N",
          description: "Cap the comments read per pull request.",
        },
      ],
    },
    PR_FILTER_FLAGS,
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
    {
      title: "Review guide",
      flags: [
        {
          name: "full-guide",
          description:
            "Rewrite the review guide in full now, instead of editing it, and start the count of --guide-full-every again.",
        },
      ],
    },
    alsoAccepted(
      noEffect("sync", [
        "run",
        "review-upstream",
        "disable-codegraph",
        "improve-matrix",
      ]),
    ),
  ],
  examples: [
    "co-maintainer sync owner/repo --include-codebase",
    "co-maintainer sync owner/repo --agent-instructions-max-chars=8000",
  ],
};
