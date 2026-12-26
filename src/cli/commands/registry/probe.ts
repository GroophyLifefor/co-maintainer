/** The `probe` command's spec: usage, flags and examples for its help. */
import { AI_PROVIDERS } from "../../../ai/provider.ts";
import type { CommandSpec } from "../registry.ts";
import {
  OUTPUT_FLAGS,
  AI_KEY_FLAGS,
  GITHUB_FLAGS,
  alsoAccepted,
  noEffect,
  sourceFlags,
} from "./flags.ts";

export const PROBE_COMMAND: CommandSpec = {
  name: "probe",
  summary: "Inspect a repository and recommend the init flags for it.",
  usage: ["co-maintainer probe owner/repo [options]"],
  groups: [
    GITHUB_FLAGS,
    {
      title: "Limits",
      flags: [
        {
          name: "max-pull-request-change-lines",
          value: "N",
          description: "Cap the diff size sampled.",
        },
        {
          name: "max-pr-months",
          value: "N",
          description: "Cap how far back pull requests are read.",
        },
        {
          name: "max-commits",
          value: "N",
          description: "Cap how many commits are read.",
        },
      ],
    },
    {
      title: "After the plan",
      flags: [
        {
          name: "run",
          description: "Run the recommended init in this same process.",
        },
      ],
    },
    OUTPUT_FLAGS,
    alsoAccepted([
      {
        name: "ai",
        value: AI_PROVIDERS.join("|"),
        description:
          "Provider for the cost estimate and for the init --run starts.",
      },
      ...AI_KEY_FLAGS,
      {
        name: "experimental-siwc",
        description: "Run on your ChatGPT plan instead of an API key.",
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
      ...sourceFlags("With --run"),
      ...noEffect("probe", [
        "full-guide",
        "review-upstream",
        "disable-codegraph",
        "improve-matrix",
      ]),
    ]),
  ],
  examples: [
    "co-maintainer probe owner/repo",
    "co-maintainer probe owner/repo --run",
    "co-maintainer probe owner/repo --log-time",
  ],
};
