import { allows } from "../allows.ts";
import { effectiveField } from "../../config_field.ts";
import { METADATA_SCRIPT, metadataField } from "./metadata_field.ts";
import {
  DISABLED_MESSAGE,
  extensionsDisabled,
  formatTimeout,
  readRegistrations,
} from "../../extensions/registry.ts";
import { html, layout, moduleOpen, skSlot, text } from "./layout.ts";
import { SAVE_STATE } from "./ui.ts";
import {
  dsBadge,
  dsCode,
  dsDl,
  dsEmpty,
  dsHead,
  dsNotice,
  dsPage,
  dsTable,
  dsTitleCell,
} from "./ds.ts";
import {
  fld,
  reviewEventHint,
  reviewEventOptions,
  saveButton,
  settingsCard,
} from "./settings_ui.ts";
import { UPDATES_SCRIPT, updatesCard } from "./updates.ts";
import {
  SECURITY_NOTICES_SCRIPT,
  securityNoticesCard,
} from "./security_notices.ts";
import { updateNotice } from "../../services/update_check.ts";
import type { UserConfig } from "../../config.ts";
import {
  aiConfigured,
  resolveAppPrivateKey,
  resolvedAiToken,
} from "../../config.ts";
import { VERSION } from "../../version.ts";
import { DEFAULT_AI_TIMEOUT_MINUTES } from "../../ai/timeout.ts";
import {
  DEFAULT_GLOBAL_REASONING_EFFORT,
  GLOBAL_REASONING_EFFORTS,
  globalReasoningEffort,
} from "../../ai/reasoning.ts";
import { appDbDir } from "../../store/app_db.ts";
import { TEMPLATE_INFO } from "../../services/review_policy.ts";
import {
  defaultAppName,
  manifestBlockedReason,
} from "../../github/app_manifest.ts";
import { scriptJson } from "./script_json.ts";

const SOURCE_URL = "https://github.com/GroophyLifefor/co-maintainer";

export type SettingsSection =
  | "ai"
  | "github"
  | "defaults"
  | "remote"
  | "server"
  | "sign-in"
  | "extensions"
  | "danger";

export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  "ai",
  "github",
  "defaults",
  "remote",
  "server",
  "sign-in",
  "extensions",
  "danger",
];

const HEADING: Record<SettingsSection, string> = {
  ai: "AI models",
  github: "GitHub",
  defaults: "Review defaults",
  remote: "Remote access",
  server: "Server",
  "sign-in": "Sign-in",
  extensions: "Extensions",
  danger: "Danger zone",
};

const NAV_HREF: Record<SettingsSection, string> = {
  ai: "/settings/ai",
  github: "/settings/github",
  defaults: "/settings/defaults",
  remote: "/settings/remote",
  server: "/settings/server",
  "sign-in": "/settings/sign-in",
  extensions: "/settings/extensions",
  danger: "/settings/danger",
};

/** Which key the jobs will use. The environment wins over the saved key, the
 * same order `resolvedAiToken` follows, so the hint must check it first. */
function keyHint(config: UserConfig): string {
  const fromEnv = resolvedAiToken({ ai: config.ai });
  if (fromEnv && config.token) {
    return "Using the key from the server's environment, which overrides the saved key";
  }
  if (fromEnv) return "Using the key from the server's environment";
  return config.token ? "A key is saved" : "No key saved";
}

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname || "localhost";
  } catch {
    return "localhost";
  }
}

/** `sk-or-v1-••••••••428`: the provider prefix and the last three
 * characters, enough to tell keys apart without showing one. A key too short
 * to keep both safely shows only dots. */
function maskKey(key: string): string {
  const prefix = /^(?:[a-z0-9]+-){1,3}/i.exec(key)?.[0] ?? "";
  if (prefix.length > 10 || key.length < prefix.length + 12) return "••••••••";
  return `${prefix}••••••••${key.slice(-3)}`;
}

export type RuntimeInfo = {
  port?: number;
  trustProxy?: boolean;
  /** `--webhook-url` or `CM_WEBHOOK_URL` when one of them wins over the
   * saved address. */
  webhookLockedBy?: string;
  /** Users are kept from the `rbac` module and the license has lost it. */
  rolesOff?: boolean;
};

/** A field the server's environment (or a startup flag) sets is shown locked,
 * with the name that sets it. Saving it here would change nothing until that
 * name is removed, and a field that looks editable but does nothing is worse
 * than one that says why. */
function envLockOf(config: UserConfig, field: string): string | undefined {
  const effective = effectiveField(config, field);
  return effective.source === "env" ? effective.envName : undefined;
}

/** A button that clears one saved value. A secret is deleted, any other
 * value is kept out of sight, see `clearedSettings`. */
function clearButton(field: string, label: string): string {
  return `<button type="button" class="btn gh sm" data-clear="${text(field)}">${text(label)}</button>`;
}

function lockAttr(name: string | undefined): string {
  return name ? " disabled" : "";
}

function lockHint(name: string | undefined): string {
  return name
    ? `<p class="hint warn">Set by <code>${text(name)}</code> on the server, which wins over this field. Remove it there to edit here.</p>`
    : "";
}

