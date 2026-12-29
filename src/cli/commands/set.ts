import { withoutValue } from "../../errors.ts";
import { parseAiBaseUrl, presetBaseUrl } from "../../ai/openai_compatible.ts";
import { reviewMetadataProblem } from "../../review/metadata.ts";
import {
  readConfig,
  type UserConfig,
  resolveAppPrivateKey,
  configPath,
  savedKeyProvider,
  writeRepoConfig,
  writeUserConfig,
} from "../../config.ts";
import {
  checkReviewSystemPrompt,
  reviewSystemPromptLimit,
} from "../../review/system_prompt.ts";
import type { RepoConfig } from "../../config.ts";
import { canonicalRepoName } from "../../util/repo_name.ts";
import { parseCompanionsSetting } from "../../pr/companion_prs.ts";
import {
  DiagramSettingError,
  diagramOptionsFrom,
} from "../../review/diagram.ts";
import { hashPassword, passwordProblem } from "../../util/password.ts";
import { nowIso } from "../../util/time.ts";
import {
  isNotFound,
  readTextFile,
  readTextFileCapped,
  statSync,
} from "../../util/runtime.ts";

/** Largest license file `set --license` reads. */
const LICENSE_FILE_MAX_BYTES = 64 * 1024;

/** Largest MCP config file `set --mcp-config` reads. */
const MCP_CONFIG_MAX_BYTES = 1024 * 1024;
import { verifyAiKey } from "../../ai/verify.ts";
import { testAppAccess, testGithubAccess } from "../../services/credentials.ts";
import { die } from "../error.ts";
import { appDbPath, getAppDb, withAppDb } from "../../store/app_db.ts";
import { bindLicense, peekLicenseState } from "../../../ee/license/bind.ts";
import {
  admitAllowedLogin,
  allowedAdmin,
  type AllowedAdmin,
} from "../../../ee/rbac/users.ts";
import { describeReduction } from "../../../ee/license/reduction.ts";
import { audit } from "../../services/audit.ts";
import { getRepo, updateRepoSettings } from "../../store/repos.ts";
import { parseRemakeCron } from "../../services/remake_cron.ts";
import { webhookUrlProblem } from "../../server/webhook_url.ts";
import { excludePatternError } from "../../pr/exclude.ts";
import { globError, splitGlobs } from "../../pr/glob.ts";
import { parsePolicy } from "../../services/review_policy.ts";
import { isCodegraphVersion } from "../../tools/codegraph.ts";
import {
  MCP_DISABLED_MESSAGE,
  McpConfigError,
  mcpDisabled,
  mcpServersSummary,
  parseMcpConfig,
} from "../../tools/mcp_config.ts";
import { AI_PROVIDERS, rejectRetiredProvider } from "../../ai/provider.ts";
import {
  GLOBAL_REASONING_EFFORTS,
  isGlobalReasoningEffort,
} from "../../ai/reasoning.ts";
import {
  MAX_CONCURRENCY,
  MIN_CONCURRENCY,
} from "../../services/concurrency.ts";
import { renderCommandHelp, renderGlobalHelp } from "./registry.ts";

/** `set --license=FILE`: the file becomes this installation's one active
 * license. A file that does not verify is refused and the one in use stays. */
async function runSetLicense(path: string, confirm: boolean): Promise<void> {
  let read: { text: string; cut: boolean };
  try {
    read = await readTextFileCapped(path, LICENSE_FILE_MAX_BYTES);
  } catch (error) {
    die(`Could not read ${path}: ${String(error)}`);
  }
  if (read.cut) die(`${path} is too large to be a license file`);
  const fileText = read.text;
  const done = await withAppDb(() =>
    bindLicense(getAppDb(), fileText, Date.now(), undefined, {
      confirmReduction: confirm,
    }),
  );
  if (!done.ok) die(done.reason);
  const result = done.value;
  if (!result.ok && result.reason === "needs_confirmation") {
    console.log("This file gives less than the license in use:");
    for (const item of result.reductions) {
      console.log(`- ${describeReduction(item)}`);
    }
    die(
      "Nothing was changed. To load it anyway, add --confirm-license-change.",
    );
  }
  if (!result.ok) die(`license refused: ${result.reason}`);
  audit(
    "license",
    result.replaced ? "Replaced the license" : "Loaded a license",
    {
      actor: "cli",
      changes: result.reductions.map((item) => ({
        setting: "license",
        from: "in use",
        to: describeReduction(item),
      })),
    },
  );
  const { state } = result;
  console.log(
    `License ${result.replaced ? "replaced" : "loaded"}: ${state.status}` +
      (state.modules.length ? ` (${state.modules.join(", ")})` : ""),
  );
  if (state.notes.includes("install_mismatch")) {
    console.log(
      `Note: this license is for another installation. This one is ${result.installId}`,
    );
  }
}

function text(args: string[], name: string): string | undefined {
  return args
    .find((arg) => arg.startsWith(`--${name}=`))
    ?.slice(name.length + 3);
}

function concurrencyValue(raw: string, flag: string): number {
  const number = Number(raw);
  if (
    raw.trim() === "" ||
    !Number.isInteger(number) ||
    number < MIN_CONCURRENCY ||
    number > MAX_CONCURRENCY
  ) {
    die(
      `${flag} must be an integer between ${MIN_CONCURRENCY} and ${MAX_CONCURRENCY}`,
    );
  }
  return number;
}

const secretFields = new Set([
  "token",
  "githubPat",
  "githubAppPrivateKey",
  "githubWebhookSecret",
  "githubOAuthClientSecret",
  "remoteToken",
  "dashboardPasswordHash",
  "remoteByok",
]);

/** The part of the config that one group of `set` flags writes. */
type Patch = Record<string, unknown>;

/** Refuses any argument that is not a flag `set` knows. */
function refuseUnknownFlags(args: string[]): void {
  const known = [
    "token",
    "ai-key",
    "ai-base-url",
    "ai-preset",
    "ai-resource",
    "ai-region",
    "ai-allow-http",
    "ai",
    "low-model",
    "high-model",
    "auth",
    "github-pat",
    "github-app-id",
    "github-app-private-key",
    "github-app-private-key-file",
    "github-app-private-key-path",
    "github-webhook-secret",
    "github-oauth-client-id",
    "github-oauth-client-secret",
    "github-oauth-allowed-user",
    "disable-auth",
    "enable-auth",
    "remote-host",
    "remote-token",
    "remote-byok-policy",
    "remote-client-tools-policy",
    "remote-byok",
    "remote-byok-default",
    "review-policy",
    "review-policy-file",
    "review-blocking",
    "review-metadata",
    "review-event",
    "review-references",
    "ai-timeout-minutes",
    "mask-secrets",
    "global-reasoning-effort",
    "codegraph-version",
    "gh-concurrent",
    "ai-concurrent",
    "repo",
    "review-system-prompt",
    "review-system-prompt-max-chars",
    ...DIAGRAM_FLAGS,
    "review-read-diff-max-chars",
    ...TOOL_LIMIT_FLAGS.map(([flag]) => flag),
    "mcp-config",
    "mcp-allow-forks",
    "guide-full-every",
    "companions",
    "review-exclude-glob",
    "password",
    "extension-rerun-on-restart",
    "webhook-url",
    ...SERVER_INT_FLAGS.map(([flag]) => flag),
    ...Object.keys(REPO_DB_FLAGS),
    "remake-cron",
    "license",
    "unset",
  ];
  for (const arg of args) {
    if (arg === "--no-verify" || arg === "--confirm-license-change") continue;
    if (
      !arg.startsWith("--") ||
      !known.some((name) => arg.startsWith(`--${name}=`))
    ) {
      die(`Unknown option: ${withoutValue(arg)}`);
    }
  }
}

