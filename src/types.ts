/** Cross-layer contracts only. A type owned by one layer (Fact, Source,
 * PullRequest, State) lives next to the code that owns it instead, in
 * `knowledge/types.ts`. */
export type Json = Record<string, unknown>;

export type Options = {
  command: "probe" | "init" | "remake" | "review" | "estimate" | "add";
  repo: string;
  /** `estimate` and `add` with `--org`: the organisation, and whether `--all`
   * was given. */
  org?: string;
  all?: boolean;
  /** `add --yes`: do not ask before adding. */
  yes?: boolean;
  prNumber?: number;
  debug: boolean;
  logTime: boolean;
  /** `sync --full-guide`: rewrite the review guide in full this time. */
  fullGuide?: boolean;
  /** Reviews every changed file with no own/upstream split, the behavior
   * before scope.ts existed. Off by default: a re-review round's diff can
   * carry a merge from the default branch that dwarfs the PR's own change,
   * and neither a human reviewer nor this flag's absence asks anyone to read
   * it as if the PR authored it. */
  reviewUpstream?: boolean;
  /** CLI review enables codegraph by default (`--disable-codegraph` to skip).
   * Server jobs still follow per-repo settings. Indexing adds tokens and time,
   * measured PR recall gains were small when this was opt-in only (K25). */
  useCodegraph?: boolean;
  /** PR review installs the pinned codegraph when `--allow-tool-install` is
   * passed, instead of only using an install that is already there. CLI-only,
   * off for server jobs and remote reviews. */
  allowToolInstall?: boolean;
  improveMatrix: number;
  ghConcurrent: number;
  aiConcurrent: number;
  envPath?: string;
  auth: "gh" | "pat";
  githubPat?: string;
  ai:
    | "none"
    | "openrouter"
    | "openai"
    | "anthropic"
    | "opencode-zen"
    | "opencode-go"
    | "openai-compatible";
  aiToken?: string;
  /** Experimental: run this command on the user's ChatGPT plan through Sign
   * in with ChatGPT (`--experimental-siwc`), instead of the API-key provider
   * `ai` names. `ai` and `aiToken` are ignored for that run. */
  experimentalSiwc?: boolean;
  lowModel?: string;
  highModel?: string;
  synthesisVersion: number;
  includeCodebase: boolean;
  includePullRequests: boolean;
  includePullRequestChanges: boolean;
  includeCommitHistory: boolean;
  includeHowRepoWorks: boolean;
  /** Keep only pull requests in the window that have at least one
   * `CHANGES_REQUESTED` review. Off by default, so the window is unchanged. */
  onlyRequestChangedPr: boolean;
  /** Read the comments of cached pull requests again when they were stored
   * before comment links were kept. Set by `sync` once, after a repository
   * turned review references on. */
  refreshCommentLinks?: boolean;
  /** Empty or omitted means every state. `closed` is closed and not merged. */
  prState?: ("open" | "closed" | "merged")[];
  maxCommits?: number;
  maxPrMonths?: number;
  /** `--exclude-pr` on `init`: pull request numbers left out of the build, so
   * none of their discussion reaches the guides or the rules. Not saved. */
  excludePrs?: number[];
  maxPullRequestChangeLines?: number;
  maxComments?: number;
  /** `--agent-instructions`: a JavaScript regex matched against every path on
   * the default branch to find the agent instruction files. Unset means the
   * default, blank turns the feature off. */
  agentInstructions?: string;
  /** `--agent-instructions-max-chars`: the cap on `INSTRUCTIONS.md`. Unset
   * means the default, 0 or below means no limit. */
  agentInstructionsMaxChars?: number;
  /** `probe --run`: after printing the plan, run the recommended init in the
   * same process. */
  run?: boolean;
  /** `probe`, `init` and `sync --json`: one JSON document on stdout, progress
   * on stderr, and no prompts. */
  json?: boolean;
  /** How a review decides a blocking finding. `model` keeps the
   * 0.4.13 behavior, `severity` uses a fixed P0/P1 threshold. */
  reviewBlocking?: "model" | "severity";
  /** The repository's own review instructions (config.json
   * `repos[repo].reviewSystemPrompt`). Appended to the built-in reviewer
   * prompt as a `CUSTOM REVIEW INSTRUCTIONS` section. */
  reviewSystemPrompt?: string;
  /** A one-run addition to the custom section
   * (`review --system-prompt-file`). */
  reviewSystemPromptAdd?: string;
  /** A one-run replacement of the repository's custom section
   * (`review --system-prompt-override-file`). The built-in role, diagram
   * rules and guide block are still kept. */
  reviewSystemPromptOverride?: string;
  /** What a pull request review is for (`review --intent-file`), added to the
   * PULL REQUEST block of the prompt as context, never as a rule. */
  reviewIntent?: string;
  /** `review --exclude=GLOB`, each given: changed files whose repo-relative
   * path matches are left out of the diff for this run, added to the
   * repository's saved `reviewExcludeGlobs`. */
  reviewExcludeGlobs?: string[];
  /** The diagram language a review asks for (`review --diagram-runtime`, or
   * the repository's `diagramRuntime`). Unset means `mermaid`. */
  diagramRuntime?: "mermaid" | "plantuml" | "plantuml-server";
  /** Only read by `plantuml-server`. Unset means the public server. */
  plantumlServer?: string;
  /** Only read by `plantuml-server`. Unset means `svg`. */
  plantumlOutputFormat?: "svg" | "png";
};

