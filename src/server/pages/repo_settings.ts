import { html, layout, skSlot, text } from "./layout.ts";
import { allows } from "../allows.ts";
import { SAVE_STATE, icon } from "./ui.ts";
import {
  cliFold,
  fld,
  reviewEventHint,
  docsLink,
  reviewEventLabel,
  reviewEventOptions,
  saveButton,
  settingsCard,
  toggle,
} from "./settings_ui.ts";
import { dsBadge, dsPage, dsRepoHead } from "./ds.ts";
import { ASSOCIATION_LABEL } from "./policy_flow.ts";
import { METADATA_SCRIPT, metadataField } from "./metadata_field.ts";
import type { RepoRow } from "../../store/rows.ts";
import {
  readConfig,
  type RepoConfig,
  resolveRepoSettings,
  type ResolvedSetting,
  type UserConfig,
} from "../../config.ts";
import { parseRemakeCron } from "../../services/remake_cron.ts";
import { nextCronRun } from "../../util/cron.ts";
import { policySource } from "../../services/review_gate.ts";
import { DEFAULT_REVIEW_SYSTEM_PROMPT_MAX_CHARS } from "../../review/system_prompt.ts";
import { latestSyncRateLimitWaits } from "../../services/rate_limit.ts";
import { rateLimitWaitNotice } from "./rate_limit_waits.ts";
import { mcpServersSummary } from "../../tools/mcp_config.ts";
import {
  aiCeiling,
  concurrencyWarnings,
  recommendConcurrency,
  resolveConcurrency,
} from "../../services/concurrency.ts";
import {
  ASSOCIATIONS,
  TEMPLATES,
  TEMPLATE_INFO,
  storedPolicyValue,
  withDefaults,
} from "../../services/review_policy.ts";
import { scriptJson } from "./script_json.ts";

/** The environment variable that overrides the repository's Metadata
 * setting, if one does. */
function metadataLock(config: UserConfig, repo: string): string | undefined {
  const { source, envName } = resolveRepoSettings(config, repo).reviewMetadata;
  return source === "env" ? envName : undefined;
}

const DAILY_CRON = "0 3 * * *";
const WEEKLY_CRON = "0 3 * * 1";

const PROVIDER_LABEL: Record<string, string> = {
  openrouter: "OpenRouter",
  openai: "OpenAI",
  anthropic: "Anthropic",
  "opencode-zen": "OpenCode Zen",
  "opencode-go": "OpenCode Go",
  "openai-compatible": "OpenAI-compatible server",
  none: "No AI provider",
};

const POLICY_CHOICES: { value: string; label: string; sub: string }[] = [
  { value: "everyone", label: "Everyone", sub: "Except drafts and bots" },
  {
    value: "trusted-auto",
    label: "Trusted authors",
    sub: "Others when a maintainer asks",
  },
  {
    value: "on-request-only",
    label: "Only when asked",
    sub: "",
  },
];

/** What the line under "Policy" says for the two choices that are no template. */
export const POLICY_NOTES = {
  legacy:
    "The three switches below decide: automatic review on or off, and skipping drafts and bots.",
  custom: "Your own rules, edited below.",
};

/** "In use: X, from the account settings", so a blank field still says what
 * runs. */
function effectiveNote(setting: ResolvedSetting<string | undefined>): string {
  const from = {
    env: `the server environment (${setting.envName ?? ""})`,
    repo: "this repository",
    global: "the account settings",
    init: "the last init or sync of this repository, because the account has none",
    default: "the default",
  }[setting.source];
  return `<div class="hint">In use: <span>${text(setting.value ?? "not set")}</span>, from ${text(from)}</div>`;
}

function cronHint(repo: RepoRow, expression: string | undefined): string {
  const notBuilt = repo.knowledge_built_at
    ? ""
    : " A schedule only runs after the first setup has finished.";
  if (!expression) {
    return `Leave blank to turn it off. For example, 0 3 * * 1 runs every Monday at 03:00.${notBuilt}`;
  }
  try {
    const next = nextCronRun(parseRemakeCron(expression), new Date());
    if (!next) return `This schedule has no run in the next year.${notBuilt}`;
    return `Next run ${next.toISOString().slice(0, 16).replace("T", " ")} UTC.${notBuilt}`;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return `This schedule is ignored, ${reason}.${notBuilt}`;
  }
}

function scheduleSelection(
  cron: string | undefined,
  draft: string | undefined,
): "off" | "daily" | "weekly" | "custom" {
  if (draft) return "custom";
  if (!cron) return "off";
  if (cron === DAILY_CRON) return "daily";
  if (cron === WEEKLY_CRON) return "weekly";
  return "custom";
}

function concurrencyButtons(selected: number): string {
  const buttons: string[] = [];
  for (let value = 1; value <= 16; value++) {
    buttons.push(
      `<button type="button" aria-pressed="${value === selected}" data-v="${value}">${value}</button>`,
    );
  }
  return buttons.join("");
}

function speedBadge(kind: string, overridden: boolean): string {
  return `<span class="badge${overridden ? " warn" : ""}" id="${kind}-speed-badge">${overridden ? "Overridden" : "Default"}</span>`;
}

function warningBox(kind: string, message: string): string {
  return `<p class="hint warn" data-warn="${kind}">${text(message)}</p>`;
}

/** A segmented choice made of buttons, the pressed one carries
 * `aria-pressed`. */
function seg(opts: {
  id?: string;
  attrs?: string;
  label: string;
  items: { value: string; label: string; on: boolean }[];
}): string {
  return `<div class="seg" role="group" aria-label="${text(opts.label)}"${opts.id ? ` id="${opts.id}"` : ""}${
    opts.attrs ? ` ${opts.attrs}` : ""
  }>${opts.items
    .map(
      (item) =>
        `<button type="button" data-v="${item.value}" aria-pressed="${item.on}">${text(item.label)}</button>`,
    )
    .join("")}</div>`;
}

/** The notice about the waits of the last sync, empty when it had none. */
function syncWaitNotice(name: string): string {
  const latestSync = latestSyncRateLimitWaits(name);
  return rateLimitWaitNotice(latestSync.waits, latestSync.summary, "Last sync");
}

/** Where the policy comes from, what the page script starts with, and the
 * options of both ways to pick one. */
function policyView(repo: RepoRow) {
  const source = policySource(repo);
  const stored = storedPolicyValue(source.policy);
  const current = source.legacy
    ? "legacy"
    : typeof stored === "string"
      ? stored
      : "custom";
  const templates = Object.fromEntries(
    Object.keys(TEMPLATES).map((key) => [key, withDefaults(TEMPLATES[key]!)]),
  );
  const policyData = {
    current,
    legacy: source.legacy,
    policy: source.legacy ? templates.everyone : source.policy,
    templates,
    info: TEMPLATE_INFO,
    notes: POLICY_NOTES,
    associations: ASSOCIATIONS.map((value) => ({
      value,
      label: ASSOCIATION_LABEL[value],
    })),
  };
  const policyOptions = [
    ...TEMPLATE_INFO.map(
      (item) =>
        `<option value="${text(item.name)}"${current === item.name ? " selected" : ""}>${text(item.label)}</option>`,
    ),
    `<option value="custom"${current === "custom" ? " selected" : ""}>Custom rules</option>`,
    `<option value="legacy"${current === "legacy" ? " selected" : ""}>Simple switches</option>`,
  ].join("");
  const policyChoices = POLICY_CHOICES.map((choice) => {
    const checked = current === choice.value;
    const sub =
      choice.value === "on-request-only"
        ? `Add the <code>co-maintainer:review</code> label or comment <code>/co-maintainer review</code>`
        : text(choice.sub);
    return `<label class="choice"><input type="radio" name="policy-choice" value="${choice.value}"${checked ? " checked" : ""}><b>${text(choice.label)}</b><span>${sub}</span></label>`;
  }).join("");
  return { source, current, policyData, policyOptions, policyChoices };
}