/** Refuses the settings that only exist per repository. */
function refuseRepoOnlyFlags(args: string[]): void {
  for (const name of [
    ...DIAGRAM_FLAGS,
    "review-references",
    "mcp-config",
    "mcp-allow-forks",
    "companions",
    "review-exclude-glob",
  ]) {
    if (text(args, name) !== undefined) die(`--${name} needs --repo`);
  }
}

/** The provider, the sign-in to GitHub and the form of the App key, checked
 * before any other setting is read. */
function providerFlags(args: string[]): { ai?: string; auth?: string } {
  const ai = text(args, "ai");
  rejectRetiredProvider(ai);
  if (ai && !(AI_PROVIDERS as readonly string[]).includes(ai)) {
    die(`--ai must be one of: ${AI_PROVIDERS.join(", ")}`);
  }
  const auth = text(args, "auth");
  if (auth && !["gh", "pat"].includes(auth)) {
    die("--auth must be one of: gh, pat");
  }
  const providedKeySources = [
    text(args, "github-app-private-key"),
    text(args, "github-app-private-key-file"),
    text(args, "github-app-private-key-path"),
  ].filter((value) => value !== undefined);
  if (providedKeySources.length > 1) {
    die(
      "Pass only one of --github-app-private-key, --github-app-private-key-file, or --github-app-private-key-path",
    );
  }
  return { ai, auth };
}

/** Every setting named by `--unset=`, as a key set to `undefined`. */
function unsetPatch(unset: Set<string>): Patch {
  const fieldByFlag: Record<string, string> = {
    token: "token",
    "ai-key": "token",
    "ai-base-url": "aiBaseUrl",
    "ai-allow-http": "aiAllowHttp",
    ai: "ai",
    "low-model": "lowModel",
    "high-model": "highModel",
    auth: "auth",
    "github-pat": "githubPat",
    "github-app-id": "githubAppId",
    "github-app-private-key": "githubAppPrivateKey",
    "github-app-private-key-path": "githubAppPrivateKeyPath",
    "github-webhook-secret": "githubWebhookSecret",
    "github-oauth-client-id": "githubOAuthClientId",
    "github-oauth-client-secret": "githubOAuthClientSecret",
    "github-oauth-allowed-user": "githubOAuthAllowedUser",
    "disable-auth": "passwordAuthDisabled",
    "enable-auth": "githubAuthEnabled",
    "remote-host": "remoteHost",
    "remote-token": "remoteToken",
    "remote-byok-policy": "remoteByokPolicy",
    "remote-client-tools-policy": "remoteClientToolsPolicy",
    "remote-byok": "remoteByok",
    "remote-byok-default": "remoteByokDefault",
    "review-policy": "reviewPolicy",
    "review-blocking": "reviewBlocking",
    "review-metadata": "reviewMetadata",
    "review-event": "reviewEvent",
    "ai-timeout-minutes": "aiTimeoutMinutes",
    "mask-secrets": "maskSecrets",
    "global-reasoning-effort": "globalReasoningEffort",
    "codegraph-version": "codegraphVersion",
    password: "dashboardPasswordHash",
    "extension-rerun-on-restart": "extensionRerunOnRestart",
    "webhook-url": "webhookUrl",
    ...Object.fromEntries(SERVER_INT_FLAGS),
  };
  const patch: Patch = {};
  for (const [flag, field] of Object.entries(fieldByFlag)) {
    if (unset.has(field) || unset.has(flag)) patch[field] = undefined;
  }
  return patch;
}

/** The provider, GitHub auth method, models, key and base URL. */
function aiPatch(
  args: string[],
  { ai, auth }: { ai?: string; auth?: string },
): Patch {
  const patch: Patch = {};
  if (ai) patch.ai = ai;
  if (auth) patch.auth = auth;
  const lowModel = text(args, "low-model");
  if (lowModel) patch.lowModel = lowModel;
  const highModel = text(args, "high-model");
  if (highModel) patch.highModel = highModel;
  const token = text(args, "token") ?? text(args, "ai-key");
  if (token) patch.token = token;
  // openai-compatible: the address, from a preset or given whole.
  const allowHttp = text(args, "ai-allow-http");
  if (allowHttp !== undefined) {
    if (!["true", "false"].includes(allowHttp)) {
      die("--ai-allow-http must be true or false");
    }
    patch.aiAllowHttp = allowHttp === "true";
  }
  const preset = text(args, "ai-preset");
  let baseUrl = text(args, "ai-base-url");
  if (preset && baseUrl) die("Pass --ai-preset or --ai-base-url, not both.");
  if (preset) {
    const filled = presetBaseUrl(preset, {
      resource: text(args, "ai-resource"),
      region: text(args, "ai-region"),
    });
    if (!filled.ok) die(filled.problem);
    baseUrl = filled.url;
  }
  if (baseUrl !== undefined) {
    const parsed = parseAiBaseUrl(baseUrl, {
      allowHttp: Boolean(patch.aiAllowHttp ?? readConfig().aiAllowHttp),
    });
    if (!parsed.ok) die(parsed.problem);
    patch.aiBaseUrl = parsed.value.base;
    patch.ai ??= "openai-compatible";
  }
  return patch;
}

/** The settings `serve` runs on: its webhook address and its limits. */
function serverPatch(args: string[]): Patch {
  const patch: Patch = {};
  const webhookUrl = text(args, "webhook-url");
  if (webhookUrl) {
    const problem = webhookUrlProblem(webhookUrl);
    if (problem) die(problem.replace(/^webhook URL/, "--webhook-url"));
    patch.webhookUrl = webhookUrl.trim();
  }
  // Settings the dashboard already wrote, now writable from the CLI too.
  for (const [flag, field] of SERVER_INT_FLAGS) {
    const raw = text(args, flag);
    if (raw === undefined) continue;
    const value = Number(raw);
    if (!Number.isInteger(value) || value <= 0) {
      die(`--${flag} must be a positive whole number`);
    }
    patch[field] = value;
  }
  return patch;
}