function aiCards(config: UserConfig): string {
  const aiOk = aiConfigured(config);
  const aiLock = envLockOf(config, "ai");
  const highLock = envLockOf(config, "highModel");
  const lowLock = envLockOf(config, "lowModel");
  const providers: [string, string][] = [
    ["none", "None"],
    ["openrouter", "OpenRouter"],
    ["openai", "OpenAI"],
    ["anthropic", "Anthropic"],
    ["opencode-zen", "OpenCode Zen"],
    ["opencode-go", "OpenCode Go"],
    ["openai-compatible", "OpenAI-compatible server"],
  ];
  const current = config.ai ?? "none";
  const key = config.token
    ? `<div class="secret" id="key-saved"><span class="val mono">${text(
        maskKey(config.token),
      )}</span><button type="button" class="btn sm" id="replace-key">Replace</button>${clearButton("token", "Remove")}</div>
        <input class="inp" id="token" type="password" placeholder="Paste the new key" autocomplete="off" hidden>`
    : `<input class="inp" id="token" type="password" placeholder="Paste the API key" autocomplete="off">`;
  const provider = settingsCard({
    id: "ai",
    title: "Provider and key",
    lead: "Every review, setup and sync calls this provider with this key.",
    badge: dsBadge(aiOk ? "ok" : "warn", aiOk ? "Configured" : "Not set"),
    body: `<div class="fields">
      ${fld({
        id: "ai-provider",
        label: "Provider",
        control: `<select class="inp" id="ai-provider"${lockAttr(aiLock)}>${providers
          .map(
            ([value, label]) =>
              `<option value="${value}"${value === current ? " selected" : ""}>${label}</option>`,
          )
          .join("")}</select>${lockHint(aiLock)}`,
        cli: `--ai=${text(current)}`,
      })}
      ${fld({
        id: "token",
        label: "API key",
        control: key,
        hint: text(keyHint(config)),
        cli: "--ai-key=…",
      })}
      ${fld({
        id: "ai-base-url",
        label: "Base URL",
        wide: true,
        control: `<input class="inp mono" id="ai-base-url" type="url" value="${text(config.aiBaseUrl ?? "")}" placeholder="https://your-resource.openai.azure.com/openai/v1" autocomplete="off" spellcheck="false">`,
        hint: "For an OpenAI-compatible server, such as Azure OpenAI, Bedrock, Gemini or Ollama. A new address drops the saved key unless you enter one with it.",
        cli: "--ai-base-url=URL",
      })}
    </div>`,
    save: saveButton("save-ai"),
  });
  const models = settingsCard({
    id: "ai-models",
    title: "Models",
    lead: "Type any model ID your provider accepts.",
    body: `<div class="fields">
      ${fld({
        id: "high",
        label: "Review model",
        control: `<input class="inp mono" id="high" value="${text(config.highModel ?? "")}"${lockAttr(highLock)} autocomplete="off" spellcheck="false">${lockHint(highLock)}`,
        hint: "Writes reviews and synthesizes the guides. High model in the CLI.",
        cli: "--high-model=…",
      })}
      ${fld({
        id: "low",
        label: "Extraction model",
        control: `<input class="inp mono" id="low" value="${text(config.lowModel ?? "")}"${lockAttr(lowLock)} autocomplete="off" spellcheck="false">${lockHint(lowLock)}`,
        hint: "Extracts facts from history during init and sync. A cheap model is enough. Low model in the CLI.",
        cli: "--low-model=…",
      })}
      ${fld({
        id: "reasoning-effort",
        label: "Reasoning effort",
        control: `<select class="inp" id="reasoning-effort">${GLOBAL_REASONING_EFFORTS.map(
          (level) =>
            `<option value="${level}"${
              level === globalReasoningEffort(config) ? " selected" : ""
            }>${level}</option>`,
        ).join("")}</select>`,
        hint: `How much the model reasons in every AI job. Unset means ${DEFAULT_GLOBAL_REASONING_EFFORT}. "default" sends no reasoning field, for a model that refuses it.`,
        cli: "--global-reasoning-effort=…",
      })}
      ${fld({
        id: "ai-timeout",
        label: `AI request timeout <span class="dim">(minutes)</span>`,
        control: `<input class="inp" id="ai-timeout" value="${text(config.aiTimeoutMinutes ?? "")}" placeholder="${DEFAULT_AI_TIMEOUT_MINUTES}" autocomplete="off" spellcheck="false">`,
        hint: `How long one AI request may wait for the provider before it fails. Leave blank for ${DEFAULT_AI_TIMEOUT_MINUTES} minutes.`,
      })}
    </div>`,
    save: saveButton("save-ai-models"),
  });
  return `<div class="cards">${provider}${models}</div>`;
}

/** A saved secret shown as its mask with Replace and Remove, and the field to
 * type a new one stays hidden until Replace. With nothing saved, only the
 * field. `input` is pre-escaped and carries the field's id. */
function secretField(opts: {
  id: string;
  label: string;
  saved: boolean;
  mask: string;
  clear: string;
  input: string;
  hint: string;
}): string {
  return fld({
    id: opts.id,
    label: opts.label,
    hint: opts.hint,
    control: opts.saved
      ? `<div class="secret" data-secret><span class="val mono">${opts.mask}</span><button type="button" class="btn sm" data-replace>Replace</button>${clearButton(opts.clear, "Remove")}</div><div data-secret-edit hidden>${opts.input}</div>`
      : opts.input,
  });
}

function githubCards(
  config: UserConfig,
  webhookUrl: string,
  host: string,
  webhookLockedBy?: string,
): string {
  const ghOk = Boolean(
    config.auth === "gh" || (config.auth === "pat" && config.githubPat),
  );
  const appOk = Boolean(config.githubAppId && resolveAppPrivateKey(config));
  const manifestBlock = manifestBlockedReason(webhookUrl);
  const access = settingsCard({
    id: "github",
    title: "GitHub access",
    lead: "How co-maintainer reads repositories and pull requests.",
    badge: dsBadge(ghOk ? "ok" : "warn", ghOk ? "Configured" : "Not set"),
    body: `<div class="fields">
      ${fld({
        id: "auth",
        label: "Access",
        control: `<select class="inp" id="auth"><option value="gh"${config.auth !== "pat" ? " selected" : ""}>gh CLI</option><option value="pat"${config.auth === "pat" ? " selected" : ""}>Personal access token</option></select>`,
      })}
      ${secretField({
        id: "pat",
        label: "Personal access token",
        saved: Boolean(config.githubPat),
        mask: "••••••••",
        clear: "githubPat",
        input: `<input class="inp" id="pat" type="password" placeholder="Paste the token" autocomplete="off" spellcheck="false">`,
        hint: `Read-only is enough. <a href="https://co-maintainer.com/docs/authentication.html" target="_blank" rel="noopener">Which permissions to grant</a>`,
      })}
    </div>`,
    save: saveButton("save-gh"),
  });
  const app = settingsCard({
    id: "github-app",
    title: "GitHub App",
    lead: `Posts reviews on pull requests and receives webhooks. <a href="https://co-maintainer.com/docs/github-app.html#permissions" target="_blank" rel="noopener">Permissions it needs</a>`,
    badge: dsBadge(appOk ? "ok" : "warn", appOk ? "Configured" : "Not set"),
    body: `<div class="fields">
      ${fld({
        id: "app-id",
        label: "App ID",
        control: `<input class="inp mono" id="app-id" value="${text(config.githubAppId ?? "")}" autocomplete="off" spellcheck="false">`,
      })}
      ${fld({
        id: "webhook-url",
        label: "Webhook address",
        control: `<input class="inp mono" id="webhook-url" value="${text(webhookUrl)}"${lockAttr(webhookLockedBy)} autocomplete="off" spellcheck="false">${lockHint(webhookLockedBy)}`,
        hint: "The public address GitHub sends webhook events to.",
      })}
      ${secretField({
        id: "app-key",
        label: "Private key",
        saved: Boolean(config.githubAppPrivateKey),
        mask: "Saved on this server",
        clear: "githubAppPrivateKey",
        input: `<textarea class="inp mono" id="app-key" rows="6" spellcheck="false" autocomplete="off" autocapitalize="off" placeholder="-----BEGIN RSA PRIVATE KEY-----&#10;…&#10;-----END RSA PRIVATE KEY-----"></textarea>`,
        hint: "The .pem file GitHub gave when the App was created.",
      })}
      ${secretField({
        id: "hook-secret",
        label: "Webhook secret",
        saved: Boolean(config.githubWebhookSecret),
        mask: "••••••••",
        clear: "githubWebhookSecret",
        input: `<input class="inp" id="hook-secret" type="password" placeholder="Paste the new value" autocomplete="off">`,
        hint: "Must match the secret in the App settings on GitHub, or every event is refused.",
      })}
    </div>`,
    save: saveButton("save-app"),
  });
  const create = `<section class="card"><details class="fold first"><summary><span class="sum"><span>Create a new GitHub App</span><span class="sub">${text(
    manifestBlock ??
      "Opens GitHub, then fills App ID, private key, webhook secret and OAuth in for you.",
  )}</span></span></summary><div class="fold-body"><div class="fields one">
      ${fld({
        id: "app-name",
        label: "App name",
        control: `<input class="inp mono" id="app-name" value="${text(defaultAppName(host))}" autocomplete="off" spellcheck="false">`,
        hint: "Must be unique on GitHub. Editable.",
      })}
      <div><button type="button" class="btn" id="create-app">Create GitHub App</button></div>
    </div></div></details></section>`;
  return `<div class="cards">${access}${app}${create}</div>`;
}