type PolicyView = ReturnType<typeof policyView>;

/** The provider, the speeds in use and their defaults, and the warnings that
 * apply to them. */
function speedView(
  name: string,
  config: RepoConfig,
  userConfig: UserConfig,
  probeReport: Record<string, unknown> | undefined,
) {
  const effective = resolveRepoSettings(userConfig, name);
  const provider = effective.ai.value;
  const lowModel = effective.lowModel.value;
  const highModel = effective.highModel.value;
  const auth = effective.auth.value as "gh" | "pat";
  const providerLabel = PROVIDER_LABEL[provider] ?? provider;
  const resolved = resolveConcurrency(name, userConfig);
  const serverDefaults = resolveConcurrency(name, {
    ...userConfig,
    repos: {},
  });
  const ghOverride = config.ghConcurrent !== undefined;
  const aiOverride = config.aiConcurrent !== undefined;
  const ceiling = aiCeiling({ provider, lowModel, highModel });
  const freeModel =
    provider === "openrouter" &&
    [lowModel, highModel].some(
      (model) => model?.toLowerCase().includes(":free") === true,
    );
  const recommendation = (() => {
    if (probeReport) {
      const jobs =
        Number(probeReport.pullRequests ?? 0) +
        Number(probeReport.commits ?? 0);
      const recommended = recommendConcurrency({
        githubJobs: jobs,
        provider,
        lowModel,
        highModel,
      });
      if (recommended.gh >= 1 && recommended.ai >= 1) return recommended;
    }
    return resolved;
  })();
  const warningText = {
    free: "A free OpenRouter model is in use with AI concurrency above 1. Free models are slow and rate limited.",
    ceiling: `${providerLabel} allows about ${ceiling} AI calls at once. Calls above that will wait.`,
    pat: "A PAT allows 5,000 requests/hour. GitHub concurrency 8 can exhaust the quota.",
  };
  const warningKinds = new Set(
    concurrencyWarnings({
      provider,
      lowModel,
      highModel,
      gh: resolved.gh,
      ai: resolved.ai,
      auth,
    }).map((warning) => warning.kind),
  );
  const warningHtml = [
    warningKinds.has("free-model") ? warningBox("free", warningText.free) : "",
    warningKinds.has("provider-ceiling") && provider !== "none" && ceiling > 0
      ? warningBox("ceiling", warningText.ceiling)
      : "",
    warningKinds.has("pat-quota") ? warningBox("pat", warningText.pat) : "",
  ]
    .filter(Boolean)
    .join("");
  return {
    effective,
    provider,
    auth,
    resolved,
    serverDefaults,
    ghOverride,
    aiOverride,
    ceiling,
    freeModel,
    recommendation,
    warningText,
    warningHtml,
  };
}

type SpeedView = ReturnType<typeof speedView>;

/** Which schedule is picked and what the cron field holds. */
function scheduleView(config: RepoConfig) {
  const cronSelection = scheduleSelection(
    config.remakeCron,
    config.remakeCronDraft,
  );
  const cronValue = config.remakeCronDraft ?? config.remakeCron ?? "";
  return { cronSelection, cronValue };
}

type ScheduleView = ReturnType<typeof scheduleView>;

function blockingChoice(
  config: RepoConfig,
  userConfig: UserConfig,
): "model" | "severity" {
  const configuredBlocking = config.reviewBlocking ?? userConfig.reviewBlocking;
  const blocking =
    configuredBlocking === "model" || configuredBlocking === "severity"
      ? configuredBlocking
      : "model";
  return blocking;
}

/** A card's save button, empty for a role that may not change settings. */
type SaveSlot = (id: string, label?: string) => string;

function policyCard(repo: RepoRow, view: PolicyView, save: SaveSlot): string {
  const policyOverridden = repo.review_policy_json !== null;
  const { policyChoices, policyOptions } = view;
  return settingsCard({
    id: "policy-card",
    title: "Who gets a review",
    lead: "One choice decides which pull requests are reviewed without anyone asking.",
    badge: dsBadge(
      policyOverridden ? "warn" : "",
      policyOverridden ? "Overridden" : "Default",
    ),
    body: `<div class="fields one">
        <fieldset class="fieldset wide"><legend>Pull requests reviewed automatically</legend><div class="choices" id="policy-choices">${policyChoices}</div></fieldset>
        ${fld({
          id: "policy-template",
          label: "Policy",
          control: `<select class="inp" id="policy-template">${policyOptions}</select>`,
          hint: `<span id="policy-desc"></span>`,
        })}
        <div id="policy-body" class="fields one">
          <div class="pf wide"><p class="pf-title">How a pull request is decided <span>the first rule that says yes wins</span></p><div id="policy-flow"></div></div>
          <p class="sr" id="policy-flow-status" role="status"></p>
          <p id="policy-problem" class="hint warn" role="alert" hidden></p>
          <details class="plain" id="policy-details">
            <summary>${icon("chevron-right")}Edit the rules</summary>
            <p class="hint">The first rule that matches a pull request decides. If none matches, the last setting below decides.</p>
            <div class="cards" id="rules"></div>
            <div class="actions start add-rule"><button class="btn sm" type="button" id="add-rule">${icon("plus")}Add rule</button></div>
            <div class="fields">
              ${fld({
                id: "p-default",
                label: "Any other pull request",
                control: `<select class="inp" id="p-default">
                  <option value="review">Is reviewed automatically</option>
                  <option value="on-request">Waits for a maintainer request</option>
                  <option value="skip">Is not reviewed</option>
                </select>`,
              })}
              ${fld({
                id: "p-scope",
                label: "A request covers",
                control: `<select class="inp" id="p-scope">
                  <option value="head">Only the commit it was made on</option>
                  <option value="pull-request">Every later push to the pull request</option>
                </select>`,
              })}
              ${fld({ id: "p-label", label: "Request label", control: `<input class="inp mono" id="p-label" autocomplete="off" spellcheck="false">` })}
              ${fld({ id: "p-command", label: "Request comment", control: `<input class="inp mono" id="p-command" autocomplete="off" spellcheck="false">` })}
              ${fld({ id: "p-max", label: "Reviews per pull request", control: `<input class="inp" id="p-max" placeholder="No limit" autocomplete="off">` })}
              <fieldset id="p-requesters" class="fieldset wide"><legend>Who can ask for a review</legend><div class="checks"></div></fieldset>
              <p class="hint wide">Answers mentions and thread replies from these people, and replies from the pull request author and anyone who can dismiss findings. Limits are per 60 minutes.${docsLink("review-policy.html#mentions")}</p>
              ${fld({ id: "p-mention-pr", label: "Mention answers per person on a pull request", control: `<input class="inp" id="p-mention-pr" inputmode="numeric" placeholder="5" autocomplete="off">` })}
              ${fld({ id: "p-mention-repo", label: "Mention answers in this repository", control: `<input class="inp" id="p-mention-repo" inputmode="numeric" placeholder="30" autocomplete="off">` })}
              <fieldset id="p-skippers" class="fieldset wide"><legend>Who else can skip a failed review or turn reviews off (the owner always can)</legend><div class="checks"></div></fieldset>
            </div>
          </details>
        </div>
      </div>`,
    save: save("save-policy"),
  });
}