/** The GitHub token, the App and the OAuth app. */
async function githubPatch(args: string[]): Promise<Patch> {
  const patch: Patch = {};
  const githubPat = text(args, "github-pat");
  if (githubPat) patch.githubPat = githubPat;
  const githubAppId = text(args, "github-app-id");
  if (githubAppId) patch.githubAppId = githubAppId;
  const githubWebhookSecret = text(args, "github-webhook-secret");
  if (githubWebhookSecret) patch.githubWebhookSecret = githubWebhookSecret;
  const githubAppPrivateKey = text(args, "github-app-private-key");
  if (githubAppPrivateKey) patch.githubAppPrivateKey = githubAppPrivateKey;
  const privateKeyFile = text(args, "github-app-private-key-file");
  if (privateKeyFile) {
    try {
      patch.githubAppPrivateKey = await readTextFile(privateKeyFile);
    } catch (error) {
      die(`Could not read ${privateKeyFile}: ${String(error)}`);
    }
  }
  // The path form keeps the key on disk: only the location is stored, and it
  // is read at startup. Passing one of the other two forms also clears a
  // previously saved path so the inline key or file wins unambiguously.
  const privateKeyPath = text(args, "github-app-private-key-path");
  if (privateKeyPath) {
    patch.githubAppPrivateKeyPath = privateKeyPath;
    patch.githubAppPrivateKey = undefined;
  } else if (githubAppPrivateKey || privateKeyFile) {
    patch.githubAppPrivateKeyPath = undefined;
  }
  const oauthClientId = text(args, "github-oauth-client-id");
  if (oauthClientId) patch.githubOAuthClientId = oauthClientId;
  const oauthClientSecret = text(args, "github-oauth-client-secret");
  if (oauthClientSecret) patch.githubOAuthClientSecret = oauthClientSecret;
  const oauthAllowedUser = text(args, "github-oauth-allowed-user");
  if (oauthAllowedUser) patch.githubOAuthAllowedUser = oauthAllowedUser;
  return patch;
}

/** Which sign-in methods the dashboard offers. `soFar` is the patch before
 * this group, which may hold the OAuth app. */
function signInPatch(args: string[], soFar: Patch): Patch {
  const patch: Patch = {};
  // Both flags take either method, so password sign-in can be turned back on
  // and GitHub sign-in off from the CLI too.
  for (const [flag, on] of [
    ["disable-auth", false],
    ["enable-auth", true],
  ] as const) {
    const method = text(args, flag);
    if (!method) continue;
    if (method === "password") patch.passwordAuthDisabled = !on;
    else if (method === "github") patch.githubAuthEnabled = on;
    else die(`--${flag} must be password or github`);
  }
  // The same check the dashboard runs before it saves, so a saved state can
  // never stop the next `serve`.
  if (
    patch.passwordAuthDisabled !== undefined ||
    patch.githubAuthEnabled !== undefined
  ) {
    const merged = { ...readConfig(), ...soFar, ...patch };
    if (merged.passwordAuthDisabled && !merged.githubAuthEnabled) {
      die(
        "at least one sign-in method is required. Enable GitHub sign-in first with --enable-auth=github",
      );
    }
    if (
      merged.githubAuthEnabled &&
      (!merged.githubOAuthClientId ||
        !merged.githubOAuthClientSecret ||
        !merged.githubOAuthAllowedUser)
    ) {
      die(
        "GitHub sign-in needs --github-oauth-client-id, --github-oauth-client-secret and --github-oauth-allowed-user",
      );
    }
  }
  return patch;
}

/** The remote review settings, of the server and of its client. */
function remotePatch(args: string[]): Patch {
  const patch: Patch = {};
  const remoteHost = text(args, "remote-host");
  if (remoteHost) patch.remoteHost = remoteHost;
  const remoteToken = text(args, "remote-token");
  if (remoteToken) patch.remoteToken = remoteToken;
  const remoteByokPolicy = text(args, "remote-byok-policy");
  if (remoteByokPolicy) {
    if (!["off", "allow", "require"].includes(remoteByokPolicy)) {
      die("--remote-byok-policy must be one of: off, allow, require");
    }
    patch.remoteByokPolicy = remoteByokPolicy;
  }
  const remoteClientToolsPolicy = text(args, "remote-client-tools-policy");
  if (remoteClientToolsPolicy) {
    if (!["off", "on"].includes(remoteClientToolsPolicy)) {
      die("--remote-client-tools-policy must be one of: off, on");
    }
    patch.remoteClientToolsPolicy = remoteClientToolsPolicy;
  }
  const remoteByok = text(args, "remote-byok");
  if (remoteByok) patch.remoteByok = remoteByok;
  const remoteByokDefault = text(args, "remote-byok-default");
  if (remoteByokDefault) {
    if (!["on", "off"].includes(remoteByokDefault)) {
      die("--remote-byok-default must be one of: on, off");
    }
    patch.remoteByokDefault = remoteByokDefault === "on";
  }
  return patch;
}

/** How reviews are judged and posted. */
async function reviewPatch(args: string[]): Promise<Patch> {
  const patch: Patch = {};
  const reviewPolicy = text(args, "review-policy");
  const reviewPolicyFile = text(args, "review-policy-file");
  if (reviewPolicy && reviewPolicyFile) {
    die("Pass only one of --review-policy or --review-policy-file");
  }
  if (reviewPolicy) {
    const checked = parsePolicy(reviewPolicy);
    if (!checked.ok) die(`--review-policy: ${checked.problem}`);
    patch.reviewPolicy = reviewPolicy;
  }
  if (reviewPolicyFile) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readTextFile(reviewPolicyFile));
    } catch (error) {
      die(
        `Could not read a JSON policy from ${reviewPolicyFile}: ${String(error)}`,
      );
    }
    const checked = parsePolicy(parsed);
    if (!checked.ok) die(`--review-policy-file: ${checked.problem}`);
    patch.reviewPolicy = parsed;
  }
  const reviewBlocking = text(args, "review-blocking");
  if (reviewBlocking) {
    if (!["model", "severity"].includes(reviewBlocking)) {
      die("--review-blocking must be one of: model, severity");
    }
    patch.reviewBlocking = reviewBlocking;
  }
  const reviewMetadata = text(args, "review-metadata");
  if (reviewMetadata !== undefined) {
    const problem = reviewMetadataProblem(reviewMetadata);
    if (problem) die(`--review-metadata ${problem}`);
    patch.reviewMetadata = reviewMetadata;
  }
  const reviewEvent = text(args, "review-event");
  if (reviewEvent) {
    if (!["auto", "comment", "auto-forks"].includes(reviewEvent)) {
      die("--review-event must be one of: auto, comment, auto-forks");
    }
    patch.reviewEvent = reviewEvent;
  }
  return patch;
}

