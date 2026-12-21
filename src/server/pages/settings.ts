import { effectiveField } from "../../cli/commands/config.ts";
import {
  DISABLED_MESSAGE,
  extensionsDisabled,
  formatTimeout,
  readRegistrations,
} from "../../extensions/registry.ts";
import { html, layout, skSlot, text } from "./layout.ts";
import { SAVE_STATE, pageHead } from "./ui.ts";
import { UPDATES_SCRIPT, updatesCard } from "./updates.ts";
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

function aiCard(config: UserConfig): string {
  const aiOk = aiConfigured(config);
  const aiLock = envLockOf(config, "ai");
  const highLock = envLockOf(config, "highModel");
  const lowLock = envLockOf(config, "lowModel");
  return `<div class="card" id="ai" data-async>
      ${skSlot()}
      <div class="hd"><h2>Models and API key</h2>
        <span class="st ${aiOk ? "ok" : "warn"}" style="margin-left:auto">${
          aiOk ? "Configured" : "Not set"
        }</span></div>
      <div class="bd">
        <div class="field"><label for="ai-provider">Provider</label>
          <select id="ai-provider"${lockAttr(aiLock)}>
            <option value="none"${
              !config.ai || config.ai === "none" ? " selected" : ""
            }>None</option>
            <option value="openrouter"${
              config.ai === "openrouter" ? " selected" : ""
            }>OpenRouter</option>
            <option value="openai"${
              config.ai === "openai" ? " selected" : ""
            }>OpenAI</option>
            <option value="anthropic"${
              config.ai === "anthropic" ? " selected" : ""
            }>Anthropic</option>
            <option value="opencode-zen"${
              config.ai === "opencode-zen" ? " selected" : ""
            }>OpenCode Zen</option>
            <option value="opencode-go"${
              config.ai === "opencode-go" ? " selected" : ""
            }>OpenCode Go</option>
            <option value="openai-compatible"${
              config.ai === "openai-compatible" ? " selected" : ""
            }>OpenAI-compatible server</option>
          </select>
        ${lockHint(aiLock)}
        <div class="cli"><code>--ai=${text(config.ai ?? "none")}</code></div></div>
        <div class="field"><label for="ai-base-url">Base URL</label>
          <input id="ai-base-url" type="url" value="${text(config.aiBaseUrl ?? "")}" placeholder="https://your-resource.openai.azure.com/openai/v1">
          <div class="hint">For an OpenAI-compatible server: Azure OpenAI, Amazon Bedrock, Gemini or a local server such as Ollama. A new address drops the saved key unless you enter one with it.</div>
          <div class="cli"><code>--ai-base-url=URL</code></div></div>
        <div class="field"><label for="token">API key</label>${
          config.token
            ? `<div class="actions-row"><span class="inp key-mask tnum">${text(
                maskKey(config.token),
              )}</span><button type="button" class="btn gh sm" id="replace-key">Replace</button>${clearButton("token", "Remove")}</div>`
            : ""
        }
          <input id="token" type="password" placeholder="${
            config.token ? "Paste the new key" : "Paste the API key"
          }"${config.token ? " hidden" : ""}>
          <div class="hint">${keyHint(config)}</div>
          <div class="cli"><code>--ai-key=…</code></div></div>
        <div class="two" style="max-width:none">
          <div class="field"><label for="high">Review model</label>
            <input id="high" value="${text(config.highModel ?? "")}"${lockAttr(highLock)}>
            ${lockHint(highLock)}
            <div class="hint">Writes reviews and synthesizes the guides. High model in the CLI.</div>
            <div class="cli"><code>--high-model=…</code></div></div>
          <div class="field"><label for="low">Extraction model</label>
            <input id="low" value="${text(config.lowModel ?? "")}"${lockAttr(lowLock)}>
            ${lockHint(lowLock)}
            <div class="hint">Extracts facts from history during init and sync. A cheap model is enough. Low model in the CLI.</div>
            <div class="cli"><code>--low-model=…</code></div></div>
        </div>
        <div class="field"><label for="ai-timeout">AI request timeout (minutes)</label>
          <input id="ai-timeout" value="${text(
            config.aiTimeoutMinutes ?? "",
          )}" placeholder="${DEFAULT_AI_TIMEOUT_MINUTES}">
          <div class="hint">How long one AI request may wait for the provider before it fails. Leave blank for ${DEFAULT_AI_TIMEOUT_MINUTES} minutes.</div></div>
        <div class="field"><label for="reasoning-effort">Reasoning effort</label>
          <select id="reasoning-effort">${GLOBAL_REASONING_EFFORTS.map(
            (level) =>
              `<option value="${level}"${
                level === globalReasoningEffort(config) ? " selected" : ""
              }>${level}</option>`,
          ).join("")}</select>
          <div class="hint">How much the model reasons in every AI job: reviews, replies, guides and fact extraction. Unset means ${DEFAULT_GLOBAL_REASONING_EFFORT}. "default" sends no reasoning field and leaves it to the provider, for a model that refuses the field. A provider that refuses a level gets one retry without it.</div>
          <div class="cli"><code>--global-reasoning-effort=…</code></div></div>
      </div>
      <div class="ft"><button class="primary" id="save-ai">Save</button></div>
    </div>`;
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
  return `<div class="card" id="github" data-async>
      ${skSlot()}
      <div class="hd"><h2>GitHub</h2>
        <span class="st ${ghOk ? "ok" : "warn"}" style="margin-left:auto">${
          ghOk ? "Configured" : "Not set"
        }</span></div>
      <div class="bd">
        <div class="field"><label>Access</label>
          <select id="auth">
            <option value="gh"${config.auth !== "pat" ? " selected" : ""}>gh CLI</option>
            <option value="pat"${
              config.auth === "pat" ? " selected" : ""
            }>Personal access token</option>
          </select></div>
        <div class="field"><label>Personal access token</label>
          <input id="pat" type="password" placeholder="Leave blank to keep the current token">
          ${config.githubPat ? clearButton("githubPat", "Remove the saved token") : ""}
          <div class="hint">Read-only is enough. <a href="https://co-maintainer.com/docs/authentication.html" target="_blank" rel="noopener">Which permissions to grant</a></div></div>
      </div>
      <div class="ft"><button class="primary" id="save-gh">Save</button></div>
    </div>
    <div class="card" data-async>
      ${skSlot()}
      <div class="hd"><h2>GitHub App</h2>
        <span class="st ${appOk ? "ok" : "warn"}" style="margin-left:auto">${
          appOk ? "Configured" : "Not set"
        }</span></div>
      <div class="bd">
        <p class="muted" style="margin:0 0 16px">Needed to post reviews on pull requests. <a href="https://co-maintainer.com/docs/github-app.html#permissions" target="_blank" rel="noopener">Permissions it needs</a></p>
        <div style="margin:0 0 16px">
          <div class="two" style="max-width:none;margin:0 0 12px">
            <div class="field"><label>App name</label>
              <input id="app-name" value="${text(defaultAppName(host))}">
              <div class="hint">Must be unique on GitHub. Editable.</div></div>
          </div>
          <button class="btn" id="create-app">Create GitHub App</button>
          <div class="hint" style="margin:6px 0 0">${
            manifestBlock
              ? `${text(manifestBlock)}`
              : "Opens GitHub, then fills App ID, private key, webhook secret, and OAuth below for you."
          }</div>
        </div>
        <div class="two" style="max-width:none">
          <div class="field"><label>App ID</label>
            <input id="app-id" value="${text(config.githubAppId ?? "")}"></div>
          <div class="field"><label>Webhook address</label>
            <input id="webhook-url" value="${text(webhookUrl)}"${lockAttr(webhookLockedBy)}>
            ${lockHint(webhookLockedBy)}
            <div class="hint">Public URL GitHub uses to send webhook events</div></div>
        </div>
        <div class="field wide"><label>Private key</label>
          <textarea id="app-key" class="mono pem" rows="8" spellcheck="false"
            autocomplete="off" autocapitalize="off"
            placeholder="-----BEGIN RSA PRIVATE KEY-----
...
-----END RSA PRIVATE KEY-----
Leave blank to keep the current key"></textarea>
          ${config.githubAppPrivateKey ? clearButton("githubAppPrivateKey", "Remove the saved key") : ""}</div>
        <div class="field"><label>Webhook secret</label>
          <input id="hook-secret" type="password" placeholder="Leave blank to keep the current secret">
          ${config.githubWebhookSecret ? clearButton("githubWebhookSecret", "Remove the saved secret") : ""}</div>
      </div>
      <div class="ft"><button class="primary" id="save-app">Save</button></div>
    </div>`;
}