/** The three switches a repository without a policy still has. */
function legacySwitches(repo: RepoRow): string {
  const skip =
    repo.skip_drafts && repo.skip_bots
      ? "both"
      : repo.skip_drafts
        ? "drafts"
        : repo.skip_bots
          ? "bots"
          : "none";
  return `<div id="switches" class="fields one">${toggle({
    id: "auto",
    label: "Review pull requests as they are pushed",
    checked: repo.auto_review === 1,
  })}
        ${fld({
          id: "skip",
          label: "Skip",
          control: `<select class="inp" id="skip">
            <option value="both"${skip === "both" ? " selected" : ""}>Drafts and bot pull requests</option>
            <option value="drafts"${skip === "drafts" ? " selected" : ""}>Drafts only</option>
            <option value="bots"${skip === "bots" ? " selected" : ""}>Bots only</option>
            <option value="none"${skip === "none" ? " selected" : ""}>Nothing</option>
          </select>`,
        })}</div>`;
}

function reviewRunsCard(
  repo: RepoRow,
  config: RepoConfig,
  userConfig: UserConfig,
  legacy: boolean,
  blocking: "model" | "severity",
  save: SaveSlot,
): string {
  const name = repo.full_name;
  return settingsCard({
    title: "How reviews run",
    lead: "What a review reads, when a finding blocks the merge, and how the result is posted.",
    body: `<div class="fields one">
        ${legacy ? legacySwitches(repo) : ""}
        ${fld({
          id: "scope",
          label: "Review",
          control: `<select class="inp" id="scope">
            <option value="whole-pr"${repo.review_scope === "whole-pr" ? " selected" : ""}>The whole pull request every time</option>
            <option value="incremental"${repo.review_scope === "incremental" ? " selected" : ""}>Only what changed since the last review</option>
            <option value="smart"${repo.review_scope === "smart" ? " selected" : ""}>Smart: decided for each review</option>
          </select>`,
          hint: "Reviewing only new changes costs less on long-running pull requests. Smart picks between the two by fixed rules, and each review says why.",
        })}
        ${metadataField({
          id: "review-metadata",
          value: config.reviewMetadata,
          inherit: userConfig.reviewMetadata ?? "all",
          lock: metadataLock(userConfig, name),
        })}
        <div class="field"><span class="lbl" id="blocking-label">A finding blocks the pull request when</span>${seg(
          {
            id: "blocking-seg",
            label: "A finding blocks the pull request when",
            items: [
              {
                value: "model",
                label: "The model says so",
                on: blocking === "model",
              },
              {
                value: "severity",
                label: "Severity is Critical or High",
                on: blocking === "severity",
              },
            ],
          },
        )}<p class="hint">Critical always blocks.</p>${cliFold("--review-blocking=model|severity")}</div>
        ${fld({
          id: "review-event",
          label: "How the review is posted",
          wide: true,
          control: `<select class="inp" id="review-event">
            <option value=""${config.reviewEvent ? "" : " selected"}>Server default</option>
            ${reviewEventOptions(config.reviewEvent ?? "")}
          </select>`,
          hint: reviewEventHint(
            `What the App posts after a review. The server default is now ${reviewEventLabel(userConfig.reviewEvent)}.`,
          ),
          cli: `set --repo=${text(name)} --review-event=auto|comment|auto-forks`,
        })}
        ${toggle({
          id: "codegraph",
          label: "Let the review query the codebase's call graph (codegraph)",
          checked: repo.use_codegraph === 1,
          desc: "Slower and costs more tokens per review, try it before turning it on everywhere.",
        })}
      </div>`,
    save: save("save-auto"),
  });
}

function commitWatchCard(repo: RepoRow, save: SaveSlot): string {
  return settingsCard({
    id: "commit-watch-settings",
    title: "Commit watch",
    lead: "What happens to the pushes to the default branch.",
    body: `<div class="fields one">
        ${toggle({
          id: "watch-issues",
          label: "Open a GitHub issue for each P0 and P1 finding",
          checked: repo.watch_open_issues !== 0,
        })}
        <div class="field"><span class="lbl">When pushes come in a row</span>${seg(
          {
            id: "watch-mode-seg",
            label: "When pushes come in a row",
            items: [
              {
                value: "queue",
                label: "Review each push in turn",
                on: repo.watch_push_mode !== "cancel-and-merge",
              },
              {
                value: "cancel-and-merge",
                label: "Cancel and merge into the newest",
                on: repo.watch_push_mode === "cancel-and-merge",
              },
            ],
          },
        )}<p class="hint">Cancel and merge stops a waiting or running review and reviews the pushes together.</p></div>
      </div>`,
    save: save("save-watch"),
  });
}

function instructionsCard(config: RepoConfig, save: SaveSlot): string {
  return settingsCard({
    title: "Custom review instructions",
    lead: "Added to the reviewer's built-in instructions for every review of this repository, as a separate section. Leave blank for none.",
    body: `<div class="fields">
        ${fld({
          id: "system-prompt",
          label: "Instructions",
          wide: true,
          control: `<textarea class="inp" id="system-prompt" rows="8" placeholder="For example: prefer the project's own helpers over new dependencies.">${text(config.reviewSystemPrompt ?? "")}</textarea>`,
        })}
        ${fld({
          id: "system-prompt-max",
          label: "Maximum characters",
          control: `<input class="inp" id="system-prompt-max" placeholder="${DEFAULT_REVIEW_SYSTEM_PROMPT_MAX_CHARS}" value="${text(config.reviewSystemPromptMaxChars ?? "")}" autocomplete="off">`,
          hint: `Blank uses ${DEFAULT_REVIEW_SYSTEM_PROMPT_MAX_CHARS}. 0 or -1 means no limit.`,
        })}
      </div>`,
    save: save("save-prompt"),
  });
}

function excludedFilesCard(config: RepoConfig, save: SaveSlot): string {
  return settingsCard({
    title: "Excluded files",
    lead: "Changed files whose path matches this regular expression are left out of every review of this repository, before any diff or summary is made. The review notes how many were left out. Init and sync still read them. Leave blank for none.",
    body: `<div class="fields one">${fld({
      id: "review-exclude",
      label: "Exclude pattern",
      control: `<input class="inp mono" id="review-exclude" placeholder="For example: ^(vendor|dist)/|\\.lock$" value="${text(config.reviewExclude ?? "")}" autocomplete="off" spellcheck="false">`,
    })}</div>`,
    save: save("save-exclude"),
  });
}

