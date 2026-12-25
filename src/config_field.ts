/** One config field's value and where it came from. The `config` command and
 * the dashboard settings page both show it. */
import {
  providerKeyEnv,
  resolveRepoSettings,
  savedTokenFor,
} from "./config.ts";
import type { UserConfig } from "./config.ts";
import { getEnv } from "./util/runtime.ts";

/** Where a value came from, so `config list` can say why a field is what it
 * is. Env beats the file because env overrides it at run time. */
export type Source = "env" | "file" | "repo" | "init" | "default";

/** The env var that supplies each field, mirroring args.ts. Only the fields
 * that actually read env are listed. */
export const ENV_BY_FIELD: Record<string, string[]> = {
  token: ["CO_MAINTAINER_TOKEN", "OPENROUTER_API_KEY", "OPENCODE_API_KEY"],
  githubPat: ["GITHUB_TOKEN", "GH_TOKEN"],
  ai: ["CO_MAINTAINER_AI"],
  auth: ["CO_MAINTAINER_AUTH"],
  lowModel: ["OPENROUTER_LOW_MODEL", "LOW_MODEL"],
  highModel: ["OPENROUTER_HIGH_MODEL", "HIGH_MODEL"],
  webhookUrl: ["CM_WEBHOOK_URL"],
  remoteHost: ["CM_REMOTE_HOST"],
  remoteToken: ["CM_REMOTE_TOKEN"],
  reviewBlocking: ["CO_MAINTAINER_REVIEW_BLOCKING"],
  reviewMetadata: ["CO_MAINTAINER_REVIEW_METADATA"],
  remoteByokPolicy: ["CM_REMOTE_BYOK_POLICY"],
  remoteClientToolsPolicy: ["CM_REMOTE_CLIENT_TOOLS_POLICY"],
  codegraphVersion: ["CM_CODEGRAPH_VERSION"],
};

/** Values a field falls back to when neither env nor the file sets it, so
 * `config list` can say a row is the default rather than leaving it out. */
export const DEFAULTS: Record<string, string> = {
  reviewBlocking: "model",
  reviewMetadata: "all",
};

/** The value a run would use for one field and where it came from, through
 * the same resolver the run uses. `repo` adds that repository's own values.
 * Without this `get token` printed whichever key variable was set first,
 * even one the configured provider never reads. */
export function effectiveField(
  config: UserConfig,
  field: string,
  repo?: string,
): { value: unknown; source: Source; envName?: string } {
  const settings = resolveRepoSettings(config, repo);
  const fromResolved = (
    resolved: (typeof settings)[keyof typeof settings],
  ): { value: unknown; source: Source; envName?: string } => ({
    value:
      resolved.source === "default" && resolved.value === undefined
        ? DEFAULTS[field]
        : resolved.value,
    source:
      resolved.source === "global"
        ? "file"
        : resolved.source === "repo"
          ? "repo"
          : resolved.source === "init"
            ? "init"
            : resolved.source === "env"
              ? "env"
              : "default",
    ...(resolved.envName ? { envName: resolved.envName } : {}),
  });
  if (
    field === "ai" ||
    field === "lowModel" ||
    field === "highModel" ||
    field === "reviewBlocking" ||
    field === "reviewMetadata" ||
    field === "auth"
  ) {
    const resolved = fromResolved(settings[field]);
    // `ai` and `auth` fall back to a default only when nothing set them.
    if (resolved.source === "default" && (field === "ai" || field === "auth")) {
      return config[field] === undefined && !repo
        ? { value: undefined, source: "default" }
        : resolved;
    }
    return resolved;
  }
  if (field === "token") {
    const ai = settings.ai.value;
    const tokenEnv = getEnv("CO_MAINTAINER_TOKEN");
    if (tokenEnv) {
      return { value: tokenEnv, source: "env", envName: "CO_MAINTAINER_TOKEN" };
    }
    const providerEnv = providerKeyEnv(ai);
    if (providerEnv) {
      return {
        value: providerEnv,
        source: "env",
        envName:
          ai === "openrouter" ? "OPENROUTER_API_KEY" : "OPENCODE_API_KEY",
      };
    }
    const saved = savedTokenFor(config, ai === "none" ? "openrouter" : ai);
    return saved === undefined
      ? { value: undefined, source: "default" }
      : { value: saved, source: "file" };
  }
  const envName = (ENV_BY_FIELD[field] ?? []).find(
    (name) => getEnv(name) !== undefined,
  );
  if (envName) return { value: getEnv(envName), source: "env", envName };
  const fileValue = config[field as keyof UserConfig];
  if (fileValue !== undefined) return { value: fileValue, source: "file" };
  return { value: DEFAULTS[field], source: "default" };
}