function extensionsCard(config: UserConfig): string {
  if (extensionsDisabled()) {
    return `<div class="cards">${settingsCard({
      id: "extensions",
      title: "Extensions",
      async: false,
      body: `<p class="hint body">${text(DISABLED_MESSAGE)}</p>`,
    })}</div>`;
  }
  const rows = readRegistrations(config, () => {});
  const list = dsTable({
    id: "ext",
    columns: [
      { label: "Name" },
      { label: "Command" },
      { label: "Repositories" },
      { label: "Runs" },
      { label: "Actions", action: true },
    ],
    rows: rows.map((row) => ({
      attrs: `data-ext="${text(row.name)}"`,
      cells: [
        dsTitleCell(
          `${text(row.name)}${row.disabled ? ` ${dsBadge("warn", "Disabled")}` : ""}`,
        ),
        `<code class="copy-val">${text(row.command)}</code>`,
        text(row.repos),
        `<span class="muted">${text(
          `${(row.reviewTypes ?? ["all"]).join(", ")}${row.runAfter ? ` · after ${row.runAfter}` : ""} · ${formatTimeout(row.timeoutSeconds)}`,
        )}</span>`,
        `<div class="row-acts"><button type="button" class="btn sm" data-ext-toggle="${row.disabled ? "enable" : "disable"}">${row.disabled ? "Enable" : "Disable"}</button><button type="button" class="btn sm danger" data-ext-remove>Remove</button></div>`,
      ],
    })),
  });
  const registered = settingsCard({
    id: "extensions",
    title: "Registered extensions",
    lead: `Commands that run around every review and add their findings to it. See <a href="https://co-maintainer.com/docs/extensions.html" target="_blank" rel="noopener">Extensions</a>.`,
    flush: rows.length > 0,
    body:
      rows.length === 0
        ? dsEmpty({ title: "No extension is registered" })
        : list,
  });
  const register = settingsCard({
    id: "ext-register-card",
    title: "Register an extension",
    body: `${dsNotice("warn", {
      title: "The command runs as the user that runs the server",
      body: "It can read every file that user can read, config.json included. Register only commands you trust.",
    })}<div class="fields">
      ${fld({ id: "ext-name", label: "Name", control: `<input class="inp" id="ext-name" placeholder="qa-vision" autocomplete="off" spellcheck="false">`, cli: "--name=…" })}
      ${fld({ id: "ext-timeout", label: "Timeout", control: `<input class="inp" id="ext-timeout" placeholder="10m" autocomplete="off" spellcheck="false">`, hint: "For example <code>90s</code> or <code>10m</code>.", cli: "--timeout=…" })}
      ${fld({ id: "ext-command", label: "Command", wide: true, control: `<input class="inp mono" id="ext-command" placeholder="/usr/bin/node /opt/check.mjs {{details_path}}" autocomplete="off" spellcheck="false">`, cli: "--command=…" })}
      ${fld({ id: "ext-repos", label: "Repositories", control: `<input class="inp" id="ext-repos" placeholder="*" autocomplete="off" spellcheck="false">`, cli: "--repos=…" })}
      ${fld({ id: "ext-types", label: "Review types", control: `<input class="inp" id="ext-types" placeholder="all, or local,pr,remote" autocomplete="off" spellcheck="false">`, cli: "--review-types=…" })}
      ${fld({ id: "ext-run-after", label: "Run after", control: `<input class="inp" id="ext-run-after" placeholder="an extension name, or review" autocomplete="off" spellcheck="false">`, cli: "--run-after=…" })}
    </div>`,
    save: saveButton("ext-register", "Register"),
  });
  return `<div class="cards">${registered}${register}</div>`;
}

const SIMPLE_SWITCHES_NOTE =
  "Simple switches review everyone except drafts and bots.";

/** What the line under the default policy says about the choice made. */
function policyNote(policy: UserConfig["reviewPolicy"]): string {
  if (policy === undefined) return SIMPLE_SWITCHES_NOTE;
  if (typeof policy !== "string") return "Custom rules come from a file.";
  return TEMPLATE_INFO.find((item) => item.name === policy)?.description ?? "";
}