function extensionsCard(config: UserConfig): string {
  if (extensionsDisabled()) {
    return `<div class="card" id="extensions">
      <div class="hd"><h2>Extensions</h2></div>
      <div class="bd"><p class="muted">${text(DISABLED_MESSAGE)}</p></div>
    </div>`;
  }
  const rows = readRegistrations(config, () => {});
  const list =
    rows.length === 0
      ? `<p class="muted">No extension is registered.</p>`
      : `<table class="tbl"><thead><tr><th>Name</th><th>Command</th><th>Repositories</th><th>Runs</th><th></th></tr></thead><tbody>${rows
          .map(
            (row) => `<tr data-ext="${text(row.name)}">
              <td><b>${text(row.name)}</b>${row.disabled ? ' <span class="st warn">Disabled</span>' : ""}</td>
              <td class="mono" style="word-break:break-all">${text(row.command)}</td>
              <td>${text(row.repos)}</td>
              <td>${text((row.reviewTypes ?? ["all"]).join(", "))}${row.runAfter ? ` · after ${text(row.runAfter)}` : ""} · ${text(formatTimeout(row.timeoutSeconds))}</td>
              <td style="white-space:nowrap"><button type="button" class="btn sm" data-ext-toggle="${row.disabled ? "enable" : "disable"}">${row.disabled ? "Enable" : "Disable"}</button>
                <button type="button" class="btn gh sm" data-ext-remove>Remove</button></td>
            </tr>`,
          )
          .join("")}</tbody></table>`;
  return `<div class="card" id="extensions" data-async>
      ${skSlot()}
      <div class="hd"><h2>Extensions</h2></div>
      <div class="bd">
        <p class="muted" style="margin:0 0 14px">Commands that run around every review and add their findings to it. See <a href="https://co-maintainer.com/docs/extensions.html" target="_blank" rel="noopener">Extensions</a>.</p>
        ${list}
        <h3 style="margin-top:22px">Register an extension</h3>
        <div class="two" style="max-width:none">
          <div class="field"><label for="ext-name">Name</label><input id="ext-name" placeholder="qa-vision">
            <div class="cli"><code>--name=…</code></div></div>
          <div class="field"><label for="ext-repos">Repositories</label><input id="ext-repos" placeholder="*">
            <div class="cli"><code>--repos=…</code></div></div>
          <div class="field"><label for="ext-types">Review types</label><input id="ext-types" placeholder="all, or local,pr,remote">
            <div class="cli"><code>--review-types=…</code></div></div>
          <div class="field"><label for="ext-run-after">Run after</label><input id="ext-run-after" placeholder="an extension name, or review">
            <div class="cli"><code>--run-after=…</code></div></div>
          <div class="field"><label for="ext-timeout">Timeout</label><input id="ext-timeout" placeholder="10m">
            <div class="cli"><code>--timeout=…</code></div></div>
        </div>
        <div class="field wide"><label for="ext-command">Command</label>
          <input id="ext-command" class="mono" placeholder="/usr/bin/node /opt/check.mjs {{details_path}}">
          <div class="hint warn">The command runs on this server as the user that runs serve, and can read every file that user can, config.json included.</div>
          <div class="cli"><code>--command=…</code></div></div>
      </div>
      <div class="ft"><button class="primary" id="ext-register">Register</button></div>
    </div>`;
}