/** How a review runs: AI limits, tools, concurrency and masking. */
function runtimePatch(args: string[], unset: Set<string>): Patch {
  const patch: Patch = {};
  const aiTimeout = text(args, "ai-timeout-minutes");
  if (aiTimeout !== undefined) {
    const minutes = Number(aiTimeout);
    if (!/^\d+$/.test(aiTimeout.trim()) || minutes <= 0) {
      die("--ai-timeout-minutes must be a positive whole number of minutes");
    }
    patch.aiTimeoutMinutes = minutes;
  }
  const reasoning = text(args, "global-reasoning-effort");
  if (reasoning !== undefined) {
    if (!isGlobalReasoningEffort(reasoning)) {
      die(
        `--global-reasoning-effort must be one of: ${GLOBAL_REASONING_EFFORTS.join(", ")}`,
      );
    }
    patch.globalReasoningEffort = reasoning;
  }
  const rawCodegraphVersion = text(args, "codegraph-version");
  if (rawCodegraphVersion !== undefined && rawCodegraphVersion.trim() !== "") {
    // Match the reader: a leading `v` is accepted and dropped, so `set` and
    // `codegraphVersion()` agree on what a version looks like.
    const normalized = rawCodegraphVersion.trim().replace(/^v/, "");
    if (!isCodegraphVersion(normalized)) {
      die("--codegraph-version must be a version like 1.6.0");
    }
    patch.codegraphVersion = normalized;
  }
  const ghConcurrent = text(args, "gh-concurrent");
  const aiConcurrent = text(args, "ai-concurrent");
  const unsetGh = unset.has("gh-concurrent") || unset.has("ghConcurrent");
  const unsetAi = unset.has("ai-concurrent") || unset.has("aiConcurrent");
  if (
    ghConcurrent !== undefined ||
    aiConcurrent !== undefined ||
    unsetGh ||
    unsetAi
  ) {
    const defaults = { ...(readConfig().defaults ?? {}) };
    if (unsetGh) delete defaults.ghConcurrent;
    if (unsetAi) delete defaults.aiConcurrent;
    if (ghConcurrent !== undefined) {
      defaults.ghConcurrent = concurrencyValue(ghConcurrent, "--gh-concurrent");
    }
    if (aiConcurrent !== undefined) {
      defaults.aiConcurrent = concurrencyValue(aiConcurrent, "--ai-concurrent");
    }
    patch.defaults = defaults;
  }
  const maskSecrets = text(args, "mask-secrets");
  if (maskSecrets !== undefined) {
    if (!["true", "false"].includes(maskSecrets)) {
      die("--mask-secrets must be true or false");
    }
    patch.maskSecrets = maskSecrets === "true";
  }
  const rerunOnRestart = text(args, "extension-rerun-on-restart");
  if (rerunOnRestart !== undefined) {
    if (!["true", "false"].includes(rerunOnRestart)) {
      die("--extension-rerun-on-restart must be true or false");
    }
    patch.extensionRerunOnRestart = rerunOnRestart === "true";
  }
  return patch;
}

/** The dashboard password, stored as its hash. */
async function passwordPatch(args: string[]): Promise<Patch> {
  const patch: Patch = {};
  const password = text(args, "password");
  if (password) {
    const problem = passwordProblem(password);
    if (problem) die(`--password: ${problem}`);
    patch.dashboardPasswordHash = await hashPassword(password);
  }
  return patch;
}

/** What a change of provider, address or key does to the saved key and model
 * notes, and the check of the key and model with the provider. */
async function checkedAiPatch(soFar: Patch, verify: boolean): Promise<Patch> {
  const patch: Patch = {};
  // Verify the key and model before writing, so a typo fails here instead of
  // after a review has already fetched and cloned the pull request.
  // A field present in the patch wins, including when its value is `undefined`.
  // That is an unset, and there is nothing left to verify.
  const before = readConfig();
  const next: Patch = { ...soFar };
  const effective = (field: string): unknown =>
    field in next ? next[field] : before[field as keyof typeof before];
  const effectiveAi = effective("ai");
  const effectiveToken = effective("token");
  // The saved key and model belong to the saved provider. A switch without a
  // new key would hand the old provider's key to the new one.
  const previousAi = savedKeyProvider(before);
  const switching =
    typeof next.ai === "string" && next.ai !== "none" && next.ai !== previousAi;
  // A key goes only to the address it was given for. A new address, or a
  // switch to openai-compatible, drops the saved key unless a key comes
  // with it, and what the old server taught about models with it.
  const baseChanged =
    "aiBaseUrl" in next && next.aiBaseUrl !== before.aiBaseUrl;
  if (
    (baseChanged || (switching && next.ai === "openai-compatible")) &&
    !("token" in next)
  ) {
    if (before.token) {
      console.error(
        "[set] the AI address changed, so the saved key was dropped. Pass --ai-key= if the new server needs one.",
      );
    }
    patch.token = next.token = undefined;
  }
  if (baseChanged) patch.aiModelQuirks = next.aiModelQuirks = undefined;
  if (switching && !("token" in next) && before.token) {
    die(
      `The saved key is for ${previousAi}. Pass --token= with the ${String(next.ai)} key to switch providers.`,
    );
  }
  const effectiveHighModel =
    switching && !("highModel" in next) ? undefined : effective("highModel");
  // Only a run that changes the provider, the key or the review model asks
  // the provider, as the dashboard does. A `set` of anything else must not
  // reach the network.
  const touchingAi =
    next.ai !== undefined ||
    next.token !== undefined ||
    next.highModel !== undefined ||
    next.aiBaseUrl !== undefined;
  if (
    verify &&
    touchingAi &&
    (effectiveToken || effectiveAi === "openai-compatible") &&
    typeof effectiveAi === "string"
  ) {
    const result = await verifyAiKey(
      effectiveAi,
      String(effectiveToken ?? ""),
      effectiveHighModel === undefined ? undefined : String(effectiveHighModel),
      {
        aiBaseUrl: effective("aiBaseUrl") as string | undefined,
        aiAllowHttp: effective("aiAllowHttp") as boolean | undefined,
      },
    );
    // A model that refuses tools still reviews, without them.
    if (
      result.status === "ok" &&
      result.tools === false &&
      effectiveHighModel !== undefined
    ) {
      const quirks = {
        ...(effective("aiModelQuirks") as UserConfig["aiModelQuirks"]),
      };
      const name = String(effectiveHighModel);
      quirks[name] = { ...quirks[name], tools: false };
      patch.aiModelQuirks = quirks;
      console.error(
        `[set] ${name} does not take tools here. Reviews run without the codegraph tools and Review tools MCP.`,
      );
    }
    if (result.status === "rejected") throw result.error;
    if (result.status === "unreachable") {
      console.error(
        `[set] could not verify the key and model (${result.reason}). Saved anyway.`,
      );
    }
  }
  return patch;
}

/** The GitHub checks the dashboard runs before it saves, so a PAT or an App
 * the dashboard would refuse is refused here too. */
async function checkGithubAccess(patch: Patch): Promise<void> {
  if (patch.auth !== undefined || patch.githubPat !== undefined) {
    const merged = { ...readConfig(), ...patch };
    const github = await testGithubAccess({
      auth: merged.auth === "pat" ? "pat" : "gh",
      githubPat: merged.githubPat,
    });
    if (!github.ok) die(github.message);
  }
  if (
    patch.githubAppId !== undefined ||
    patch.githubAppPrivateKey !== undefined ||
    patch.githubAppPrivateKeyPath !== undefined
  ) {
    const merged = { ...readConfig(), ...patch };
    const app = await testAppAccess({
      appId: merged.githubAppId ?? "",
      privateKeyPem: resolveAppPrivateKey(merged) ?? "",
    });
    if (!app.ok) die(app.message);
  }
}