function defaultsCards(config: UserConfig): string {
  const blockLock = envLockOf(config, "reviewBlocking");
  const policy = settingsCard({
    id: "defaults",
    title: "Defaults for new repositories",
    lead: "New repositories start with these. Each repository can change them in its own settings.",
    body: `<div class="fields">
      ${fld({
        id: "def-policy",
        label: "Who gets a review",
        wide: true,
        control: `<select class="inp" id="def-policy">
            <option value=""${config.reviewPolicy === undefined ? " selected" : ""}>Simple switches</option>
            ${TEMPLATE_INFO.map(
              (item) =>
                `<option value="${text(item.name)}"${config.reviewPolicy === item.name ? " selected" : ""}>${text(item.label)}</option>`,
            ).join("")}
            ${
              typeof config.reviewPolicy === "object"
                ? `<option value="__custom" selected>Custom rules from a file</option>`
                : ""
            }
          </select>${dsCode("co-maintainer set --review-policy-file=policy.json")}`,
        hint: `<span id="def-policy-desc">${text(
          policyNote(config.reviewPolicy),
        )}</span>`,
      })}
      ${fld({
        id: "def-blocking",
        label: "A finding blocks the pull request when",
        control: `<select class="inp" id="def-blocking"${lockAttr(blockLock)}>
            <option value="model"${(config.reviewBlocking ?? "model") === "model" ? " selected" : ""}>The model says so</option>
            <option value="severity"${config.reviewBlocking === "severity" ? " selected" : ""}>Severity is Critical or High</option>
          </select>${lockHint(blockLock)}`,
        hint: "Every repository uses this unless its own settings choose another rule.",
        cli: `--review-blocking=${text(config.reviewBlocking ?? "model")}`,
      })}
      ${metadataField({
        id: "def-metadata",
        value: config.reviewMetadata,
        lock: envLockOf(config, "reviewMetadata"),
      })}
      ${fld({
        id: "def-review-event",
        label: "How the review is posted",
        control: `<select class="inp" id="def-review-event">
            ${reviewEventOptions(config.reviewEvent ?? "auto")}
          </select>`,
        hint: reviewEventHint(
          "What the App posts after a review, unless a repository chooses its own.",
        ),
        cli: `--review-event=${text(config.reviewEvent ?? "auto")}`,
      })}
    </div>`,
    save: saveButton("save-def-policy"),
  });
  const reads = settingsCard({
    id: "defaults-reads",
    title: "What knowledge reads",
    lead: "How much history setup and sync read for a new repository. More history learns more rules and costs more, once.",
    body: `<div class="fields">
      ${fld({ id: "def-months", label: "Months of pull requests", control: `<input class="inp" id="def-months" value="${text(config.defaults?.maxPrMonths ?? "")}" autocomplete="off" spellcheck="false">`, cli: "--max-pr-months=…" })}
      ${fld({ id: "def-commits", label: "Commits", control: `<input class="inp" id="def-commits" value="${text(config.defaults?.maxCommits ?? "")}" autocomplete="off" spellcheck="false">`, cli: "--max-commits=…" })}
      ${fld({ id: "def-lines", label: "Max lines per pull request", control: `<input class="inp" id="def-lines" value="${text(config.defaults?.maxPullRequestChangeLines ?? "")}" autocomplete="off" spellcheck="false">`, cli: "--max-pull-request-change-lines=…" })}
    </div>`,
    save: saveButton("save-def"),
  });
  return `<div class="cards">${policy}${reads}</div>`;
}

function runtimeCard(runtime: RuntimeInfo): string {
  const port = runtime.port === undefined ? "unknown" : String(runtime.port);
  return settingsCard({
    id: "runtime",
    title: "This server",
    async: false,
    body: dsDl([
      { k: "Version", v: text(VERSION) },
      { k: "Port", v: text(port) },
      { k: "Behind a proxy", v: runtime.trustProxy ? "Yes" : "No" },
      { k: "Data", v: `<code class="copy-val">${text(appDbDir())}</code>` },
      {
        k: "Source",
        v: `<a href="${SOURCE_URL}" target="_blank" rel="noopener">${text(SOURCE_URL.replace("https://", ""))}</a>`,
      },
      { k: "Developed by", v: "co-maintainer" },
    ]),
  });
}

function serverCards(config: UserConfig, runtime: RuntimeInfo): string {
  const queue = settingsCard({
    id: "server",
    title: "Job queue",
    lead: "How much background work runs at once, and how fast it writes to GitHub.",
    body: `<div class="fields">
      ${fld({ id: "max-jobs", label: "Max concurrent jobs", control: `<input class="inp" id="max-jobs" value="${text(config.maxConcurrentJobs ?? "")}" placeholder="No limit" autocomplete="off" spellcheck="false">`, hint: "Setup, sync and review jobs at once, across all repositories. Leave blank for no limit." })}
      ${fld({ id: "queue-age", label: `Queue age limit <span class="dim">(minutes)</span>`, control: `<input class="inp" id="queue-age" value="${text(config.queueMaxAgeMinutes ?? "")}" placeholder="1440" autocomplete="off" spellcheck="false">`, hint: "A review that waited longer than this is skipped, with a note on the pull request. Leave blank for 1440 (24 hours). Values under 60 count as 60." })}
      ${fld({ id: "content-writes", label: "Content writes per hour", control: `<input class="inp" id="content-writes" value="${text(config.contentWritesPerHour ?? "")}" placeholder="450" autocomplete="off" spellcheck="false">`, hint: "How many reviews and comments one GitHub installation may post in an hour. GitHub allows 500, so more than 500 counts as 500. Leave blank for 450." })}
      ${fld({ id: "remote-tool-chars", label: `Max tool output <span class="dim">(characters)</span>`, control: `<input class="inp" id="remote-tool-chars" value="${text(config.remoteToolOutputMaxChars ?? "")}" placeholder="500000" autocomplete="off" spellcheck="false">`, hint: "What one tool call of a remote review may return. Leave blank for 500000." })}
    </div>`,
    save: saveButton("save-server"),
  });
  return `<div class="cards">${runtimeCard(runtime)}${updatesCard(updateNotice())}${securityNoticesCard()}${queue}</div>`;
}