function repoAiCard(
  name: string,
  config: RepoConfig,
  userConfig: UserConfig,
  effective: SpeedView["effective"],
  save: SaveSlot,
): string {
  return settingsCard({
    id: "repo-ai",
    title: "AI for this repository",
    lead: "Leave blank to use the account settings. A value here is used only for this repository, by every review and every sync.",
    body: `<div class="fields">
        ${fld({
          id: "repo-ai-provider",
          label: "Provider",
          wide: true,
          control: `<select class="inp" id="repo-ai-provider">
            <option value=""${config.ai ? "" : " selected"}>Account setting (${text(PROVIDER_LABEL[userConfig.ai ?? "none"] ?? userConfig.ai ?? "none")})</option>
            ${[
              "openrouter",
              "openai",
              "anthropic",
              "opencode-zen",
              "opencode-go",
            ]
              .map(
                (value) =>
                  `<option value="${value}"${config.ai === value ? " selected" : ""}>${text(PROVIDER_LABEL[value] ?? value)}</option>`,
              )
              .join("")}
          </select>`,
          hint: effectiveNote(effective.ai),
          cli: `set --repo=${text(name)} --ai=…`,
        })}
        ${fld({
          id: "repo-high",
          label: "Review model",
          control: `<input class="inp mono" id="repo-high" value="${text(config.highModel ?? "")}" placeholder="${text(userConfig.highModel ?? "")}" autocomplete="off" spellcheck="false">`,
          hint: effectiveNote(effective.highModel),
          cli: `set --repo=${text(name)} --high-model=…`,
        })}
        ${fld({
          id: "repo-low",
          label: "Extraction model",
          control: `<input class="inp mono" id="repo-low" value="${text(config.lowModel ?? "")}" placeholder="${text(userConfig.lowModel ?? "")}" autocomplete="off" spellcheck="false">`,
          hint: effectiveNote(effective.lowModel),
          cli: `set --repo=${text(name)} --low-model=…`,
        })}
      </div>`,
    save: save("save-repo-ai"),
  });
}

function toolsCard(name: string, config: RepoConfig, save: SaveSlot): string {
  return settingsCard({
    id: "repo-tools",
    title: "Review tools and limits",
    lead: "Leave a field blank for the default.",
    body: `<div class="fields">
        ${fld({
          id: "diagram-runtime",
          label: "Diagrams",
          control: `<select class="inp" id="diagram-runtime">
            ${["", "mermaid", "plantuml", "plantuml-server"]
              .map(
                (value) =>
                  `<option value="${value}"${(config.diagramRuntime ?? "") === value ? " selected" : ""}>${value === "" ? "Default (Mermaid)" : value}</option>`,
              )
              .join("")}
          </select>`,
          cli: "--diagram-runtime=…",
        })}
        ${fld({
          id: "plantuml-server",
          label: "PlantUML server",
          control: `<input class="inp mono" id="plantuml-server" value="${text(config.plantumlServer ?? "")}" placeholder="https://www.plantuml.com/plantuml" autocomplete="off" spellcheck="false">`,
          cli: "--plantuml-server=…",
        })}
        ${fld({
          id: "plantuml-format",
          label: "PlantUML image format",
          control: `<select class="inp" id="plantuml-format">
            ${["", "svg", "png"]
              .map(
                (value) =>
                  `<option value="${value}"${(config.plantumlOutputFormat ?? "") === value ? " selected" : ""}>${value === "" ? "Default (svg)" : value}</option>`,
              )
              .join("")}
          </select>`,
          cli: "--plantuml-output-format=…",
        })}
        ${fld({
          id: "companions",
          label: "Companion repositories",
          control: `<input class="inp" id="companions" value="${text((config.companions ?? []).join(","))}" placeholder="owner/repo,owner/other" autocomplete="off" spellcheck="false">`,
          cli: "--companions=…",
        })}
        ${fld({ id: "read-diff-max", label: "Read full diff, characters", control: `<input class="inp" id="read-diff-max" value="${text(config.reviewReadDiffMaxChars ?? "")}" autocomplete="off">`, cli: "--review-read-diff-max-chars=…" })}
        ${fld({ id: "tool-result-max", label: "One tool result, characters", control: `<input class="inp" id="tool-result-max" value="${text(config.reviewToolResultMaxChars ?? "")}" autocomplete="off">`, cli: "--review-tool-result-max-chars=…" })}
        ${fld({ id: "tool-budget", label: "All tool results, characters", control: `<input class="inp" id="tool-budget" value="${text(config.reviewToolBudgetChars ?? "")}" autocomplete="off">`, cli: "--review-tool-budget-chars=…" })}
        ${fld({ id: "search-context", label: "Search context lines", control: `<input class="inp" id="search-context" value="${text(config.reviewSearchMaxContextLines ?? "")}" autocomplete="off">`, cli: "--review-search-max-context-lines=…" })}
        ${fld({ id: "diff-max", label: "Diff shown to the model, characters", control: `<input class="inp" id="diff-max" value="${text(config.reviewDiffMaxChars ?? "")}" placeholder="240000" autocomplete="off">`, cli: "--review-diff-max-chars=…" })}
        ${fld({ id: "file-patch-max", label: "One file's patch before it is cut, characters", control: `<input class="inp" id="file-patch-max" value="${text(config.reviewFilePatchMaxChars ?? "")}" placeholder="12000" autocomplete="off">`, cli: "--review-file-patch-max-chars=…" })}
        ${fld({ id: "guide-full-every", label: "Rewrite the guide in full every N syncs", control: `<input class="inp" id="guide-full-every" value="${text(config.guideFullEvery ?? "")}" autocomplete="off">`, cli: "--guide-full-every=…" })}
        ${toggle({
          id: "review-references",
          label: "Link each guide rule to the review comments it came from",
          checked: config.reviewReferences === true,
          cli: "--review-references=on|off",
        })}
        <div class="field wide"><span class="lbl">Review tools MCP</span><p class="hint">${
          config.mcpServers && Object.keys(config.mcpServers).length > 0
            ? text(mcpServersSummary(config.mcpServers))
            : "None. Servers are read from a file with the command below, because their commands and secrets do not belong in a form."
        }</p>${cliFold(`set --repo=${text(name)} --mcp-config=mcp.json`)}</div>
        ${toggle({
          id: "mcp-allow-forks",
          label: "Offer Review tools MCP on pull requests from forks too",
          checked: config.mcpAllowForks === true,
          cli: "--mcp-allow-forks=true|false",
        })}
      </div>`,
    save: save("save-repo-tools"),
  });
}