/** Writes the patch and prints what changed, with secrets hidden. */
async function savePatch(patch: Patch): Promise<void> {
  // A changed password, allowed user, or sign-in method must not leave old
  // dashboard sessions valid. A running `serve` holds app.db, so instead of
  // deleting sessions here the change time goes into config.json and
  // `verifySession` refuses every session issued before it.
  const credentialChanged =
    patch.dashboardPasswordHash !== undefined ||
    patch.passwordAuthDisabled !== undefined ||
    patch.githubAuthEnabled !== undefined ||
    patch.githubOAuthAllowedUser !== undefined;
  await saveAllowingLogin(
    credentialChanged ? { ...patch, credentialsChangedAt: nowIso() } : patch,
  );
  const summary = Object.entries(patch).map(([key, value]) =>
    value === undefined
      ? `${key} (unset)`
      : `${key}=${secretFields.has(key) ? "•".repeat(8) : value}`,
  );
  console.log(`[set] updated: ${summary.join(", ")}`);
  console.log(`Saved to ${configPath()}`);
}

/** `co-maintainer set --token=... --ai=... --low-model=... --high-model=...
 * --auth=... --github-app-id=... --github-app-private-key=... (or
 * --github-app-private-key-file=path or --github-app-private-key-path=path)
 * --github-webhook-secret=...`,
 * persists global defaults, including secrets, to config.json so every
 * other command can skip both the flag and the interactive prompt. See
 * docs/md/configuration.md for the tradeoff. */
export async function runSet(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    console.log(renderCommandHelp("set") ?? renderGlobalHelp());
    return;
  }
  refuseUnknownFlags(args);
  const verify = !args.includes("--no-verify");
  const confirmLicense = args.includes("--confirm-license-change");
  const licensePath = text(args, "license");
  if (licensePath !== undefined) {
    if (args.length > (confirmLicense ? 2 : 1))
      die("--license cannot be combined with other options");
    await runSetLicense(licensePath, confirmLicense);
    return;
  }

  // `--repo` turns `set` into a write to `repos[owner/repo]` in config.json.
  // Only the repository-scoped settings are accepted alongside it.
  const repoArg = text(args, "repo");
  if (repoArg !== undefined) {
    await runSetRepo(repoArg, args);
    return;
  }
  refuseRepoOnlyFlags(args);
  const provider = providerFlags(args);
  const unset = new Set(
    args
      .filter((arg) => arg.startsWith("--unset="))
      .map((arg) => arg.slice("--unset=".length)),
  );
  // The order of the groups is the order errors are reported in and the order
  // the saved settings are listed in.
  const patch = unsetPatch(unset);
  Object.assign(patch, aiPatch(args, provider));
  Object.assign(patch, serverPatch(args));
  Object.assign(patch, await githubPatch(args));
  Object.assign(patch, signInPatch(args, patch));
  Object.assign(patch, remotePatch(args));
  Object.assign(patch, await reviewPatch(args));
  Object.assign(patch, runtimePatch(args, unset));
  Object.assign(patch, await passwordPatch(args));
  if (Object.keys(patch).length === 0) {
    die(
      "Nothing to set. Pass --token= (or --ai-key=), --ai=, --low-model=, --high-model=, --auth=, --github-pat=, " +
        "--github-app-id=, --github-app-private-key(-file|-path)=, --github-webhook-secret=, " +
        "--github-oauth-client-id=, --github-oauth-client-secret=, --github-oauth-allowed-user=, " +
        "--remote-host=, --remote-token=, --remote-byok-policy=off|allow|require, " +
        "--remote-client-tools-policy=off|on, " +
        "--review-blocking=model|severity, --review-metadata=all|none|LINE,..., --ai-timeout-minutes=N, --mask-secrets=true|false, --global-reasoning-effort=LEVEL, --codegraph-version=SEMVER, " +
        "--password=, --disable-auth=password, --enable-auth=github, or --unset=name",
    );
  }

  Object.assign(patch, await checkedAiPatch(patch, verify));
  if (verify) await checkGithubAccess(patch);
  await savePatch(patch);
}

/** Saves `patch`. While roles are on, a newly allowed GitHub login is made an
 * admin first, as the dashboard does, so a changed login never leaves the
 * dashboard without one. When that fails nothing is saved. */
async function saveAllowingLogin(patch: Partial<UserConfig>): Promise<void> {
  const login = patch.githubOAuthAllowedUser?.trim();
  if (!login || !appDbExists()) {
    await writeUserConfig(patch);
    return;
  }
  const done = await withAppDb(async () => {
    let undo: (() => void) | undefined;
    let admitted: AllowedAdmin | undefined;
    try {
      const state = peekLicenseState(getAppDb(), Date.now());
      admitted = allowedAdmin(state, login);
      undo = admitAllowedLogin(state, login);
    } catch (error) {
      die(
        `${error instanceof Error ? error.message : String(error)}. The allowed GitHub user was not changed.`,
        "runtime",
      );
    }
    try {
      await writeUserConfig(patch);
    } catch (error) {
      undo?.();
      throw error;
    }
    if (admitted) {
      audit("user", admitted.summary, {
        target: admitted.target,
        actor: "cli",
      });
    }
  });
  if (!done.ok) {
    die(
      `${login} could not be added as an admin, so the allowed GitHub user was not changed: ${done.reason}`,
      "runtime",
    );
  }
}