function remoteCards(config: UserConfig): string {
  const lock = envLockOf(config, "remoteByokPolicy");
  const byok = config.remoteByokPolicy ?? "off";
  const tokens = settingsCard({
    id: "remote",
    title: "Remote review tokens",
    lead: `A token lets <code>co-maintainer review --remote</code> run on a laptop or in CI with this server's knowledge and key. Each token can review and read the guides of <b>every active repository</b>, so treat it as server-wide and delete one that leaks.`,
    flush: true,
    body: `<div id="remote-token-list" class="tbl-wrap"><p class="hint body">Loading…</p></div>`,
  });
  const create = settingsCard({
    id: "remote-create",
    title: "Create a token",
    body: `<div id="remote-token-secret" hidden></div><div class="fields one">
      ${fld({
        id: "remote-token-name",
        label: "Name",
        control: `<div class="row"><input class="inp" id="remote-token-name" placeholder="For example: laptop" autocomplete="off" data-no-dirty><button type="button" class="btn pri" id="create-remote-token">Create token</button></div>`,
        hint: "The secret is shown once when the token is created. A name says where the token lives, so you know which one to delete.",
      })}
      <label class="check"><input type="checkbox" id="remote-token-mcp-read" data-no-dirty><span class="txt"><b>Grant <code>mcp:read</code></b><span>The token can also read reviews through the co-maintainer MCP, when access is on.</span></span></label>
    </div>`,
  });
  const policy = settingsCard({
    id: "remote-policy",
    title: "Who pays for remote reviews",
    lead: "A developer can send their own AI key with a remote review.",
    body: `<div class="fields">
      ${fld({
        id: "remote-byok-policy",
        label: "Client key policy",
        wide: true,
        control: `<select class="inp" id="remote-byok-policy"${lockAttr(lock)}>
            <option value="off"${byok === "off" ? " selected" : ""}>Refuse a client key: this server's key pays</option>
            <option value="allow"${byok === "allow" ? " selected" : ""}>Accept a client key, fall back to this server's key</option>
            <option value="require"${byok === "require" ? " selected" : ""}>Require a client key: this server's key never pays</option>
          </select>${lockHint(lock)}`,
        hint: "Whether <code>review --remote</code> clients may send their own AI key. The <code>CM_REMOTE_BYOK_POLICY</code> variable on the server wins over this field.",
      })}
    </div>`,
    save: saveButton("save-remote-byok", "Save policy"),
  });
  const limits = settingsCard({
    id: "remote-limits",
    title: "Limits",
    lead: "Keep one token from taking every worker.",
    body: `<div class="fields">
      ${fld({ id: "remote-per-token", label: "Max remote reviews per token", control: `<input class="inp" id="remote-per-token" value="${text(config.maxConcurrentRemoteReviewsPerToken ?? "")}" placeholder="No limit" autocomplete="off" spellcheck="false">`, hint: "Reviews one token may run at once. Leave blank for no limit." })}
      ${fld({ id: "remote-timeout", label: `Remote sync timeout <span class="dim">(seconds)</span>`, control: `<input class="inp" id="remote-timeout" value="${text(config.remoteSyncTimeoutSeconds ?? "")}" placeholder="10" autocomplete="off" spellcheck="false">`, hint: "How long a remote review waits for the knowledge to sync before it starts with what it has. Leave blank for 10 seconds." })}
    </div>`,
    save: saveButton("save-remote-limits"),
  });
  const mcp = settingsCard({
    id: "mcp-access",
    title: "co-maintainer MCP",
    lead: `Lets a remote token with <code>mcp:read</code> read this server's open findings, fix suggestions, repository rules and review settings. See <a href="https://co-maintainer.com/docs/mcp.html" target="_blank" rel="noopener">co-maintainer MCP</a>.`,
    body: `<div class="fields one">
      <div class="toggle-row wide"><input type="checkbox" role="switch" class="switch" id="co-maintainer-mcp-access"${
        config.coMaintainerMcpAccess === true ? " checked" : ""
      }><div class="txt"><label for="co-maintainer-mcp-access">co-maintainer MCP access</label><span>Off by default. While it is off, every read is refused.</span></div></div>
    </div>`,
    save: saveButton("save-mcp-access"),
  });
  return `<div class="cards">${tokens}${create}${mcp}${policy}${limits}</div>`;
}

function dangerCard(): string {
  return `<div class="cards"><section class="card danger-card" id="danger" data-async>${skSlot()}<div class="card-head"><div><h2>Clear all knowledge</h2><p>Delete the guides and saved settings of every repository on this server.</p></div></div><div class="card-body"><div class="grid-2"><div><b>Deleted</b><ul class="facts hint body"><li>The review guide, detailed guide, codebase notes, repository instructions and contribution skill of every repository</li><li>Their saved repository settings</li></ul></div><div><b>Kept</b><ul class="facts hint body"><li>The repository records, their reviews and costs</li><li>Remote tokens, extensions and these settings</li></ul></div></div>
      <label class="check"><input type="checkbox" id="clear-all-cache" data-no-dirty><span class="txt"><b>Also delete the cached evidence</b><span>Pull request listings, costs, clones and worktrees. Without them the next sync reads everything from GitHub again.</span></span></label>
      ${
        allows("repo.clear")
          ? `<div><button type="button" class="btn danger pri" id="clear-all">Clear all knowledge</button></div>`
          : ""
      }</div></section></div>`;
}

function signInCards(config: UserConfig, rolesOff = false): string {
  const secretHint = config.githubOAuthClientSecret
    ? "Leave blank to keep the saved secret."
    : "From the GitHub App.";
  return `<div class="cards">
    <section class="card" id="access" data-async>
      ${skSlot()}
      <div class="card-head"><div><h2>Sign-in methods</h2><p>Turn on one or both. The <code>--disable-auth</code> and <code>--enable-auth</code> flags of <code>co-maintainer serve</code> win for that run.</p></div></div>
      <div class="card-body"><div class="fields">
        <div class="toggle-row wide"><input type="checkbox" role="switch" class="switch" id="password-auth"${
          config.passwordAuthDisabled ? "" : " checked"
        }><div class="txt"><label for="password-auth">Password sign-in</label><span>The first start printed a generated password to the server console. Change it in the Password card below.</span></div></div>
        <div class="toggle-row wide"><input type="checkbox" role="switch" class="switch" id="github-auth"${
          config.githubAuthEnabled ? " checked" : ""
        }><div class="txt"><label for="github-auth">GitHub sign-in</label><span>${
          moduleOpen("rbac")
            ? "The users on this server sign in through OAuth, without the password."
            : rolesOff
              ? "Admins on this server sign in through OAuth, without the password."
              : "One GitHub account signs in through OAuth, without the password."
        }</span></div></div>
        <div class="field"><label for="oauth-client-id">OAuth client ID</label>
          <input class="inp mono" id="oauth-client-id" value="${text(config.githubOAuthClientId ?? "")}" autocomplete="off" spellcheck="false"></div>
        <div class="field"><label for="oauth-client-secret">OAuth client secret</label>
          <input class="inp" id="oauth-client-secret" type="password" autocomplete="off" aria-describedby="oauth-client-secret-h" placeholder="${
            config.githubOAuthClientSecret
              ? "Leave blank to keep the saved secret"
              : ""
          }"><p class="hint" id="oauth-client-secret-h">${secretHint}</p></div>
        <div class="field"><label for="oauth-allowed-user">Allowed GitHub username</label>
          <input class="inp" id="oauth-allowed-user" value="${text(config.githubOAuthAllowedUser ?? "")}" autocomplete="off" spellcheck="false" aria-describedby="oauth-allowed-user-h"><p class="hint" id="oauth-allowed-user-h">${
            moduleOpen("rbac")
              ? `The users listed in <a href="/settings/users">Users</a> can sign in through GitHub.`
              : rolesOff
                ? "Only admins can sign in through GitHub while roles are off."
                : "Only this account can sign in through GitHub."
          }</p></div>
        <p class="hint body wide">Locked out? Run <code>co-maintainer login-link</code> on the server. It prints a link that signs in once, within five minutes.</p>
      </div></div>
      <div class="card-foot"><span></span><button class="btn pri" id="save-access">Save</button></div>
    </section>
    <section class="card" id="password" data-async>
      ${skSlot()}
      <div class="card-head"><div><h2>Password</h2><p>Changing it signs out every other browser.</p></div></div>
      <div class="card-body"><div class="fields one">
        <div class="field"><label for="pw-current">Current password</label>
          <input class="inp" id="pw-current" type="password" autocomplete="current-password" spellcheck="false"></div>
        <div class="field"><label for="pw-new">New password</label>
          <input class="inp" id="pw-new" type="password" autocomplete="new-password" spellcheck="false" aria-describedby="pw-new-h"><p class="hint" id="pw-new-h">8 to 200 characters.</p></div>
        <div class="field"><label for="pw-repeat">Repeat the new password</label>
          <input class="inp" id="pw-repeat" type="password" autocomplete="new-password" spellcheck="false"></div>
      </div></div>
      <div class="card-foot"><span></span><button class="btn pri" id="save-password">Change password</button></div>
    </section>
  </div>`;
}