function defaultsCard(config: UserConfig): string {
  return `<div class="card" id="defaults" data-async>
      ${skSlot()}
      <div class="hd"><h2>Defaults for new repositories</h2></div>
      <div class="bd">
        <div class="two" style="max-width:none">
          <div class="field"><label>Months of pull requests</label>
            <input id="def-months" value="${text(config.defaults?.maxPrMonths ?? "")}">
            <div class="cli"><code>--max-pr-months=…</code></div></div>
          <div class="field"><label>Commits</label>
            <input id="def-commits" value="${text(config.defaults?.maxCommits ?? "")}">
            <div class="cli"><code>--max-commits=…</code></div></div>
          <div class="field"><label>Max lines per pull request</label>
            <input id="def-lines" value="${text(
              config.defaults?.maxPullRequestChangeLines ?? "",
            )}">
            <div class="cli"><code>--max-pull-request-change-lines=…</code></div></div>
        </div>
        <div class="field wide" style="margin-top:18px">
          <label for="def-policy">Who gets a review</label>
          <select id="def-policy">
            <option value=""${config.reviewPolicy === undefined ? " selected" : ""}>Everyone except drafts and bots (the simple switches)</option>
            ${TEMPLATE_INFO.map(
              (item) =>
                `<option value="${text(item.name)}"${config.reviewPolicy === item.name ? " selected" : ""}>${text(item.label)}</option>`,
            ).join("")}
            ${
              typeof config.reviewPolicy === "object"
                ? `<option value="__custom" selected>Custom rules from a file</option>`
                : ""
            }
          </select>
          <div class="hint" id="def-policy-desc">${text(
            typeof config.reviewPolicy === "string"
              ? (TEMPLATE_INFO.find((item) => item.name === config.reviewPolicy)
                  ?.description ?? "")
              : "",
          )}</div>
          <div class="hint">New repositories start with this. Each repository can change it in its own settings. Custom rules are set with <span class="mono">co-maintainer set --review-policy-file=policy.json</span>.</div>
        </div>
        <div class="field wide" style="margin-top:18px">
          <label for="def-blocking">A finding blocks the pull request when</label>
          <select id="def-blocking"${lockAttr(envLockOf(config, "reviewBlocking"))}>
            <option value="model"${(config.reviewBlocking ?? "model") === "model" ? " selected" : ""}>The model says so</option>
            <option value="severity"${config.reviewBlocking === "severity" ? " selected" : ""}>Severity is Critical or High</option>
          </select>
          ${lockHint(envLockOf(config, "reviewBlocking"))}
          <div class="hint">Every repository uses this unless its own settings choose another rule.</div>
          <div class="cli"><code>--review-blocking=${text(config.reviewBlocking ?? "model")}</code></div>
        </div>
        <div class="field wide" style="margin-top:18px">
          <label for="def-review-event">How the review is posted</label>
          <select id="def-review-event">
            <option value="auto"${config.reviewEvent === "comment" || config.reviewEvent === "auto-forks" ? "" : " selected"}>Approve, or request changes when a finding blocks (comment only on pull requests from forks)</option>
            <option value="auto-forks"${config.reviewEvent === "auto-forks" ? " selected" : ""}>Approve, or request changes when a finding blocks, forks included</option>
            <option value="comment"${config.reviewEvent === "comment" ? " selected" : ""}>Comment only, people decide the merge</option>
          </select>
          <div class="hint">Every repository uses this unless its own settings choose another.</div>
          <div class="cli"><code>--review-event=${text(config.reviewEvent ?? "auto")}</code></div>
        </div>
      </div>
      <div class="ft"><button class="primary" id="save-def">Save</button></div>
    </div>`;
}