/** Without app.db there is no license, so no roles to keep an admin in. */
function appDbExists(): boolean {
  try {
    statSync(appDbPath());
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/** The diagram settings. They are repository settings only, so the App
 * reviews `serve` runs can read them too. */
const DIAGRAM_FLAGS = [
  "diagram-runtime",
  "plantuml-server",
  "plantuml-output-format",
];

/** The review tool limits: flag, field. Each takes an integer, and 0 or -1
 * means no limit. */
const TOOL_LIMIT_FLAGS = [
  ["review-tool-result-max-chars", "reviewToolResultMaxChars"],
  ["review-tool-budget-chars", "reviewToolBudgetChars"],
  ["review-search-max-context-lines", "reviewSearchMaxContextLines"],
  ["review-diff-max-chars", "reviewDiffMaxChars"],
  ["review-file-patch-max-chars", "reviewFilePatchMaxChars"],
] as const;

/** Server settings that are positive whole numbers. The dashboard wrote them
 * long before `set` could. */
const SERVER_INT_FLAGS = [
  ["max-concurrent-jobs", "maxConcurrentJobs"],
  ["queue-max-age-minutes", "queueMaxAgeMinutes"],
  ["content-writes-per-hour", "contentWritesPerHour"],
  ["remote-sync-timeout-seconds", "remoteSyncTimeoutSeconds"],
  [
    "max-concurrent-remote-reviews-per-token",
    "maxConcurrentRemoteReviewsPerToken",
  ],
  ["remote-tool-output-max-chars", "remoteToolOutputMaxChars"],
] as const;

/** Repository values that override the global one for this repository only.
 * Without one the repository inherits the global value, so a later global
 * change reaches it. */
const REPO_TEXT_FLAGS = [
  ["ai", "ai"],
  ["low-model", "lowModel"],
  ["high-model", "highModel"],
  ["auth", "auth"],
  ["review-blocking", "reviewBlocking"],
  ["review-metadata", "reviewMetadata"],
  ["review-event", "reviewEvent"],
  ["review-exclude", "reviewExclude"],
  ["only-request-changed-pr", "onlyRequestChangedPr"],
] as const;

/** Repository switches the dashboard keeps in app.db. `set --repo` writes
 * them there too, next to a running `serve` if there is one. */
const REPO_DB_FLAGS: Record<string, { values: string[]; describe: string }> = {
  "auto-review": { values: ["on", "off"], describe: "on or off" },
  "review-scope": {
    values: ["whole-pr", "incremental", "smart"],
    describe: "whole-pr, incremental or smart",
  },
  "skip-drafts": { values: ["true", "false"], describe: "true or false" },
  "skip-bots": { values: ["true", "false"], describe: "true or false" },
  codegraph: { values: ["on", "off"], describe: "on or off" },
  "watch-open-issues": { values: ["on", "off"], describe: "on or off" },
  "watch-push-mode": {
    values: ["queue", "cancel-and-merge"],
    describe: "queue or cancel-and-merge",
  },
};

/** Flag names that make sense together with `--repo`. Anything else is a
 * global setting and is refused rather than silently written to the wrong
 * place. */
const REPO_SCOPED_FLAGS = new Set([
  "repo",
  "review-system-prompt",
  "review-system-prompt-max-chars",
  ...DIAGRAM_FLAGS,
  "review-read-diff-max-chars",
  ...TOOL_LIMIT_FLAGS.map(([flag]) => flag),
  "mcp-config",
  "mcp-allow-forks",
  "guide-full-every",
  "review-references",
  "companions",
  "review-exclude-glob",
  "gh-concurrent",
  "ai-concurrent",
  ...REPO_TEXT_FLAGS.map(([flag]) => flag),
  ...Object.keys(REPO_DB_FLAGS),
  "remake-cron",
  "review-policy",
  "unset",
  "no-verify",
]);

/** The `--unset=name` values that address a repository-scoped field. */
const REPO_SCOPED_UNSET = new Set([
  "review-system-prompt",
  "reviewSystemPrompt",
  "review-system-prompt-max-chars",
  "reviewSystemPromptMaxChars",
  ...DIAGRAM_FLAGS,
  "diagramRuntime",
  "plantumlServer",
  "plantumlOutputFormat",
  "review-read-diff-max-chars",
  "reviewReadDiffMaxChars",
  ...TOOL_LIMIT_FLAGS.flat(),
  "mcp-config",
  "mcpServers",
  "mcp-allow-forks",
  "mcpAllowForks",
  "guide-full-every",
  "guideFullEvery",
  "gh-concurrent",
  "ghConcurrent",
  "ai-concurrent",
  "aiConcurrent",
  "review-references",
  "reviewReferences",
  "companions",
  "review-exclude-glob",
  "reviewExcludeGlobs",
  ...REPO_TEXT_FLAGS.flat(),
  "remake-cron",
  "remakeCron",
]);

function repoTextProblem(flag: string, value: string): string | undefined {
  if (flag === "ai") {
    rejectRetiredProvider(value);
    if (!(AI_PROVIDERS as readonly string[]).includes(value)) {
      return `--ai must be one of: ${AI_PROVIDERS.join(", ")}`;
    }
  }
  if (flag === "auth" && !["gh", "pat"].includes(value)) {
    return "--auth must be gh or pat";
  }
  if (
    flag === "review-event" &&
    !["auto", "comment", "auto-forks"].includes(value)
  ) {
    return "--review-event must be auto, comment or auto-forks";
  }
  if (flag === "review-blocking" && !["model", "severity"].includes(value)) {
    return "--review-blocking must be model or severity";
  }
  if (flag === "review-metadata") {
    const problem = reviewMetadataProblem(value);
    if (problem) return `--review-metadata ${problem}`;
  }
  if (
    flag === "only-request-changed-pr" &&
    !["true", "false"].includes(value)
  ) {
    return "--only-request-changed-pr must be true or false with --repo";
  }
  if (flag === "review-exclude") {
    const problem = excludePatternError(value);
    if (problem) return `--review-exclude: ${problem}`;
  }
  return undefined;
}

/** The canonical repository name. Refuses a malformed one and any flag or
 * `--unset` name that does not address a repository setting. */
function checkedRepo(typed: string, args: string[]): string {
  if (!/^[^/]+\/[^/]+$/.test(typed)) die("--repo must look like owner/repo");
  const repo = canonicalRepoName(typed);
  for (const arg of args) {
    if (!arg.startsWith("--")) continue;
    const name = arg.slice(2).split("=")[0]!;
    if (!REPO_SCOPED_FLAGS.has(name)) {
      die(`--${name} cannot be used with --repo`);
    }
    if (name === "unset") {
      const value = arg.slice("--unset=".length);
      if (!REPO_SCOPED_UNSET.has(value)) {
        die(`--unset=${value} cannot be used with --repo`);
      }
    }
  }
  return repo;
}

/** The names given with `--unset=`. */
function repoUnsetNames(args: string[]): Set<string> {
  return new Set(
    args
      .filter((arg) => arg.startsWith("--unset="))
      .map((arg) => arg.slice("--unset=".length)),
  );
}

/** Concurrency, prompt, diff and diagram settings. */
function repoLimitPatch(
  args: string[],
  unset: Set<string>,
  patch: RepoConfig,
): void {
  if (unset.has("review-system-prompt") || unset.has("reviewSystemPrompt")) {
    patch.reviewSystemPrompt = undefined;
  }
  if (
    unset.has("review-system-prompt-max-chars") ||
    unset.has("reviewSystemPromptMaxChars")
  ) {
    patch.reviewSystemPromptMaxChars = undefined;
  }
  if (
    unset.has("review-read-diff-max-chars") ||
    unset.has("reviewReadDiffMaxChars")
  ) {
    patch.reviewReadDiffMaxChars = undefined;
  }
  if (unset.has("gh-concurrent") || unset.has("ghConcurrent")) {
    patch.ghConcurrent = undefined;
  }
  if (unset.has("ai-concurrent") || unset.has("aiConcurrent")) {
    patch.aiConcurrent = undefined;
  }
  for (const [flag, field] of [
    ["diagram-runtime", "diagramRuntime"],
    ["plantuml-server", "plantumlServer"],
    ["plantuml-output-format", "plantumlOutputFormat"],
  ] as const) {
    if (unset.has(flag) || unset.has(field)) patch[field] = undefined;
  }
  try {
    Object.assign(
      patch,
      diagramOptionsFrom({
        runtime: text(args, "diagram-runtime"),
        server: text(args, "plantuml-server"),
        format: text(args, "plantuml-output-format"),
      }),
    );
  } catch (error) {
    if (error instanceof DiagramSettingError) die(error.message);
    throw error;
  }
  const ghRaw = text(args, "gh-concurrent");
  if (ghRaw !== undefined) {
    patch.ghConcurrent = concurrencyValue(ghRaw, "--gh-concurrent");
  }
  const aiRaw = text(args, "ai-concurrent");
  if (aiRaw !== undefined) {
    patch.aiConcurrent = concurrencyValue(aiRaw, "--ai-concurrent");
  }
  const maxRaw = text(args, "review-system-prompt-max-chars");
  if (maxRaw !== undefined) {
    // Blank clears it, the same as an empty value on the dashboard form.
    if (maxRaw.trim() === "") {
      patch.reviewSystemPromptMaxChars = undefined;
    } else {
      const value = Number(maxRaw);
      if (!Number.isInteger(value)) {
        die(
          "--review-system-prompt-max-chars must be an integer (0 or -1 for no limit)",
        );
      }
      patch.reviewSystemPromptMaxChars = value;
    }
  }
  const readDiffRaw = text(args, "review-read-diff-max-chars");
  if (readDiffRaw !== undefined) {
    if (readDiffRaw.trim() === "") {
      patch.reviewReadDiffMaxChars = undefined;
    } else {
      const value = Number(readDiffRaw);
      if (!Number.isInteger(value)) {
        die(
          "--review-read-diff-max-chars must be an integer (0 or -1 for no limit)",
        );
      }
      patch.reviewReadDiffMaxChars = value;
    }
  }
}

/** The review tool limits. */
function repoToolLimitPatch(
  args: string[],
  unset: Set<string>,
  patch: RepoConfig,
): void {
  for (const [flag, field] of TOOL_LIMIT_FLAGS) {
    if (unset.has(flag) || unset.has(field)) patch[field] = undefined;
    const raw = text(args, flag);
    if (raw === undefined) continue;
    if (raw.trim() === "") {
      patch[field] = undefined;
      continue;
    }
    const value = Number(raw);
    if (!Number.isInteger(value)) {
      die(`--${flag} must be an integer (0 or -1 for no limit)`);
    }
    patch[field] = value;
  }
}

/** The Review tools MCP config and whether forks may use it. */
async function repoMcpPatch(
  args: string[],
  unset: Set<string>,
  patch: RepoConfig,
): Promise<void> {
  if (unset.has("mcp-config") || unset.has("mcpServers")) {
    patch.mcpServers = undefined;
  }
  const mcpFile = text(args, "mcp-config");
  if (mcpFile !== undefined) {
    // The cloud sets the switch from outside the container, so a stored
    // config can never turn MCP back on there.
    if (mcpDisabled()) die(MCP_DISABLED_MESSAGE);
    let read: { text: string; cut: boolean };
    try {
      read = await readTextFileCapped(mcpFile, MCP_CONFIG_MAX_BYTES);
    } catch (error) {
      die(
        `Could not read the Review tools MCP config ${mcpFile}: ${String(error)}`,
      );
    }
    if (read.cut) {
      die(
        `The Review tools MCP config ${mcpFile} is over ${MCP_CONFIG_MAX_BYTES / 1024 / 1024} MB.`,
      );
    }
    const raw = read.text;
    try {
      patch.mcpServers = parseMcpConfig(raw);
    } catch (error) {
      if (error instanceof McpConfigError) {
        die(`--mcp-config: ${error.message}`);
      }
      throw error;
    }
  }
  if (unset.has("mcp-allow-forks") || unset.has("mcpAllowForks")) {
    patch.mcpAllowForks = undefined;
  }
  const allowForks = text(args, "mcp-allow-forks");
  if (allowForks !== undefined) {
    if (!["true", "false"].includes(allowForks)) {
      die("--mcp-allow-forks must be true or false");
    }
    patch.mcpAllowForks = allowForks === "true";
  }
}

/** Full guide rewrites, review references, companions and exclude globs.
 * `existing` is the stored config of `repo`. */
function repoContextPatch(
  args: string[],
  unset: Set<string>,
  patch: RepoConfig,
  repo: string,
  existing: RepoConfig,
): void {
  if (unset.has("guide-full-every") || unset.has("guideFullEvery")) {
    patch.guideFullEvery = undefined;
  }
  const fullEveryRaw = text(args, "guide-full-every");
  if (fullEveryRaw !== undefined) {
    if (fullEveryRaw.trim() === "") {
      patch.guideFullEvery = undefined;
    } else {
      const value = Number(fullEveryRaw);
      if (!Number.isInteger(value) || value < 0) {
        die(
          "--guide-full-every must be a whole number: 1 always rewrites the guide, 0 never does after init",
        );
      }
      patch.guideFullEvery = value;
    }
  }
  if (unset.has("review-references") || unset.has("reviewReferences")) {
    patch.reviewReferences = undefined;
  }
  const references = text(args, "review-references");
  if (references !== undefined) {
    if (!["on", "off"].includes(references)) {
      die("--review-references must be on or off");
    }
    patch.reviewReferences = references === "on";
    if (references === "on" && !existing.referencesBackfilledAt) {
      console.log(
        "[set] the next sync reads every pull request again once, so guide rules get links to the review comments they came from",
      );
    }
  }
  if (unset.has("companions")) patch.companions = undefined;
  const companions = text(args, "companions");
  if (companions !== undefined) {
    try {
      patch.companions = parseCompanionsSetting(companions, repo);
    } catch (error) {
      die(error instanceof Error ? error.message : String(error));
    }
  }
  if (unset.has("review-exclude-glob") || unset.has("reviewExcludeGlobs")) {
    patch.reviewExcludeGlobs = undefined;
  }
  const globsRaw = text(args, "review-exclude-glob");
  if (globsRaw !== undefined) {
    const globs = splitGlobs(globsRaw);
    for (const glob of globs) {
      const problem = globError(glob);
      if (problem) die(`--review-exclude-glob: ${problem}`);
    }
    patch.reviewExcludeGlobs = globs.length > 0 ? globs : undefined;
  }
}

/** The review system prompt and the values that override a global setting. */
function repoTextPatch(
  args: string[],
  unset: Set<string>,
  patch: RepoConfig,
): void {
  const prompt = text(args, "review-system-prompt");
  if (prompt !== undefined) {
    patch.reviewSystemPrompt = prompt.trim() === "" ? undefined : prompt;
  }
  for (const [flag, field] of REPO_TEXT_FLAGS) {
    if (unset.has(flag) || unset.has(field)) patch[field] = undefined;
    const raw = text(args, flag);
    if (raw === undefined) continue;
    const value = raw.trim();
    if (value === "") {
      patch[field] = undefined;
      continue;
    }
    const problem = repoTextProblem(flag, value);
    if (problem) die(problem);
    (patch as Record<string, unknown>)[field] =
      flag === "only-request-changed-pr" ? value === "true" : value;
  }
}

/** The guide remake schedule. */
function repoCronPatch(
  args: string[],
  unset: Set<string>,
  patch: RepoConfig,
): void {
  if (unset.has("remake-cron") || unset.has("remakeCron")) {
    patch.remakeCron = undefined;
    patch.remakeCronDraft = undefined;
  }
  const cron = text(args, "remake-cron");
  if (cron !== undefined) {
    if (cron.trim() === "") {
      patch.remakeCron = undefined;
    } else {
      try {
        parseRemakeCron(cron);
      } catch (error) {
        die(
          `--remake-cron: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      patch.remakeCron = cron.trim();
    }
    patch.remakeCronDraft = undefined;
  }
}

/** Writes the dashboard switches and the review policy to app.db. Returns
 * false when the arguments carry none. */
async function saveRepoDbSettings(
  repo: string,
  args: string[],
): Promise<boolean> {
  const dbPatch: Parameters<typeof updateRepoSettings>[1] = {};
  for (const [flag, rule] of Object.entries(REPO_DB_FLAGS)) {
    const raw = text(args, flag);
    if (raw === undefined) continue;
    if (!rule.values.includes(raw)) die(`--${flag} must be ${rule.describe}`);
    const on = raw === "on" || raw === "true";
    if (flag === "auto-review") dbPatch.auto_review = on ? 1 : 0;
    if (flag === "skip-drafts") dbPatch.skip_drafts = on ? 1 : 0;
    if (flag === "skip-bots") dbPatch.skip_bots = on ? 1 : 0;
    if (flag === "codegraph") dbPatch.use_codegraph = on ? 1 : 0;
    if (flag === "watch-open-issues") dbPatch.watch_open_issues = on ? 1 : 0;
    if (flag === "review-scope") {
      dbPatch.review_scope = raw as "whole-pr" | "incremental" | "smart";
    }
    if (flag === "watch-push-mode") {
      dbPatch.watch_push_mode = raw as "queue" | "cancel-and-merge";
    }
  }
  const repoPolicy = text(args, "review-policy");
  if (repoPolicy !== undefined) {
    if (repoPolicy === "legacy") {
      dbPatch.review_policy_json = '"legacy"';
    } else {
      const checked = parsePolicy(repoPolicy);
      if (!checked.ok) die(`--review-policy: ${checked.problem}`);
      dbPatch.review_policy_json = JSON.stringify(repoPolicy);
    }
  }
  if (Object.keys(dbPatch).length > 0) {
    const switches =
      dbPatch.auto_review !== undefined ||
      dbPatch.skip_drafts !== undefined ||
      dbPatch.skip_bots !== undefined;
    const written = await withAppDb((): "missing" | "policy" | "ok" => {
      const row = getRepo(repo);
      if (!row) return "missing";
      // The same rule as the dashboard: the simple switches only apply when
      // the repository uses no review policy.
      const policy = dbPatch.review_policy_json ?? row.review_policy_json;
      if (switches && policy !== null && policy !== '"legacy"') return "policy";
      if (switches) dbPatch.review_policy_json = '"legacy"';
      updateRepoSettings(repo, dbPatch);
      return "ok";
    });
    if (!written.ok)
      die(`Could not write the dashboard settings: ${written.reason}`);
    if (written.value === "missing") {
      die(
        `${repo} is not on the dashboard yet. Run init for it, or add it from the dashboard first.`,
      );
    }
    if (written.value === "policy") {
      die(
        `${repo} uses a review policy, so --auto-review, --skip-drafts and --skip-bots do not apply. Pass --review-policy=legacy first, or change the policy.`,
      );
    }
    console.log(
      `[set] updated ${repo} on the dashboard: ${Object.entries(dbPatch)
        .map(([key, value]) => `${key}=${String(value)}`)
        .join(", ")}`,
    );
    return true;
  }
  return false;
}

/** Stops when there is nothing to write, or when the prompt would not fit
 * under its cap after the write. */
function checkRepoPatch(patch: RepoConfig, existing: RepoConfig): void {
  if (Object.keys(patch).length === 0) {
    die(
      "Nothing to set. Pass --review-system-prompt=, --review-system-prompt-max-chars=N, --diagram-runtime=, --plantuml-server=, --plantuml-output-format=, --review-read-diff-max-chars=N, --review-tool-result-max-chars=N, --review-tool-budget-chars=N, --review-search-max-context-lines=N, --mcp-config=PATH, --mcp-allow-forks=true|false, --guide-full-every=N, --review-references=on|off, --companions=owner/repo,..., --ai=, --low-model=, --high-model=, --auth=, --review-blocking=, --review-metadata=, --review-exclude=, --review-exclude-glob=GLOB,..., --only-request-changed-pr=true|false, or --unset=name with --repo.",
    );
  }
  // The values after this write are the ones given here, or the stored ones.
  // Lowering the cap re-checks the stored prompt too, so it cannot end up over
  // the cap it is measured against.
  const effectiveMax =
    "reviewSystemPromptMaxChars" in patch
      ? patch.reviewSystemPromptMaxChars
      : existing.reviewSystemPromptMaxChars;
  const effectivePrompt =
    "reviewSystemPrompt" in patch
      ? patch.reviewSystemPrompt
      : existing.reviewSystemPrompt;
  if (effectivePrompt !== undefined) {
    const problem = checkReviewSystemPrompt(
      effectivePrompt,
      reviewSystemPromptLimit({ reviewSystemPromptMaxChars: effectiveMax }),
    );
    if (problem) die(`--review-system-prompt: ${problem}`);
  }
}

/** Writes the repository config and prints what changed. */
async function saveRepoPatch(repo: string, patch: RepoConfig): Promise<void> {
  await writeRepoConfig(repo, patch);
  // MCP servers print by name and tool: their command and env may hold
  // secrets.
  const summary = Object.entries(patch).map(([key, value]) =>
    value === undefined
      ? `${key} (unset)`
      : key === "mcpServers"
        ? `${key}=${mcpServersSummary(patch.mcpServers!)}`
        : `${key}=${value}`,
  );
  console.log(`[set] updated ${repo}: ${summary.join(", ")}`);
  console.log(`Saved to ${configPath()}`);
}

/** `set --repo=owner/repo [--review-system-prompt=... | --review-system-prompt-max-chars=N | --review-read-diff-max-chars=N | --review-tool-result-max-chars=N | --review-tool-budget-chars=N | --review-search-max-context-lines=N | --mcp-config=PATH | --mcp-allow-forks=true|false | --unset=name]`
 * writes the repository-scoped settings to `repos[owner/repo]` in config.json
 * instead of the global config. */
async function runSetRepo(typed: string, args: string[]): Promise<void> {
  const repo = checkedRepo(typed, args);
  const unset = repoUnsetNames(args);
  const existing = readConfig().repos?.[repo] ?? {};
  const patch: RepoConfig = {};
  repoLimitPatch(args, unset, patch);
  repoToolLimitPatch(args, unset, patch);
  await repoMcpPatch(args, unset, patch);
  repoContextPatch(args, unset, patch, repo, existing);
  repoTextPatch(args, unset, patch);
  repoCronPatch(args, unset, patch);
  const savedToDb = await saveRepoDbSettings(repo, args);
  if (savedToDb && Object.keys(patch).length === 0) return;
  checkRepoPatch(patch, existing);
  await saveRepoPatch(repo, patch);
}