function cardForSection(
  section: SettingsSection,
  config: UserConfig,
  webhookUrl: string,
  host: string,
  runtime: RuntimeInfo,
): string {
  switch (section) {
    case "ai":
      return aiCards(config);
    case "github":
      return githubCards(config, webhookUrl, host, runtime.webhookLockedBy);
    case "defaults":
      return defaultsCards(config);
    case "remote":
      return remoteCards(config);
    case "server":
      return serverCards(config, runtime);
    case "sign-in":
      return signInCards(config, runtime.rolesOff);
    case "extensions":
      return extensionsCard(config);
    case "danger":
      return dangerCard();
  }
}

/** The helpers shared by every settings script, so a page only needs the block
 * for its own card. Kept in one place rather than copied per page. */
const SCRIPT_COMMON = `
function save(btn, body) {
  var card = btn.closest("[data-async]");
  saveStarted(card);
  run(btn, card, async function() {
    await api("PUT", "/api/settings", body);
    saved(btn, card);
  });
}
document.querySelectorAll("[data-clear]").forEach(function(btn) {
  btn.addEventListener("click", function() {
    var card = btn.closest("[data-async]");
    saveStarted(card);
    run(btn, card, async function() {
      await api("PUT", "/api/settings", { clear: [btn.getAttribute("data-clear")] });
      location.reload();
    });
  });
});
function positiveOrNull(raw, label) {
  if (raw === "") return { ok: true, value: null };
  var n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    return { ok: false, message: label + " must be a positive whole number, or blank." };
  }
  return { ok: true, value: n };
}
function escHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function cardFor(btn) { return btn.closest("[data-async]"); }
function showSecret(token) {
  var box = document.getElementById("remote-token-secret");
  box.hidden = false;
  box.replaceChildren();
  var notice = document.createElement("div");
  notice.className = "notice ok";
  notice.setAttribute("role", "status");
  var txt = document.createElement("div");
  txt.className = "txt";
  var title = document.createElement("b");
  title.textContent = "Copy this token now. It is not shown again.";
  var wrap = document.createElement("div");
  wrap.className = "code-wrap";
  var pre = document.createElement("pre");
  pre.className = "code-block";
  var code = document.createElement("code");
  code.textContent = token;
  pre.appendChild(code);
  var copy = document.createElement("button");
  copy.type = "button";
  copy.className = "btn sm copy";
  copy.setAttribute("data-copy", "");
  copy.textContent = "Copy";
  wrap.appendChild(pre);
  wrap.appendChild(copy);
  txt.appendChild(title);
  txt.appendChild(wrap);
  var acts = document.createElement("div");
  acts.className = "actions";
  var dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.className = "btn";
  dismiss.textContent = "I have saved it";
  dismiss.addEventListener("click", function() {
    box.hidden = true;
    box.replaceChildren();
  });
  acts.appendChild(dismiss);
  notice.appendChild(txt);
  notice.appendChild(acts);
  box.appendChild(notice);
}
document.querySelectorAll("[data-secret]").forEach(function(box) {
  var edit = box.parentNode.querySelector("[data-secret-edit]");
  var replace = box.querySelector("[data-replace]");
  if (!edit || !replace) return;
  replace.addEventListener("click", function() {
    box.hidden = true;
    edit.hidden = false;
    var input = edit.querySelector("input, textarea");
    if (input) input.focus();
  });
});
async function loadRemoteTokens() {
  var el = document.getElementById("remote-token-list");
  if (!el) return;
  try {
    var rows = await api("GET", "/api/remote-tokens");
    if (!rows.length) {
      el.innerHTML = "<div class='empty'><p class='empty-t'><b>No tokens yet</b></p></div>";
      return;
    }
    el.innerHTML = "<table class='tbl'><thead><tr><th scope='col'>Name</th><th scope='col'>Status</th><th scope='col'>Permissions</th><th scope='col' class='r'>Reviews (30d)</th><th scope='col' class='r'>Cost (30d)</th><th scope='col' class='w-act'><span class='sr'>Actions</span></th></tr></thead><tbody>" +
      rows.map(function(r) {
        return "<tr data-row><td class='first' data-label='Name'><span class='t'><span>" + escHtml(r.name) + "</span></span></td>" +
          "<td data-label='Status'><span class='badge" + (r.active ? " ok" : "") + "'>" + (r.active ? "Active" : "Inactive") + "</span></td>" +
          "<td data-label='Permissions'><span>" + (r.mcpRead ? "Review, <code>mcp:read</code>" : "Review") + "</span></td>" +
          "<td class='r' data-label='Reviews (30d)'>" + r.reviews30d + "</td><td class='r' data-label='Cost (30d)'>" + escHtml(r.cost30dLabel) + "</td>" +
          "<td class='w-act' data-label=''><div class='row-acts'><button type='button' class='btn sm' data-token-id='" + escHtml(r.id) + "' data-active='" + r.active + "'>" +
          (r.active ? "Deactivate" : "Activate") + "</button>" +
          "<button type='button' class='btn sm danger' data-delete-token='" + escHtml(r.id) + "'>Delete</button></div></td></tr>";
      }).join("") + "</tbody></table>";
    el.querySelectorAll("[data-token-id]").forEach(function(btn) {
      btn.addEventListener("click", function() {
        var id = btn.getAttribute("data-token-id");
        var active = btn.getAttribute("data-active") === "true";
        run(btn, cardFor(btn), async function() {
          await api("PATCH", "/api/remote-tokens/" + id, { active: !active });
          await loadRemoteTokens();
        });
      });
    });
    el.querySelectorAll("[data-delete-token]").forEach(function(btn) {
      btn.addEventListener("click", function() {
        if (!confirm("Delete this token? In-flight remote reviews will be canceled.")) return;
        var id = btn.getAttribute("data-delete-token");
        run(btn, cardFor(btn), async function() {
          await api("DELETE", "/api/remote-tokens/" + id);
          await loadRemoteTokens();
        });
      });
    });
  } catch (e) {
    el.textContent = "Could not load tokens.";
  }
}
`;