export type RuntimeInfo = {
  port?: number;
  trustProxy?: boolean;
  /** `--webhook-url` or `CM_WEBHOOK_URL` when one of them wins over the
   * saved address. */
  webhookLockedBy?: string;
};

/** A field the server's environment (or a startup flag) sets is shown locked,
 * with the name that sets it. Saving it here would change nothing until that
 * name is removed, and a field that looks editable but does nothing is worse
 * than one that says why. */
function envLockOf(config: UserConfig, field: string): string | undefined {
  const effective = effectiveField(config, field);
  return effective.source === "env" ? effective.envName : undefined;
}

/** A button that clears one saved value. The value is kept out of sight,
 * not destroyed, see `clearedSettings`. */
function clearButton(field: string, label: string): string {
  return `<button type="button" class="btn gh sm" data-clear="${text(field)}">${text(label)}</button>`;
}

function lockAttr(name: string | undefined): string {
  return name ? " disabled" : "";
}

function lockHint(name: string | undefined): string {
  return name
    ? `<div class="hint warn">Set by <code>${text(name)}</code> on the server, which wins over this field. Remove it there to edit here.</div>`
    : "";
}

function runtimeCard(runtime: RuntimeInfo): string {
  const port = runtime.port === undefined ? "unknown" : String(runtime.port);
  return `<div class="card" id="runtime">
      <div class="hd"><h2>This server</h2></div>
      <div class="bd">
        <dl class="dl">
          <div><dt>Version</dt><dd>${text(VERSION)}</dd></div>
          <div><dt>Port</dt><dd>${text(port)}</dd></div>
          <div><dt>Behind a proxy</dt><dd>${runtime.trustProxy ? "Yes" : "No"}</dd></div>
          <div><dt>Data</dt><dd class="mono">${text(appDbDir())}</dd></div>
        </dl>
      </div>
    </div>`;
}

