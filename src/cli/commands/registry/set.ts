/** The `set` command's spec: usage, flags and examples for its help. */
import type { CommandSpec } from "../registry.ts";
import { AI_FLAGS, GITHUB_FLAGS } from "./flags.ts";

export const SET_COMMAND: CommandSpec = {
  name: "set",
  summary: "Persist defaults and secrets to the user config file.",
  usage: ["co-maintainer set [options]"],
  groups: [
    AI_FLAGS,
    {
      title: "OpenAI-compatible server",
      flags: [
        {
          name: "ai-base-url",
          value: "URL",
          description:
            "The server's Chat Completions base URL, for --ai=openai-compatible. A new address drops the saved key unless --ai-key comes with it.",
        },
        {
          name: "ai-preset",
          value: "azure|bedrock|gemini|ollama",
          description: "Fill the base URL for a known service.",
        },
        {
          name: "ai-resource",
          value: "NAME",
          description: "The Azure OpenAI resource name, for --ai-preset=azure.",
        },
        {
          name: "ai-region",
          value: "REGION",
          description: "The AWS region, for --ai-preset=bedrock.",
        },
        {
          name: "ai-allow-http",
          value: "true|false",
          default: "false",
          description:
            "Allow plain http to another machine. The key is never sent there.",
        },
      ],
    },
    GITHUB_FLAGS,
    {
      title: "Server",
      flags: [
        {
          name: "github-app-id",
          value: "ID",
          description: "The GitHub App id.",
        },
        {
          name: "github-app-private-key",
          value: "PEM",
          description: "The GitHub App private key.",
        },
        {
          name: "github-app-private-key-file",
          value: "PATH",
          description: "Read the private key from a file.",
        },
        {
          name: "github-app-private-key-path",
          value: "PATH",
          description: "Store the key's path only, never its contents.",
        },
        {
          name: "github-webhook-secret",
          value: "SECRET",
          description: "The webhook HMAC secret.",
        },
        {
          name: "github-oauth-client-id",
          value: "ID",
          description: "The GitHub OAuth app client id.",
        },
        {
          name: "github-oauth-client-secret",
          value: "SECRET",
          description: "The GitHub OAuth app client secret.",
        },
        {
          name: "github-oauth-allowed-user",
          value: "LOGIN",
          description: "The only GitHub user allowed to sign in.",
        },
        {
          name: "remote-host",
          value: "URL",
          description: "The remote review server.",
        },
        {
          name: "remote-token",
          value: "TOKEN",
          description: "The remote review token.",
        },
        {
          name: "remote-byok-policy",
          value: "off|allow|require",
          default: "off",
          description: "Whether a remote client may send its own AI key.",
        },
        {
          name: "remote-client-tools-policy",
          value: "off|on",
          default: "off",
          description:
            "Whether a remote review offers the model the tools a client declares, such as its own Review tools MCP servers.",
        },
        {
          name: "remote-byok",
          value: "KEY",
          description: "Your own AI key to send with a remote review.",
        },
        {
          name: "remote-byok-default",
          value: "on|off",
          default: "off",
          description: "Send remote-byok on every --remote review by default.",
        },
        {
          name: "review-policy",
          value: "everyone|trusted-auto|on-request-only",
          description: "The review policy new repositories start with.",
        },
        {
          name: "review-policy-file",
          value: "PATH",
          description:
            "Read a custom review policy from a JSON file and use it as that default.",
        },
        {
          name: "repo",
          value: "owner/repo",
          description:
            "Write the repository-scoped settings below to this repository instead of the global config.",
        },
        {
          name: "gh-concurrent",
          value: "N",
          description:
            "Server default for concurrent GitHub calls. With --repo, the repository override. 1..16.",
        },
        {
          name: "ai-concurrent",
          value: "N",
          description:
            "Server default for concurrent AI calls. With --repo, the repository override. 1..16.",
        },
        {
          name: "review-references",
          value: "on|off",
          description:
            "Show the rules each finding rests on in review comments and the terminal. Needs --repo.",
        },
        {
          name: "review-system-prompt",
          value: "TEXT",
          description:
            "A repository's own review instructions. Needs --repo. Empty clears it.",
        },
        {
          name: "review-system-prompt-max-chars",
          value: "N",
          description:
            "Cap the repository's review instructions in characters. Needs --repo. 0 or -1 means no limit.",
        },
        {
          name: "diagram-runtime",
          value: "mermaid|plantuml|plantuml-server",
          default: "mermaid",
          description:
            "The diagram language for a repository's reviews, including App reviews. Needs --repo.",
        },
        {
          name: "plantuml-server",
          value: "URL",
          default: "https://www.plantuml.com",
          description:
            "The PlantUML server for plantuml-server. An http or https URL. Needs --repo.",
        },
        {
          name: "plantuml-output-format",
          value: "svg|png",
          default: "svg",
          description: "The image format for plantuml-server. Needs --repo.",
        },
        {
          name: "review-read-diff-max-chars",
          value: "N",
          default: "20000",
          description:
            "The most characters one read-full-diff answer returns in a review of this repository. Needs --repo. 0 or -1 means no limit.",
        },
        {
          name: "review-tool-result-max-chars",
          value: "N",
          default: "8000",
          description:
            "The most characters one review tool result returns before it is cut. Codegraph and read-full-diff are not cut by it. Needs --repo. 0 or -1 means no limit.",
        },
        {
          name: "review-tool-budget-chars",
          value: "N",
          default: "40000",
          description:
            "Tool result characters per review. Once they are spent, later tool calls get no answer. Codegraph is not counted. Needs --repo. 0 or -1 means no limit.",
        },
        {
          name: "review-search-max-context-lines",
          value: "N",
          default: "3",
          description:
            "The most lines search-non-code returns around a match. Needs --repo. 0 or -1 means no limit.",
        },
        {
          name: "review-diff-max-chars",
          value: "N",
          default: "240000",
          description:
            "The DIFF section of a review prompt, in characters. Raise it for a model with a large context. Needs --repo. 0 or -1 means no limit.",
        },
        {
          name: "review-file-patch-max-chars",
          value: "N",
          default: "12000",
          description:
            "Where one file's patch is cut and marked partial. Needs --repo. 0 or -1 means no limit.",
        },
        {
          name: "license",
          value: "FILE",
          description:
            "Use an enterprise license file for this installation. Use it alone, or with --confirm-license-change.",
        },
        {
          name: "confirm-license-change",
          description:
            "With --license, accept a file that gives less than the one in use, such as fewer modules or seats.",
        },
        {
          name: "mcp-config",
          value: "PATH",
          description:
            "Read the repository's Review tools MCP servers from this JSON file and store them. Reviews offer their listed read-only tools to the model. Needs --repo. Refused when CM_MCP_DISABLED=1.",
        },
        {
          name: "mcp-allow-forks",
          value: "true|false",
          default: "false",
          description:
            "Offer Review tools MCP in serve reviews of pull requests from forks. Needs --repo.",
        },
        {
          name: "guide-full-every",
          value: "N",
          default: "10",
          description:
            "Every N-th sync whose input changed rewrites the review guide in full, the others edit it. 1 always rewrites, 0 never after init. Needs --repo.",
        },
        {
          name: "companions",
          value: "owner/repo,...",
          description:
            "Repositories whose pull requests a review of this one may read as companions, up to 5. A Companion: owner/repo#N line in the pull request body names one, otherwise an open pull request with the same branch name is used. Needs --repo.",
        },
        {
          name: "review-exclude-glob",
          value: "GLOB,...",
          description:
            "Path globs a review of this repository leaves out of the diff, in every review: CLI, App, remote and push. Same syntax as review --exclude, separated by commas. A blank value clears it. Needs --repo.",
        },
        {
          name: "review-blocking",
          value: "model|severity",
          default: "model",
          description:
            "How a review decides a blocking finding. With --repo, for that repository.",
        },
        {
          name: "review-metadata",
          value: "all|none|LINE,...",
          default: "all",
          description:
            "Which lines the Metadata block of a posted review shows: activity, version, model, duration, coverage, excluded, tools, companions, extensions. With --repo, for that repository.",
        },
        {
          name: "review-event",
          value: "auto|comment|auto-forks",
          default: "auto",
          description:
            "How the App posts a review: approve or request changes (on pull requests from forks it only comments), or comment only. auto-forks approves or requests changes on forks too. With --repo, for that repository.",
        },
        {
          name: "ai-timeout-minutes",
          value: "N",
          default: "15",
          description:
            "How long one AI request may wait for the provider before it fails, in minutes.",
        },
        {
          name: "mask-secrets",
          value: "true|false",
          default: "true",
          description:
            "Mask known secret shapes, such as API keys, tokens and private keys, before any request reaches the model.",
        },
        {
          name: "global-reasoning-effort",
          value: "none|low|default|high|xhigh|max",
          default: "high",
          description:
            "How much the model reasons in every AI job. default sends no reasoning field and leaves it to the provider.",
        },
        {
          name: "codegraph-version",
          value: "SEMVER",
          description:
            "The pinned codegraph version, overriding the built-in one. For a security fix without a release.",
        },
        {
          name: "password",
          value: "TEXT",
          description: "Replace the dashboard password.",
        },
        {
          name: "extension-rerun-on-restart",
          value: "true|false",
          default: "true",
          description:
            "Run an extension again when co-maintainer restarted while it ran. A registration's --rerun-on-restart wins.",
        },
        {
          name: "disable-auth",
          value: "password|github",
          description:
            "Turn a sign-in method off. Refused when it would leave no way in.",
        },
        {
          name: "enable-auth",
          value: "password|github",
          description:
            "Turn a sign-in method on. A running serve picks it up on the next request.",
        },
        {
          name: "webhook-url",
          value: "URL",
          description:
            "The public webhook address GitHub posts to. --webhook-url on serve and CM_WEBHOOK_URL win over it.",
        },
        {
          name: "max-concurrent-jobs",
          value: "N",
          description: "How many server jobs run at once.",
        },
        {
          name: "queue-max-age-minutes",
          value: "N",
          default: "1440",
          description:
            "A review that waited in the queue longer than this many minutes is skipped, and the pull request gets a note. Values under 60 count as 60.",
        },
        {
          name: "content-writes-per-hour",
          value: "N",
          default: "450",
          description:
            "How many reviews and comments one GitHub installation may post in an hour. GitHub allows 500, so more than 500 counts as 500.",
        },
        {
          name: "remote-sync-timeout-seconds",
          value: "N",
          description: "How long a remote review waits for one sync.",
        },
        {
          name: "max-concurrent-remote-reviews-per-token",
          value: "N",
          description: "Remote reviews one token may run at once.",
        },
        {
          name: "remote-tool-output-max-chars",
          value: "N",
          description: "The longest client tool result a remote review keeps.",
        },
        {
          name: "no-verify",
          description: "Do not check the key and model against the provider.",
        },
        {
          name: "unset",
          value: "NAME",
          description: "Remove a stored value.",
        },
      ],
    },
  ],
  examples: [
    "co-maintainer set --ai=openrouter --ai-key=... --low-model=... --high-model=...",
    "co-maintainer set --remote-host=https://review.example.com --remote-token=...",
    "co-maintainer set --repo=owner/repo --review-system-prompt='Focus on the parser.'",
    "co-maintainer set --repo=owner/repo --diagram-runtime=plantuml-server",
    "co-maintainer set --repo=owner/repo --mcp-config=./mcp.json",
    "co-maintainer set --repo=owner/app --companions=owner/docs,owner/vscode-ext",
    "co-maintainer set --unset=token",
  ],
};