const SCRIPT_AI = `
var replaceKey = document.getElementById("replace-key");
if (replaceKey) replaceKey.addEventListener("click", function() {
  var input = document.getElementById("token");
  input.hidden = false;
  input.focus();
  document.getElementById("key-saved").hidden = true;
});
document.getElementById("save-ai").addEventListener("click", function() {
  save(this, {
    ai: document.getElementById("ai-provider").value,
    aiBaseUrl: document.getElementById("ai-base-url").value.trim(),
    token: document.getElementById("token").value
  });
});
document.getElementById("save-ai-models").addEventListener("click", function() {
  var timeout = positiveOrNull(document.getElementById("ai-timeout").value.trim(), "AI request timeout");
  if (!timeout.ok) { fail(this.closest("[data-async]"), timeout.message, function () {}); return; }
  save(this, {
    highModel: document.getElementById("high").value,
    lowModel: document.getElementById("low").value,
    aiTimeoutMinutes: timeout.value,
    globalReasoningEffort: document.getElementById("reasoning-effort").value
  });
});
`;

const SCRIPT_GITHUB = `
document.getElementById("save-gh").addEventListener("click", function() {
  save(this, {
    auth: document.getElementById("auth").value,
    githubPat: document.getElementById("pat").value
  });
});
document.getElementById("save-app").addEventListener("click", function() {
  save(this, {
    githubAppId: document.getElementById("app-id").value,
    githubAppPrivateKey: document.getElementById("app-key").value,
    githubWebhookSecret: document.getElementById("hook-secret").value,
    webhookUrl: document.getElementById("webhook-url").value
  });
});
document.getElementById("create-app").addEventListener("click", function() {
  var card = this.closest("[data-async]");
  var name = document.getElementById("app-name").value.trim();
  if (!name) {
    fail(card, "Enter a name for the GitHub App.", function () {});
    return;
  }
  var form = document.createElement("form");
  form.method = "POST";
  form.action = "/github/app-manifest";
  form.style.display = "none";
  var field = document.createElement("input");
  field.type = "hidden";
  field.name = "name";
  field.value = name;
  form.appendChild(field);
  document.body.appendChild(form);
  form.submit();
});
`;

const SCRIPT_DEFAULTS = `
${METADATA_SCRIPT}
var POLICY_INFO = ${scriptJson(TEMPLATE_INFO)};
document.getElementById("def-policy").addEventListener("change", function() {
  var value = this.value;
  var text = value === "__custom" ? "Custom rules come from a file." : "${SIMPLE_SWITCHES_NOTE}";
  POLICY_INFO.forEach(function(item) { if (item.name === value) text = item.description; });
  document.getElementById("def-policy-desc").textContent = text;
});
document.getElementById("save-def-policy").addEventListener("click", function() {
  var body = {};
  var policy = document.getElementById("def-policy").value;
  if (policy !== "__custom") body.reviewPolicy = policy === "" ? null : policy;
  var blocking = document.getElementById("def-blocking");
  if (!blocking.disabled) body.reviewBlocking = blocking.value;
  body.reviewEvent = document.getElementById("def-review-event").value;
  if (!document.getElementById("def-metadata").disabled) body.reviewMetadata = metadataValue("def-metadata");
  save(this, body);
});
document.getElementById("save-def").addEventListener("click", function() {
  var card = this.closest("[data-async]");
  var months = positiveOrNull(document.getElementById("def-months").value.trim(), "Months of pull requests");
  if (!months.ok) { fail(card, months.message, function () {}); return; }
  var commits = positiveOrNull(document.getElementById("def-commits").value.trim(), "Commits");
  if (!commits.ok) { fail(card, commits.message, function () {}); return; }
  var lines = positiveOrNull(document.getElementById("def-lines").value.trim(), "Max lines per pull request");
  if (!lines.ok) { fail(card, lines.message, function () {}); return; }
  save(this, {
    defaults: {
      maxPrMonths: months.value,
      maxCommits: commits.value,
      maxPullRequestChangeLines: lines.value
    }
  });
});
`;

const SCRIPT_SERVER = `
document.getElementById("save-server").addEventListener("click", function() {
  var card = this.closest("[data-async]");
  var jobs = positiveOrNull(document.getElementById("max-jobs").value.trim(), "Max concurrent jobs");
  if (!jobs.ok) { fail(card, jobs.message, function () {}); return; }
  var queueAge = positiveOrNull(document.getElementById("queue-age").value.trim(), "Queue age limit");
  if (!queueAge.ok) { fail(card, queueAge.message, function () {}); return; }
  var contentWrites = positiveOrNull(document.getElementById("content-writes").value.trim(), "Content writes per hour");
  if (!contentWrites.ok) { fail(card, contentWrites.message, function () {}); return; }
  var toolChars = positiveOrNull(document.getElementById("remote-tool-chars").value.trim(), "Max tool output");
  if (!toolChars.ok) { fail(card, toolChars.message, function () {}); return; }
  save(this, {
    maxConcurrentJobs: jobs.value,
    queueMaxAgeMinutes: queueAge.value,
    contentWritesPerHour: contentWrites.value,
    remoteToolOutputMaxChars: toolChars.value
  });
});
`;

const SCRIPT_REMOTE = `
loadRemoteTokens();
document.getElementById("create-remote-token").addEventListener("click", function() {
  var name = document.getElementById("remote-token-name").value.trim();
  if (!name) {
    fail(this.closest("[data-async]"), "Enter a name for the token.", function () {});
    return;
  }
  run(this, this.closest("[data-async]"), async function() {
    var mcpRead = document.getElementById("remote-token-mcp-read");
    var created = await api("POST", "/api/remote-tokens", { name: name, mcpRead: mcpRead.checked });
    showSecret(created.token);
    document.getElementById("remote-token-name").value = "";
    mcpRead.checked = false;
    await loadRemoteTokens();
  });
});
document.getElementById("save-mcp-access").addEventListener("click", function() {
  save(this, {
    coMaintainerMcpAccess: document.getElementById("co-maintainer-mcp-access").checked
  });
});
document.getElementById("save-remote-byok").addEventListener("click", function() {
  save(this, {
    remoteByokPolicy: document.getElementById("remote-byok-policy").value
  });
});
document.getElementById("save-remote-limits").addEventListener("click", function() {
  var card = this.closest("[data-async]");
  var perToken = positiveOrNull(document.getElementById("remote-per-token").value.trim(), "Max remote reviews per token");
  if (!perToken.ok) { fail(card, perToken.message, function () {}); return; }
  var timeout = positiveOrNull(document.getElementById("remote-timeout").value.trim(), "Remote sync timeout");
  if (!timeout.ok) { fail(card, timeout.message, function () {}); return; }
  save(this, {
    maxConcurrentRemoteReviewsPerToken: perToken.value,
    remoteSyncTimeoutSeconds: timeout.value
  });
});
`;