function serverCard(config: UserConfig, runtime: RuntimeInfo): string {
  return `${runtimeCard(runtime)}${updatesCard(updateNotice())}<div class="card" id="server" data-async>
      ${skSlot()}
      <div class="hd"><h2>Job queue</h2></div>
      <div class="bd">
        <div class="field"><label>Max concurrent jobs</label>
          <input id="max-jobs" value="${text(
            config.maxConcurrentJobs ?? "",
          )}" placeholder="No limit">
          <div class="hint">Cap how many background jobs run at once across init, sync, and review. Leave blank for no limit.</div></div>
        <div class="field" style="margin-top:16px"><label>Queue age limit (minutes)</label>
          <input id="queue-age" value="${text(
            config.queueMaxAgeMinutes ?? "",
          )}" placeholder="1440">
          <div class="hint">A review that waited in the queue longer than this is skipped, and the pull request gets a note saying so. Leave blank for 1440 (24 hours). Values under 60 count as 60.</div></div>
        <div class="field" style="margin-top:16px"><label>Content writes per hour</label>
          <input id="content-writes" value="${text(
            config.contentWritesPerHour ?? "",
          )}" placeholder="450">
          <div class="hint">How many reviews and comments one GitHub installation may post in an hour. GitHub allows 500, so more than 500 counts as 500. Leave blank for 450.</div></div>
        <div class="two" style="max-width:none;margin-top:16px">
          <div class="field"><label>Remote sync timeout (seconds)</label>
            <input id="remote-timeout" value="${text(
              config.remoteSyncTimeoutSeconds ?? "",
            )}" placeholder="10"></div>
          <div class="field"><label>Max remote reviews per token</label>
            <input id="remote-per-token" value="${text(
              config.maxConcurrentRemoteReviewsPerToken ?? "",
            )}" placeholder="No limit"></div>
          <div class="field"><label>Max tool output chars</label>
            <input id="remote-tool-chars" value="${text(
              config.remoteToolOutputMaxChars ?? "",
            )}" placeholder="500000"></div>
        </div>
      </div>
      <div class="ft"><button class="primary" id="save-server">Save</button></div>
    </div>`;
}