export type GitHubClient = {
  request<T>(endpoint: string): Promise<T>;
  pages<T>(
    endpoint: string,
    limit?: number,
    progress?: (page: number, fetched: number) => void,
  ): Promise<T[]>;
  /** POST JSON. Optional so collect-test fakes stay GET-only. Review
   * posting requires it. */
  write?<T>(endpoint: string, body: unknown): Promise<T>;
  /** PATCH JSON, for closing an issue or editing a comment. Only the App
   * client has it. */
  patch?<T>(endpoint: string, body: unknown): Promise<T>;
  /** A token git can use to clone and fetch this installation's repositories.
   * Only the App client has it, so a server with the App and no git login
   * can still clone a private repository. */
  gitToken?(): Promise<string>;
  /** The login this App's reviews and comments carry (`<slug>[bot]`). Only
   * the App client has it. */
  botLogin?(): Promise<string>;
  /** GitHub Checks API operations. Optional so read-only test clients and
   * older integrations can continue to review without check runs. */
  createCheckRun?<T>(endpoint: string, body: unknown): Promise<T>;
  updateCheckRun?<T>(endpoint: string, body: unknown): Promise<T>;
};

export type AiToolCall = {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
};

export type AiMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: AiToolCall[];
  tool_call_id?: string;
  name?: string;
};

export type AiRequest = {
  system?: string;
  prompt: string;
  messages?: AiMessage[];
  tools?: Json[];
  maxTokens: number;
  job: string;
  /** A JSON schema the response must satisfy, sent as OpenRouter's
   * `response_format`. Providers without structured output ignore it, so the
   * model is also asked for a fenced JSON block in the prompt. */
  responseFormat?: Json;
  /** Leave the Mermaid syntax tool out of the tool list. Set when the review
   * asks for PlantUML, which needs no syntax lookup. */
  withoutMermaidTool?: boolean;
  // The full scale OpenRouter exposes for models that support it (see a
  // model's `reasoning.supported_efforts`), highest first. Not every model
  // supports every level, "max"/"xhigh" are newer additions some models
  // don't have, and requesting an unsupported one is the caller's mistake to
  // avoid, not something validated here.
  reasoningEffort?: "max" | "xhigh" | "high" | "medium" | "low" | "none";
  /** An answer cut at the output limit is retried by the batch with twice the
   * limit, up to its attempt count, instead of with the same limit. A thinking
   * model can spend the whole limit thinking, and the same limit cuts it again. */
  growOnCutOff?: boolean;
  /** The caller retries a failed call itself, as the init and sync batch
   * does, so the provider sends it once. */
  callerRetries?: boolean;
};

export type AiResponse = {
  text: string;
  toolCalls?: AiToolCall[];
  tokensIn: number;
  tokensOut: number;
  cost?: number;
  /** Set on a response merged from several calls, so the caller can tell a
   * partial cost from a missing one. */
  costCalls?: { known: number; unknown: number };
  /** The answer stopped at the output limit (`max_tokens`), so its text may be
   * cut mid-way. Set by each provider from its own stop reason. */
  cutOff?: true;
  /** The provider refused the reasoning level, and the answer came from a
   * retry without it. */
  reasoningDropped?: true;
  /** How many distinct secrets were masked in the request before it was
   * sent. Unset when none were. */
  secretsMasked?: number;
  model: string;
  provider:
    | "openrouter"
    | "openai"
    | "anthropic"
    | "opencode-zen"
    | "opencode-go"
    | "openai-compatible"
    | "sign-in-with-chatgpt";
};

export type AiProvider = {
  supportsTools?: boolean;
  complete(request: AiRequest): Promise<AiResponse>;
};