const SCRIPT_SIGNIN = `
document.getElementById("save-access").addEventListener("click", function() {
  save(this, {
    passwordAuthDisabled: !document.getElementById("password-auth").checked,
    githubAuthEnabled: document.getElementById("github-auth").checked,
    githubOAuthClientId: document.getElementById("oauth-client-id").value,
    githubOAuthClientSecret: document.getElementById("oauth-client-secret").value,
    githubOAuthAllowedUser: document.getElementById("oauth-allowed-user").value
  });
});
document.getElementById("save-password").addEventListener("click", function() {
  var btn = this;
  var card = btn.closest("[data-async]");
  var next = document.getElementById("pw-new").value;
  if (next !== document.getElementById("pw-repeat").value) {
    fail(card, "The two new passwords do not match.", function () {});
    return;
  }
  saveStarted(card);
  run(btn, card, async function() {
    await api("POST", "/api/settings/password", {
      currentPassword: document.getElementById("pw-current").value,
      newPassword: next
    });
    ["pw-current", "pw-new", "pw-repeat"].forEach(function(id) {
      document.getElementById(id).value = "";
    });
    markSaved(card);
    toast("Password changed");
  });
});
`;

const SCRIPT_DANGER = `
var clearAll = document.getElementById("clear-all");
if (clearAll) clearAll.addEventListener("click", function() {
  if (!confirm("Delete the guides and saved settings for every repository on this server?")) return;
  var includeCache = document.getElementById("clear-all-cache").checked;
  var btn = this;
  run(btn, btn.closest("[data-async]"), async function() {
    var done = await clearKnowledge("/api/knowledge", includeCache);
    if (done !== false) location.reload();
  });
});
`;

const SCRIPT_EXTENSIONS = `
(function() {
  var card = document.getElementById("extensions");
  if (!card || !document.getElementById("ext-register")) return;
  function call(btn, method, path, body) {
    var owner = btn.closest("[data-async]") || card;
    saveStarted(owner);
    run(btn, owner, async function() {
      await api(method, path, body);
      location.reload();
    });
  }
  document.getElementById("ext-register").addEventListener("click", function() {
    var value = function(id) { return document.getElementById(id).value.trim(); };
    call(this, "POST", "/api/extensions", {
      name: value("ext-name"),
      command: value("ext-command"),
      repos: value("ext-repos"),
      reviewTypes: value("ext-types"),
      runAfter: value("ext-run-after"),
      timeout: value("ext-timeout")
    });
  });
  card.querySelectorAll("[data-ext]").forEach(function(row) {
    var name = encodeURIComponent(row.getAttribute("data-ext"));
    var toggle = row.querySelector("[data-ext-toggle]");
    toggle.addEventListener("click", function() {
      call(toggle, "PATCH", "/api/extensions/" + name, { disabled: toggle.getAttribute("data-ext-toggle") === "disable" });
    });
    var remove = row.querySelector("[data-ext-remove]");
    remove.addEventListener("click", function() {
      if (remove.getAttribute("data-armed") !== "1") {
        remove.setAttribute("data-armed", "1");
        remove.textContent = "Click again to remove";
        return;
      }
      call(remove, "DELETE", "/api/extensions/" + name);
    });
  });
})();
`;

const SCRIPT_BY_SECTION: Record<SettingsSection, string> = {
  ai: SCRIPT_AI,
  github: SCRIPT_GITHUB,
  defaults: SCRIPT_DEFAULTS,
  remote: SCRIPT_REMOTE,
  server: SCRIPT_SERVER + UPDATES_SCRIPT + SECURITY_NOTICES_SCRIPT,
  "sign-in": SCRIPT_SIGNIN,
  extensions: SCRIPT_EXTENSIONS,
  danger: SCRIPT_DANGER,
};

/** The combined `/settings` landing keeps every card (and the old bookmarks
 * working) while each heading also has its own page. */
export function renderSettings(
  username: string,
  config: UserConfig,
  webhookUrl: string,
  baseUrl: string,
  runtime: RuntimeInfo = {},
): Response {
  return settingsPage(
    username,
    config,
    webhookUrl,
    baseUrl,
    SETTINGS_SECTIONS,
    "AI models",
    "Settings · co-maintainer",
    NAV_HREF.ai,
    true,
    runtime,
  );
}

export function renderSettingsPage(
  username: string,
  config: UserConfig,
  webhookUrl: string,
  baseUrl: string,
  section: SettingsSection,
  runtime: RuntimeInfo = {},
): Response | undefined {
  if (!SETTINGS_SECTIONS.includes(section)) return undefined;
  return settingsPage(
    username,
    config,
    webhookUrl,
    baseUrl,
    [section],
    HEADING[section],
    `${HEADING[section]} · co-maintainer`,
    NAV_HREF[section],
    false,
    runtime,
  );
}

const DEFAULT_LEAD = "Used by every repository unless it overrides them.";

/** What a settings page says under its title when it is not the default. */
const SECTION_LEAD: Partial<Record<SettingsSection, string>> = {
  "sign-in": "The password and the GitHub account that open this dashboard.",
};

function settingsPage(
  username: string,
  config: UserConfig,
  webhookUrl: string,
  baseUrl: string,
  sections: readonly SettingsSection[],
  heading: string,
  title: string,
  active: string,
  combined: boolean,
  runtime: RuntimeInfo,
): Response {
  const host = hostOf(baseUrl);
  const cards = sections
    .map((section) =>
      cardForSection(section, config, webhookUrl, host, runtime),
    )
    .join("");
  const fragment = combined
    ? `
(function() {
  var map = {
    ai: "/settings/ai", github: "/settings/github", defaults: "/settings/defaults",
    remote: "/settings/remote", server: "/settings/server",
    access: "/settings/sign-in", signin: "/settings/sign-in", password: "/settings/sign-in",
    extensions: "/settings/extensions", danger: "/settings/danger"
  };
  var id = location.hash.replace(/^#/, "").toLowerCase();
  if (map[id]) location.replace(map[id]);
})();`
    : "";
  const script =
    SCRIPT_COMMON +
    sections.map((section) => SCRIPT_BY_SECTION[section]).join("") +
    fragment;
  return html(
    layout({
      title,
      username,
      active,
      body: `${dsPage(
        `${dsHead({
          title: heading,
          lead: combined
            ? DEFAULT_LEAD
            : (SECTION_LEAD[sections[0]!] ?? DEFAULT_LEAD),
          crumbs: [{ label: "Settings" }, { label: heading }],
          actions: SAVE_STATE,
        })}${cards}`,
      )}
<script>${script}</script>`,
    }),
    200,
    // The page with the security notices form sends no address of this server
    // to the site that form goes to.
    sections.includes("server") ? { "referrer-policy": "no-referrer" } : {},
  );
}
