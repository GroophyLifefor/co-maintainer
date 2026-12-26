/** The `estimate` command's spec: usage, flags and examples for its help. */
import { AI_PROVIDERS } from "../../../ai/provider.ts";
import type { CommandSpec } from "../registry.ts";
import {
  OUTPUT_FLAGS,
  AI_KEY_FLAGS,
  GITHUB_FLAGS,
  CONCURRENCY_FLAGS,
} from "./flags.ts";

export const ESTIMATE_COMMAND: CommandSpec = {
  name: "estimate",
  summary:
    "Estimate what init would cost for a whole organisation, before anything starts.",
  usage: ["co-maintainer estimate --org <org> [options]"],
  groups: [
    {
      title: "Repositories",
      flags: [
        {
          name: "org",
          value: "ORG",
          description: "The GitHub organisation. Required.",
        },
        {
          name: "all",
          description:
            "Cover every repository. The default is the active ones, with a pull request opened in the last 30 days. Above 20 repositories, a random sample of 20 is estimated and scaled up.",
        },
      ],
    },
    GITHUB_FLAGS,
    {
      title: "AI",
      flags: [
        {
          name: "ai",
          value: AI_PROVIDERS.join("|"),
          default: "none",
          description:
            "Which provider init would use. Every provider but none needs --low-model, --high-model and, except openai-compatible, --token. Only openrouter gives a dollar figure, the others give tokens.",
        },
        ...AI_KEY_FLAGS,
      ],
    },
    OUTPUT_FLAGS,
    CONCURRENCY_FLAGS,
  ],
  examples: [
    "co-maintainer estimate --org acme",
    "co-maintainer estimate --org acme --all --json",
    "co-maintainer estimate --org acme --ai=openrouter --token=KEY --low-model=ID --high-model=ID",
  ],
};