function remoteCard(config: UserConfig): string {
  return `<div class="card" id="remote" data-async>
      ${skSlot()}
      <div class="hd"><h2>Remote review tokens</h2></div>
      <div class="bd">
        <p class="muted" style="margin:0 0 16px">Bearer tokens for <code>co-maintainer review --remote</code>. The secret is shown once when created. Each token can review and read the guides of <strong>every active repository</strong> on this server, so treat a token as server-wide and revoke a leaked one.</p>
        <div id="remote-token-secret" class="secret" hidden></div>
        <div id="remote-token-list" class="muted">Loading…</div>
        <div class="two" style="max-width:none;margin-top:16px">
          <div class="field"><label>New token name</label>
            <input id="remote-token-name" placeholder="e.g. laptop" data-no-dirty></div>
        </div>
        <div class="field wide" style="margin-top:16px"><label>Client key policy (BYOK)</label>
          <select id="remote-byok-policy"${lockAttr(envLockOf(config, "remoteByokPolicy"))}>
            <option value="off"${
              (config.remoteByokPolicy ?? "off") === "off" ? " selected" : ""
            }>off: reject a client key</option>
            <option value="allow"${
              config.remoteByokPolicy === "allow" ? " selected" : ""
            }>allow: accept a client key, fall back to the server key</option>
            <option value="require"${
              config.remoteByokPolicy === "require" ? " selected" : ""
            }>require: a client key is mandatory</option>
          </select>
          ${lockHint(envLockOf(config, "remoteByokPolicy"))}
          <div class="hint">Whether <code>review --remote</code> clients may send their own AI key. The <code>CM_REMOTE_BYOK_POLICY</code> env var overrides this.</div></div>
      </div>
      <div class="ft">
        <button class="primary" id="create-remote-token">Create token</button>
        <button class="btn" id="save-remote-byok">Save policy</button>
      </div>
    </div>`;
}

function signInCards(config: UserConfig): string {
  const secretHint = config.githubOAuthClientSecret
    ? "Leave blank to keep the saved secret."
    : "From the GitHub App.";
  return `<div class="ds"><div class="cards">
    <section class="card" id="access" data-async>
      ${skSlot()}
      <div class="card-head"><div><h2>Sign-in methods</h2><p>Turn on one or both. The <code>--disable-auth</code> and <code>--enable-auth</code> flags of <code>co-maintainer serve</code> win for that run.</p></div></div>
      <div class="card-body"><div class="fields">
        <div class="toggle-row wide"><input type="checkbox" role="switch" class="switch" id="password-auth"${
          config.passwordAuthDisabled ? "" : " checked"
        }><div class="txt"><label for="password-auth">Password sign-in</label><span>The first start printed a generated password to the server console. Change it in the Password card below.</span></div></div>
        <div class="toggle-row wide"><input type="checkbox" role="switch" class="switch" id="github-auth"${
          config.githubAuthEnabled ? " checked" : ""
        }><div class="txt"><label for="github-auth">GitHub sign-in</label><span>One GitHub account signs in through OAuth, without the password.</span></div></div>
        <div class="field"><label for="oauth-client-id">OAuth client ID</label>
          <input class="inp mono" id="oauth-client-id" value="${text(config.githubOAuthClientId ?? "")}" autocomplete="off" spellcheck="false"></div>
        <div class="field"><label for="oauth-client-secret">OAuth client secret</label>
          <input class="inp" id="oauth-client-secret" type="password" autocomplete="off" aria-describedby="oauth-client-secret-h" placeholder="${
            config.githubOAuthClientSecret
              ? "Leave blank to keep the saved secret"
              : ""
          }"><p class="hint" id="oauth-client-secret-h">${secretHint}</p></div>
        <div class="field"><label for="oauth-allowed-user">Allowed GitHub username</label>
          <input class="inp" id="oauth-allowed-user" value="${text(config.githubOAuthAllowedUser ?? "")}" autocomplete="off" spellcheck="false" aria-describedby="oauth-allowed-user-h"><p class="hint" id="oauth-allowed-user-h">Only this account can sign in through GitHub.</p></div>
        <p class="hint body wide">Locked out? Run <code>co-maintainer login-link</code> on the server. It prints a link that signs in once, within 5 minutes.</p>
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
  </div></div>`;
}