function knowledgeCard(
  repo: RepoRow,
  config: RepoConfig,
  speeds: SpeedView,
  schedule: ScheduleView,
  save: SaveSlot,
): string {
  const { resolved, ghOverride, aiOverride, warningHtml, recommendation } =
    speeds;
  const { cronSelection, cronValue } = schedule;
  return settingsCard({
    title: "What knowledge reads",
    lead: "Used when the knowledge is rebuilt. Leave blank to use your account defaults.",
    body: `<div class="fields">
        ${fld({ id: "months", label: "Months of pull requests", control: `<input class="inp" id="months" value="${text(config.maxPrMonths ?? "")}" autocomplete="off">`, cli: "--max-pr-months=…" })}
        ${fld({ id: "commits", label: "Commits", control: `<input class="inp" id="commits" value="${text(config.maxCommits ?? "")}" autocomplete="off">`, cli: "--max-commits=…" })}
        ${fld({ id: "lines", label: "Max lines per pull request", control: `<input class="inp" id="lines" value="${text(config.maxPullRequestChangeLines ?? "")}" autocomplete="off">`, cli: "--max-pull-request-change-lines=…" })}
        ${fld({ id: "comments", label: "Max comments per pull request", control: `<input class="inp" id="comments" value="${text(config.maxComments ?? "")}" autocomplete="off">`, cli: "--max-comment=…" })}
        <div class="field wide"><span class="lbl">Speed</span>
          <div class="speedrow"><span class="lbl">GitHub requests at once</span><div class="seg wrap" data-kind="gh" role="group" aria-label="GitHub requests at once">${concurrencyButtons(resolved.gh)}</div>${speedBadge("gh", ghOverride)}</div>
          <div class="speedrow"><span class="lbl">AI calls at once</span><div class="seg wrap" data-kind="ai" role="group" aria-label="AI calls at once">${concurrencyButtons(resolved.ai)}</div>${speedBadge("ai", aiOverride)}</div>
          <div id="speed-warnings">${warningHtml}</div>
          <div class="cli"><code data-speed-cli>--gh-concurrent=${resolved.gh} --ai-concurrent=${resolved.ai}</code></div>
          <div><button class="btn sm" type="button" id="use-recommended">Use recommended (${recommendation.gh} · ${recommendation.ai})</button></div>
        </div>
        <div class="field wide"><span class="lbl">Scheduled sync</span>${seg({
          id: "schedule-seg",
          label: "Scheduled sync",
          items: [
            { value: "off", label: "Off", on: cronSelection === "off" },
            { value: "daily", label: "Daily", on: cronSelection === "daily" },
            {
              value: "weekly",
              label: "Weekly",
              on: cronSelection === "weekly",
            },
            {
              value: "custom",
              label: "Custom",
              on: cronSelection === "custom",
            },
          ],
        })}</div>
        <div id="cron-wrap" class="wide"${cronSelection === "custom" ? "" : " hidden"}>${fld(
          {
            id: "cron",
            label: "Cron expression",
            control: `<input class="inp mono" id="cron" placeholder="0 3 * * 1" value="${text(cronValue)}" autocomplete="off" spellcheck="false">`,
            hint: text(cronHint(repo, config.remakeCron)),
          },
        )}</div>
      </div>`,
    save: `${save("save-init")}${save("save-cron", "Save schedule")}`,
  });
}

function dangerCard(): string {
  return allows("repos.manage")
    ? `<section class="card danger-card" data-async>${skSlot()}<div class="card-head"><div><h2>Danger</h2><p>Stop reviewing this repository. Review history is kept.</p></div><div class="actions"><button type="button" class="btn danger" id="remove">Remove repository</button></div></div></section>`
    : "";
}

function settingsFooter(configure: boolean): string {
  return configure
    ? `<section class="card" data-async id="settings-footer"><div class="card-body"><div class="actions start">
      <button type="button" class="btn pri" id="save-changes">Save changes</button>
      <button class="btn" type="button" id="reset-defaults">Reset to defaults</button>
    </div></div></section>`
    : "";
}

/** Helpers, the values the server hands over and the policy's form state. */
function stateScript(
  name: string,
  policyData: PolicyView["policyData"],
  settings: Record<string, unknown>,
): string {
  // punctuation: code, a script the page runs in the browser
  return `var repo = ${scriptJson(name)};
// A control the role may not use is not on the page.
function onClick(id, fn) {
  var node = document.getElementById(id);
  if (node) node.addEventListener("click", fn);
}
var P = ${scriptJson(policyData)};
var S = ${scriptJson(settings)};
var state = null;
var previewTimer = null;
var previewRun = 0;
var speedOverridden = { gh: S.ghOverride, ai: S.aiOverride };
var DAILY = ${scriptJson(DAILY_CRON)};
var WEEKLY = ${scriptJson(WEEKLY_CRON)};
function el(tag, props, kids) {
  var node = document.createElement(tag);
  Object.keys(props || {}).forEach(function(key) {
    if (key === "text") node.textContent = props[key];
    else node.setAttribute(key, props[key]);
  });
  (kids || []).forEach(function(kid) { node.appendChild(kid); });
  return node;
}
function tri(v) { return v === true ? "yes" : v === false ? "no" : "any"; }
function unTri(v) { return v === "yes" ? true : v === "no" ? false : undefined; }
function csv(text) {
  return text.split(",").map(function(x) { return x.trim(); }).filter(Boolean);
}
function fromPolicy(policy) {
  return {
    rules: (policy.rules || []).map(function(rule) {
      var w = rule.when || {};
      var lines = w.changedLines || {};
      return {
        name: rule.name || "", action: rule.action,
        association: (w.association || []).slice(),
        fork: tri(w.fork), draft: tri(w.draft), bot: tri(w.bot),
        labels: (w.labels || []).join(", "),
        branches: (w.targetBranch || []).join(", "),
        min: lines.min === undefined ? "" : String(lines.min),
        max: lines.max === undefined ? "" : String(lines.max)
      };
    }),
    def: policy.default, label: policy.requestLabel,
    command: policy.requestCommand,
    requesters: policy.requesters.slice(), scope: policy.approvalScope,
    skippers: (policy.skippers || []).slice(),
    max: policy.maxRounds === undefined ? "" : String(policy.maxRounds),
    mentionPr: String(policy.mentionLimitPerPersonPerPr),
    mentionRepo: String(policy.mentionLimitPerRepo)
  };
}
function toPolicy() {
  return {
    rules: state.rules.map(function(r) {
      var when = {};
      if (r.association.length) when.association = r.association;
      if (unTri(r.fork) !== undefined) when.fork = unTri(r.fork);
      if (unTri(r.draft) !== undefined) when.draft = unTri(r.draft);
      if (unTri(r.bot) !== undefined) when.bot = unTri(r.bot);
      if (csv(r.labels).length) when.labels = csv(r.labels);
      if (csv(r.branches).length) when.targetBranch = csv(r.branches);
      if (r.min.trim() !== "" || r.max.trim() !== "") {
        when.changedLines = {};
        if (r.min.trim() !== "") when.changedLines.min = Number(r.min);
        if (r.max.trim() !== "") when.changedLines.max = Number(r.max);
      }
      var out = { when: when, action: r.action };
      if (r.name.trim()) out.name = r.name.trim();
      return out;
    }),
    default: state.def, requestLabel: state.label,
    requestCommand: state.command, requesters: state.requesters,
    skippers: state.skippers,
    approvalScope: state.scope,
    maxRounds: state.max.trim() === "" ? undefined : Number(state.max),
    mentionLimitPerPersonPerPr: state.mentionPr.trim() === "" ? undefined : Number(state.mentionPr),
    mentionLimitPerRepo: state.mentionRepo.trim() === "" ? undefined : Number(state.mentionRepo)
  };
}`;
}

/** The rule editor and the diagram preview. */
function rulesFormScript(): string {
  return `function syncPolicyRadios(value) {
  document.querySelectorAll('input[name="policy-choice"]').forEach(function(input) {
    var on = input.value === value;
    input.checked = on;
  });
}
function markCustom() {
  var select = document.getElementById("policy-template");
  if (select.value !== "legacy") select.value = "custom";
  describe();
  queuePreview();
}
function describe() {
  var value = document.getElementById("policy-template").value;
  syncPolicyRadios(value);
  var text = "";
  if (Object.prototype.hasOwnProperty.call(P.notes, value)) text = P.notes[value];
  else P.info.forEach(function(item) { if (item.name === value) text = item.description; });
  document.getElementById("policy-desc").textContent = text;
  document.getElementById("policy-body").hidden = value === "legacy";
}
function queuePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(preview, 250);
}
async function preview() {
  var flow = document.getElementById("policy-flow");
  var status = document.getElementById("policy-flow-status");
  var problem = document.getElementById("policy-problem");
  var saveBtn = document.getElementById("save-policy") || {};
  if (document.getElementById("policy-template").value === "legacy") return;
  // An answer to an older edit must not draw over a newer one.
  var run = ++previewRun;
  try {
    var data = await api("POST", "/api/repos/policy-preview", { policy: toPolicy() });
    if (run !== previewRun) return;
    var redrawn = flow.childElementCount > 0;
    flow.innerHTML = data.flow;
    status.textContent = "";
    if (redrawn) setTimeout(function() { status.textContent = "Diagram updated."; }, 50);
    problem.hidden = true;
    saveBtn.disabled = false;
  } catch (error) {
    if (run !== previewRun) return;
    problem.textContent = "This policy cannot be saved yet: " + error.message;
    problem.hidden = false;
    saveBtn.disabled = true;
  }
}
function field(id, labelText, control) {
  return el("div", { "class": "field" }, [el("label", { "for": id, text: labelText }), control]);
}
function tickList(container, name, values, onChange) {
  P.associations.forEach(function(a) {
    var id = name + a.value;
    var box = el("input", { type: "checkbox", id: id });
    box.checked = values().indexOf(a.value) !== -1;
    box.addEventListener("change", function() {
      var next = P.associations.map(function(x) { return x.value; }).filter(function(v) {
        return v === a.value ? box.checked : values().indexOf(v) !== -1;
      });
      onChange(next);
      markCustom();
    });
    container.appendChild(el("label", { "for": id, "class": "check" }, [box, el("span", { text: a.label })]));
  });
}
function renderRules() {
  var box = document.getElementById("rules");
  box.replaceChildren();
  state.rules.forEach(function(rule, i) {
    var pre = "r" + i + "-";
    var bind = function(node, key) {
      node.addEventListener("input", function() { rule[key] = node.value; markCustom(); });
      return node;
    };
    var pick = function(id, key, options) {
      var node = el("select", { id: id, "class": "inp" }, options.map(function(o) {
        return el("option", { value: o[0], text: o[1] });
      }));
      node.value = rule[key];
      node.addEventListener("change", function() { rule[key] = node.value; markCustom(); });
      return node;
    };
    var move = function(text, label, to, disabled) {
      var btn = el("button", { "class": "btn sm", type: "button", text: text, "aria-label": label });
      btn.disabled = disabled;
      btn.addEventListener("click", function() {
        state.rules.splice(to, 0, state.rules.splice(i, 1)[0]);
        renderRules(); markCustom();
      });
      return btn;
    };
    var del = el("button", { "class": "btn sm", type: "button", text: "Remove", "aria-label": "Remove rule " + (i + 1) });
    del.addEventListener("click", function() {
      state.rules.splice(i, 1);
      renderRules(); markCustom();
    });
    var head = el("div", { "class": "rule-head" }, [
      el("b", { text: "Rule " + (i + 1) }),
      el("div", { "class": "actions" }, [
        move("Move up", "Move rule " + (i + 1) + " up", i - 1, i === 0),
        move("Move down", "Move rule " + (i + 1) + " down", i + 1, i === state.rules.length - 1),
        del
      ])
    ]);
    var top = el("div", { "class": "fields" }, [
      field(pre + "name", "Name (optional)", bind(el("input", { id: pre + "name", value: rule.name, "class": "inp", autocomplete: "off" }), "name")),
      field(pre + "action", "Then", pick(pre + "action", "action", [
        ["review", "Review it"], ["on-request", "Wait for a request"], ["skip", "Do not review it"]
      ]))
    ]);
    var checks = el("div", { "class": "checks" });
    var authors = el("fieldset", { "class": "fieldset wide" }, [
      el("legend", { text: "When the author is (none ticked means anyone)" }), checks
    ]);
    tickList(checks, pre + "a-", function() { return rule.association; }, function(next) { rule.association = next; });
    var yesNo = [["any", "Either"], ["yes", "Yes"], ["no", "No"]];
    var flags = el("div", { "class": "fields three" }, [
      field(pre + "fork", "Opened from a fork", pick(pre + "fork", "fork", yesNo)),
      field(pre + "draft", "Is a draft", pick(pre + "draft", "draft", yesNo)),
      field(pre + "bot", "Is by a bot", pick(pre + "bot", "bot", yesNo))
    ]);
    var labels = field(pre + "labels", "Has one of these labels (comma separated)", bind(el("input", { id: pre + "labels", value: rule.labels, "class": "inp", autocomplete: "off" }), "labels"));
    var branches = field(pre + "branches", "Targets one of these branches (comma separated)", bind(el("input", { id: pre + "branches", value: rule.branches, "class": "inp", autocomplete: "off" }), "branches"));
    var sizes = el("div", { "class": "fields" }, [
      field(pre + "min", "Changes at least this many lines", bind(el("input", { id: pre + "min", value: rule.min, "class": "inp", inputmode: "numeric", autocomplete: "off" }), "min")),
      field(pre + "max", "Changes at most this many lines", bind(el("input", { id: pre + "max", value: rule.max, "class": "inp", inputmode: "numeric", autocomplete: "off" }), "max"))
    ]);
    box.appendChild(el("div", { "class": "rule" }, [head, top, authors, flags, labels, branches, sizes]));
  });
}`;
}

/** The rest of the policy form and the choices that fill it. */
function settingsFormScript(): string {
  return `function renderSettings() {
  document.getElementById("p-default").value = state.def;
  document.getElementById("p-label").value = state.label;
  document.getElementById("p-command").value = state.command;
  document.getElementById("p-scope").value = state.scope;
  document.getElementById("p-max").value = state.max;
  document.getElementById("p-mention-pr").value = state.mentionPr;
  document.getElementById("p-mention-repo").value = state.mentionRepo;
  var box = document.getElementById("p-requesters");
  box.querySelectorAll("label").forEach(function(n) { n.remove(); });
  tickList(box.querySelector(".checks"), "p-req-", function() { return state.requesters; }, function(next) { state.requesters = next; });
  var skipBox = document.getElementById("p-skippers");
  skipBox.querySelectorAll("label").forEach(function(n) { n.remove(); });
  tickList(skipBox.querySelector(".checks"), "p-skip-", function() { return state.skippers; }, function(next) { state.skippers = next; });
  syncPolicyVisibility();
}
function syncPolicyVisibility() {
  var switches = document.getElementById("switches");
  if (!switches) return;
  switches.hidden = document.getElementById("policy-template").value !== "legacy";
}
function loadState(policy) {
  state = fromPolicy(policy);
  renderRules();
  renderSettings();
}
[["p-default", "def"], ["p-label", "label"], ["p-command", "command"], ["p-scope", "scope"], ["p-max", "max"], ["p-mention-pr", "mentionPr"], ["p-mention-repo", "mentionRepo"]].forEach(function(pair) {
  var node = document.getElementById(pair[0]);
  node.addEventListener(node.tagName === "SELECT" ? "change" : "input", function() {
    state[pair[1]] = node.value;
    markCustom();
  });
});
onClick("add-rule", function() {
  state.rules.push({ name: "", action: "skip", association: [], fork: "any", draft: "any", bot: "any", labels: "", branches: "", min: "", max: "" });
  renderRules(); markCustom();
  var last = document.getElementById("r" + (state.rules.length - 1) + "-name");
  if (last) last.focus();
});
document.getElementById("policy-template").addEventListener("change", function() {
  if (P.templates[this.value]) loadState(P.templates[this.value]);
  describe();
  queuePreview();
});
document.querySelectorAll('input[name="policy-choice"]').forEach(function(input) {
  input.addEventListener("change", function() {
    var select = document.getElementById("policy-template");
    select.value = this.value;
    if (P.templates[this.value]) loadState(P.templates[this.value]);
    describe();
    queuePreview();
  });
});
onClick("save-policy", function() {
  var value = document.getElementById("policy-template").value;
  save(this, { reviewPolicy: value === "legacy" ? "legacy" : toPolicy() });
});
loadState(P.policy);
describe();
if (P.current !== "legacy") queuePreview();
`;
}