function dangerCard(): string {
  return `<div class="card" id="danger" data-async>
      ${skSlot()}
      <div class="hd"><h2>Clear all knowledge</h2></div>
      <div class="bd">
        <p class="muted" style="margin:0 0 16px">Delete every repository's guides and saved settings on this server. Repository records, reviews and tokens stay, so this is not an uninstall.</p>
        <div class="field wide"><label><input type="checkbox" id="clear-all-cache" data-no-dirty> Also delete the cached evidence: pull request listings, costs, clones and worktrees</label></div>
      </div>
      <div class="ft"><button id="clear-all" style="color:var(--red)">Clear all knowledge</button></div>
    </div>`;
}

function aboutCard(): string {
  return `<div class="card" id="about">
      <div class="hd"><h2>About</h2></div>
      <div class="bd">
        <table style="margin:-18px -18px 0;width:calc(100% + 36px)">
          <tbody>
            <tr><td style="width:200px" class="muted">Version</td>
              <td>${text(VERSION)}</td></tr>
            <tr><td class="muted">Repository</td>
              <td><a href="${SOURCE_URL}">${text(SOURCE_URL.replace("https://", ""))}</a></td></tr>
            <tr><td class="muted">Developed by</td>
              <td>Murat Kirazkaya</td></tr>
          </tbody>
        </table>
      </div>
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
      return aiCard(config);
    case "github":
      return githubCards(config, webhookUrl, host, runtime.webhookLockedBy);
    case "defaults":
      return defaultsCard(config);
    case "remote":
      return remoteCard(config);
    case "server":
      return serverCard(config, runtime);
    case "sign-in":
      return signInCards(config);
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
  var title = document.createElement("b");
  title.textContent = "Copy this token now. It is not shown again.";
  var row = document.createElement("div");
  row.className = "secret-row";
  var code = document.createElement("code");
  code.textContent = token;
  var copy = document.createElement("button");
  copy.type = "button";
  copy.className = "btn sm";
  copy.textContent = "Copy";
  copy.addEventListener("click", async function() {
    try {
      await navigator.clipboard.writeText(token);
      copy.textContent = "Copied";
    } catch (err) {
      toast("Copy failed. Select the token and copy it by hand.");
    }
  });
  var dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.className = "btn sm";
  dismiss.textContent = "I have saved it";
  dismiss.addEventListener("click", function() {
    box.hidden = true;
    box.replaceChildren();
  });
  row.appendChild(code);
  row.appendChild(copy);
  row.appendChild(dismiss);
  box.appendChild(title);
  box.appendChild(row);
}
async function loadRemoteTokens() {
  var el = document.getElementById("remote-token-list");
  if (!el) return;
  try {
    var rows = await api("GET", "/api/remote-tokens");
    if (!rows.length) {
      el.innerHTML = "<p>No tokens yet.</p>";
      return;
    }
    el.innerHTML = "<table><thead><tr><th>Name</th><th>Status</th><th class=\\"num\\">Reviews (30d)</th><th class=\\"num\\">Cost (30d)</th><th></th></tr></thead><tbody>" +
      rows.map(function(r) {
        return "<tr><td>" + escHtml(r.name) + "</td><td>" + (r.active ? "Active" : "Inactive") + "</td>" +
          "<td class=\\"num\\">" + r.reviews30d + "</td><td class=\\"num\\">" + escHtml(r.cost30dLabel) + "</td>" +
          "<td><button type=\\"button\\" class=\\"btn sm\\" data-token-id=\\"" + escHtml(r.id) + "\\" data-active=\\"" + r.active + "\\">" +
          (r.active ? "Deactivate" : "Activate") + "</button> " +
          "<button type=\\"button\\" class=\\"btn sm\\" data-delete-token=\\"" + escHtml(r.id) + "\\">Delete</button></td></tr>";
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
  replaceKey.closest(".actions-row").hidden = true;
});
document.getElementById("save-ai").addEventListener("click", function() {
  var timeout = positiveOrNull(document.getElementById("ai-timeout").value.trim(), "AI request timeout");
  if (!timeout.ok) { fail(this.closest("[data-async]"), timeout.message, function () {}); return; }
  save(this, {
    ai: document.getElementById("ai-provider").value,
    aiBaseUrl: document.getElementById("ai-base-url").value.trim(),
    token: document.getElementById("token").value,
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
var POLICY_INFO = ${JSON.stringify(TEMPLATE_INFO)};
document.getElementById("def-policy").addEventListener("change", function() {
  var value = this.value;
  var text = "";
  POLICY_INFO.forEach(function(item) { if (item.name === value) text = item.description; });
  document.getElementById("def-policy-desc").textContent = text;
});
document.getElementById("save-def").addEventListener("click", function() {
  var card = this.closest("[data-async]");
  var positiveInt = function(id, label) {
    var v = document.getElementById(id).value.trim();
    if (v === "") return { ok: true, value: null };
    var n = Number(v);
    if (!Number.isInteger(n) || n <= 0) {
      return { ok: false, message: label + " must be a positive whole number, or blank." };
    }
    return { ok: true, value: n };
  };
  var months = positiveInt("def-months", "Max PR age (months)");
  if (!months.ok) {
    fail(card, months.message, function () {});
    return;
  }
  var commits = positiveInt("def-commits", "Max commits");
  if (!commits.ok) {
    fail(card, commits.message, function () {});
    return;
  }
  var lines = positiveInt("def-lines", "Max changed lines");
  if (!lines.ok) {
    fail(card, lines.message, function () {});
    return;
  }
  var body = {
    defaults: {
      maxPrMonths: months.value,
      maxCommits: commits.value,
      maxPullRequestChangeLines: lines.value
    }
  };
  var policy = document.getElementById("def-policy").value;
  if (policy !== "__custom") body.reviewPolicy = policy === "" ? null : policy;
  var blocking = document.getElementById("def-blocking");
  if (!blocking.disabled) body.reviewBlocking = blocking.value;
  body.reviewEvent = document.getElementById("def-review-event").value;
  save(this, body);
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
  var timeout = positiveOrNull(document.getElementById("remote-timeout").value.trim(), "Remote sync timeout");
  if (!timeout.ok) { fail(card, timeout.message, function () {}); return; }
  var perToken = positiveOrNull(document.getElementById("remote-per-token").value.trim(), "Max remote reviews per token");
  if (!perToken.ok) { fail(card, perToken.message, function () {}); return; }
  var toolChars = positiveOrNull(document.getElementById("remote-tool-chars").value.trim(), "Max tool output chars");
  if (!toolChars.ok) { fail(card, toolChars.message, function () {}); return; }
  save(this, {
    maxConcurrentJobs: jobs.value,
    queueMaxAgeMinutes: queueAge.value,
    contentWritesPerHour: contentWrites.value,
    remoteSyncTimeoutSeconds: timeout.value,
    maxConcurrentRemoteReviewsPerToken: perToken.value,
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
    var created = await api("POST", "/api/remote-tokens", { name: name });
    showSecret(created.token);
    document.getElementById("remote-token-name").value = "";
    await loadRemoteTokens();
  });
});
document.getElementById("save-remote-byok").addEventListener("click", function() {
  save(this, {
    remoteByokPolicy: document.getElementById("remote-byok-policy").value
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
document.getElementById("clear-all").addEventListener("click", function() {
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
    saveStarted(card);
    run(btn, card, async function() {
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
  server: SCRIPT_SERVER + UPDATES_SCRIPT,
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
  const about = sections.includes("server") || combined ? aboutCard() : "";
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
      body: `<div class="wrap">
  ${pageHead({
    title: heading,
    lead: combined
      ? DEFAULT_LEAD
      : (SECTION_LEAD[sections[0]!] ?? DEFAULT_LEAD),
    crumbs: ["Settings", heading],
    actions: SAVE_STATE,
  })}
  ${cards}
  ${about}
</div>
<script>${script}</script>`,
    }),
  );
}