/** Saving one card, and the pressed state of segmented choices. */
function savingScript(): string {
  return `function save(btn, body) {
  var card = btn.closest("[data-async]");
  saveStarted(card);
  run(btn, card, async function() {
    await api("PATCH", "/api/repos/" + repo, body);
    saved(btn, card);
    renderSettings();
    describe();
  });
}
function press(group, value) {
  group.querySelectorAll("button").forEach(function(btn) {
    btn.setAttribute("aria-pressed", btn.getAttribute("data-v") === String(value) ? "true" : "false");
  });
}
function pressedValue(group, fallback) {
  var on = group && group.querySelector('button[aria-pressed="true"]');
  return on ? on.getAttribute("data-v") : fallback;
}`;
}

/** The speed choices and their warnings. */
function speedsScript(): string {
  return `function speedSegment(kind) {
  return document.querySelector('.seg[data-kind="' + kind + '"]');
}
function selectedSpeed(kind) {
  return Number(pressedValue(speedSegment(kind), "0"));
}
function setSpeed(kind, value, overridden) {
  var seg = speedSegment(kind);
  if (seg) press(seg, value);
  speedOverridden[kind] = overridden;
  var badge = document.getElementById(kind + "-speed-badge");
  if (badge) {
    badge.textContent = overridden ? "Overridden" : "Default";
    badge.className = "badge" + (overridden ? " warn" : "");
  }
}
function updateSpeedCli() {
  var cli = document.querySelector("[data-speed-cli]");
  if (cli) cli.textContent = "--gh-concurrent=" + selectedSpeed("gh") + " --ai-concurrent=" + selectedSpeed("ai");
}
function renderSpeedWarnings() {
  var host = document.getElementById("speed-warnings");
  if (!host) return;
  var ai = selectedSpeed("ai");
  var gh = selectedSpeed("gh");
  var items = [];
  if (S.freeModel && ai >= 2) items.push({ kind: "free", text: "A free OpenRouter model " + "is in use with AI concurrency above 1. Free models are slow and rate limited." });
  if (S.ceiling > 0 && ai > S.ceiling) items.push({ kind: "ceiling", text: S.warningText.ceiling });
  if (S.auth === "pat" && gh >= 8) items.push({ kind: "pat", text: S.warningText.pat });
  host.replaceChildren();
  items.forEach(function(item) {
    var box = document.createElement("p");
    box.className = "hint warn";
    box.setAttribute("data-warn", item.kind);
    box.textContent = item.text;
    host.appendChild(box);
  });
}
document.querySelectorAll('.seg[data-kind="gh"] button, .seg[data-kind="ai"] button').forEach(function(btn) {
  btn.addEventListener("click", function() {
    var kind = this.parentNode.getAttribute("data-kind");
    setSpeed(kind, Number(this.getAttribute("data-v")), true);
    updateSpeedCli();
    renderSpeedWarnings();
  });
});
var useRecommended = document.getElementById("use-recommended");
if (useRecommended) {
  useRecommended.addEventListener("click", function() {
    setSpeed("gh", S.recommended.gh, true);
    setSpeed("ai", S.recommended.ai, true);
    updateSpeedCli();
    renderSpeedWarnings();
  });
}`;
}

/** The scheduled sync choice and its cron field. */
function scheduleScript(): string {
  return `function scheduleSegment() {
  return document.getElementById("schedule-seg");
}
function selectedSchedule() {
  return pressedValue(scheduleSegment(), "off");
}
function setSchedule(value) {
  var seg = scheduleSegment();
  if (seg) press(seg, value);
  var wrap = document.getElementById("cron-wrap");
  var cron = document.getElementById("cron");
  if (value === "off" && cron) cron.value = "";
  else if (value === "daily" && cron) cron.value = DAILY;
  else if (value === "weekly" && cron) cron.value = WEEKLY;
  if (wrap) wrap.hidden = value !== "custom";
}
function scheduleValue() {
  var value = selectedSchedule();
  if (value === "daily") return DAILY;
  if (value === "weekly") return WEEKLY;
  if (value === "off") return "";
  var cron = document.getElementById("cron");
  return cron ? cron.value.trim() : "";
}
if (scheduleSegment()) {
  scheduleSegment().querySelectorAll("button").forEach(function(btn) {
    btn.addEventListener("click", function() {
      setSchedule(this.getAttribute("data-v"));
    });
  });
}`;
}

/** Reads the fields that need more than their value. */
function fieldsScript(): string {
  return `${METADATA_SCRIPT}
function selectedBlocking() {
  return pressedValue(document.getElementById("blocking-seg"), "model");
}
document.querySelectorAll("#blocking-seg button").forEach(function(btn) {
  btn.addEventListener("click", function() {
    press(document.getElementById("blocking-seg"), btn.getAttribute("data-v"));
  });
});
function promptMaxValue() {
  var raw = document.getElementById("system-prompt-max").value.trim();
  if (raw === "") return { ok: true, value: null };
  var value = Number(raw);
  if (!Number.isInteger(value)) return { ok: false };
  return { ok: true, value: value };
}
function initNumber(id) {
  var value = document.getElementById(id).value.trim();
  if (value === "") return null;
  // Text that is not a number goes to the server as is, so it is refused
  // with a message instead of turning into null and clearing the value.
  return Number.isFinite(Number(value)) ? Number(value) : value;
}
function cronProblem(value) {
  if (!value) return "";
  if (value.trim().split(/\\s+/).length !== 5) {
    return "A cron expression needs 5 fields: minute, hour, day of month, month, day of week.";
  }
  return "";
}`;
}

/** The save button of each card. */
function cardSaveScript(): string {
  return `onClick("save-auto", function() {
  var body = {
    reviewScope: document.getElementById("scope").value,
    useCodegraph: document.getElementById("codegraph").checked
  };
  if (document.getElementById("auto")) {
    var skip = document.getElementById("skip").value;
    body.autoReview = document.getElementById("auto").checked;
    body.skipDrafts = skip === "both" || skip === "drafts";
    body.skipBots = skip === "both" || skip === "bots";
  }
  save(this, body);
});
function selectedWatchMode() {
  return pressedValue(document.getElementById("watch-mode-seg"), "queue");
}
document.querySelectorAll("#watch-mode-seg button").forEach(function(btn) {
  btn.addEventListener("click", function() {
    press(document.getElementById("watch-mode-seg"), btn.getAttribute("data-v"));
  });
});
function watchBody() {
  return {
    watchOpenIssues: document.getElementById("watch-issues").checked,
    watchPushMode: selectedWatchMode()
  };
}
onClick("save-watch", function() {
  save(this, watchBody());
});
onClick("save-repo-tools", function() {
  var text = function(id) { return document.getElementById(id).value.trim() || null; };
  save(this, {
    diagramRuntime: text("diagram-runtime"),
    plantumlServer: text("plantuml-server"),
    plantumlOutputFormat: text("plantuml-format"),
    companions: text("companions"),
    reviewReadDiffMaxChars: initNumber("read-diff-max"),
    reviewToolResultMaxChars: initNumber("tool-result-max"),
    reviewToolBudgetChars: initNumber("tool-budget"),
    reviewSearchMaxContextLines: initNumber("search-context"),
    reviewDiffMaxChars: initNumber("diff-max"),
    reviewFilePatchMaxChars: initNumber("file-patch-max"),
    guideFullEvery: initNumber("guide-full-every"),
    reviewReferences: document.getElementById("review-references").checked,
    mcpAllowForks: document.getElementById("mcp-allow-forks").checked
  });
});
onClick("save-repo-ai", function() {
  save(this, {
    ai: document.getElementById("repo-ai-provider").value || null,
    highModel: document.getElementById("repo-high").value.trim() || null,
    lowModel: document.getElementById("repo-low").value.trim() || null
  });
});
onClick("save-init", function() {
  save(this, {
    maxPrMonths: initNumber("months"),
    maxCommits: initNumber("commits"),
    maxPullRequestChangeLines: initNumber("lines"),
    maxComments: initNumber("comments")
  });
});
onClick("save-cron", function() {
  var cron = scheduleValue();
  var problem = cronProblem(cron);
  if (problem) {
    toast(problem);
    return;
  }
  save(this, { remakeCron: cron });
});
onClick("save-prompt", function() {
  var max = promptMaxValue();
  if (!max.ok) {
    toast("Maximum characters must be a whole number, or blank for the default.");
    return;
  }
  save(this, {
    reviewSystemPrompt: document.getElementById("system-prompt").value,
    reviewSystemPromptMaxChars: max.value
  });
});
onClick("save-exclude", function() {
  save(this, { reviewExclude: document.getElementById("review-exclude").value });
});`;
}

/** Save changes, Reset to defaults and Remove repository. */
function pageButtonsScript(): string {
  return `onClick("save-changes", function() {
  var max = promptMaxValue();
  if (!max.ok) {
    toast("Maximum characters must be a whole number, or blank for the default.");
    return;
  }
  var select = document.getElementById("policy-template");
  var cron = scheduleValue();
  var problem = cronProblem(cron);
  if (problem) {
    toast(problem);
    return;
  }
  var body = {
    reviewPolicy: select.value === "legacy" ? "legacy" : toPolicy(),
    reviewScope: document.getElementById("scope").value,
    useCodegraph: document.getElementById("codegraph").checked,
    reviewSystemPrompt: document.getElementById("system-prompt").value,
    reviewSystemPromptMaxChars: max.value,
    reviewExclude: document.getElementById("review-exclude").value,
    remakeCron: cron,
    reviewBlocking: selectedBlocking(),
    reviewEvent: document.getElementById("review-event").value || null,
    ghConcurrent: speedOverridden.gh ? selectedSpeed("gh") : null,
    aiConcurrent: speedOverridden.ai ? selectedSpeed("ai") : null,
    maxPrMonths: initNumber("months"),
    maxCommits: initNumber("commits"),
    maxPullRequestChangeLines: initNumber("lines"),
    maxComments: initNumber("comments"),
    watchOpenIssues: watchBody().watchOpenIssues,
    watchPushMode: watchBody().watchPushMode
  };
  if (!document.getElementById("review-metadata").disabled) body.reviewMetadata = metadataValue("review-metadata");
  if (select.value === "legacy") {
    var auto = document.getElementById("auto");
    if (auto) {
      var skip = document.getElementById("skip").value;
      body.autoReview = auto.checked;
      body.skipDrafts = skip === "both" || skip === "drafts";
      body.skipBots = skip === "both" || skip === "bots";
    }
  }
  save(this, body);
});
onClick("reset-defaults", function() {
  setSpeed("gh", S.ghDefault, false);
  setSpeed("ai", S.aiDefault, false);
  updateSpeedCli();
  renderSpeedWarnings();
});
onClick("remove", function() {
  if (!confirm("Stop reviewing this repository?")) return;
  var btn = this;
  run(btn, btn.closest("[data-async]"), async function() {
    await api("DELETE", "/api/repos/" + repo);
    location.href = "/";
  });
});`;
}

/** The page's own script, its parts in the order they run. */
function pageScript(
  name: string,
  config: RepoConfig,
  policyData: PolicyView["policyData"],
  speeds: SpeedView,
  schedule: ScheduleView,
  blocking: string,
): string {
  const {
    resolved,
    serverDefaults,
    ghOverride,
    aiOverride,
    recommendation,
    freeModel,
    ceiling,
    auth,
    warningText,
  } = speeds;
  const { cronSelection } = schedule;
  const settings = {
    gh: resolved.gh,
    ai: resolved.ai,
    ghDefault: serverDefaults.gh,
    aiDefault: serverDefaults.ai,
    ghOverride,
    aiOverride,
    recommended: recommendation,
    freeModel,
    ceiling,
    auth,
    warningText: { ceiling: warningText.ceiling, pat: warningText.pat },
    cron: config.remakeCron ?? "",
    cronDraft: config.remakeCronDraft ?? "",
    cronSelection,
    blocking,
  };
  return [
    stateScript(name, policyData, settings),
    rulesFormScript(),
    settingsFormScript(),
    savingScript(),
    speedsScript(),
    scheduleScript(),
    fieldsScript(),
    cardSaveScript(),
    pageButtonsScript(),
  ].join("\n");
}

export function renderRepoSettings(
  username: string,
  repo: RepoRow,
  config: RepoConfig,
  probeReport?: Record<string, unknown>,
): Response {
  const name = repo.full_name;
  const waitNotice = syncWaitNotice(name);
  const policy = policyView(repo);
  const userConfig = readConfig();
  const speeds = speedView(name, config, userConfig, probeReport);
  const schedule = scheduleView(config);
  const blocking = blockingChoice(config, userConfig);
  // A role without these permissions sees the settings without the controls
  // that change them. The server refuses the change anyway.
  const configure = allows("repo.configure", name);
  const save = (id: string, label?: string) =>
    configure ? saveButton(id, label) : "";

  return html(
    layout({
      title: `Settings · ${name}`,
      username,
      active: "/",
      body: `${dsPage(`${dsRepoHead({ fullName: name, tab: "settings", actions: SAVE_STATE })}
    ${waitNotice}
    <div class="cards">
    ${policyCard(repo, policy, save)}
    ${reviewRunsCard(repo, config, userConfig, policy.source.legacy, blocking, save)}
    ${commitWatchCard(repo, save)}
    ${instructionsCard(config, save)}
    ${excludedFilesCard(config, save)}
    ${repoAiCard(name, config, userConfig, speeds.effective, save)}
    ${toolsCard(name, config, save)}
    ${knowledgeCard(repo, config, speeds, schedule, save)}
    ${dangerCard()}
    ${settingsFooter(configure)}
    </div>`)}
<script>
${pageScript(name, config, policy.policyData, speeds, schedule, blocking)}
</script>`,
    }),
  );
}
