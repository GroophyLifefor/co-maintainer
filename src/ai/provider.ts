import { openAiCompatibleHost } from "./openai_compatible.ts";
import { OpenRouterProvider } from "./openrouter.ts";
import { OpenAiProvider } from "./openai.ts";
import { AnthropicProvider } from "./anthropic.ts";
import { openCodeHost } from "./opencode.ts";
import { EXPERIMENTAL_OAUTH_PROVIDER, oauthOps } from "./oauth/registry.ts";
import { withSecretMask } from "./mask_secrets.ts";
import { withCopyRule } from "./copy_rule.ts";
import { die } from "../errors.ts";
import type { AiProvider, Options } from "../types.ts";

/** The one list of accepted `--ai` values, so a new or retired provider is
 * added or removed in a single place instead of the half dozen copies
 * Hetzner's removal had to chase down. */
export const AI_PROVIDERS = [
  "none",
  "openrouter",
  "openai",
  "anthropic",
  "opencode-zen",
  "opencode-go",
  "openai-compatible",
] as const;

export { providerKeyEnv } from "../config.ts";

/** Hetzner was dropped in 0.5.1. Naming it beats a generic "must be one of". */
export function rejectRetiredProvider(value: string | undefined): void {
  if (value === "hetzner") {
    die("Hetzner is no longer supported. Use openrouter or none.");
  }
}

/** The provider a run actually calls. `--experimental-siwc` overrides the
 * configured `ai` for the run, so logs and error labels name what ran. */
export function aiProviderName(options: Options): string {
  return options.experimentalSiwc ? EXPERIMENTAL_OAUTH_PROVIDER : options.ai;
}

/** The provider for a run. Every one it returns is wrapped by
 * `withCopyRule`, so no job reaches a model without the punctuation rule,
 * and by `withSecretMask`, so no secret shape reaches it either. */
export function createAiProvider(
  options: Options,
  model: string,
): AiProvider | undefined {
  return withCopyRule(withSecretMask(createRawProvider(options, model)));
}

function createRawProvider(options: Options, model: string): AiProvider {
  // `--experimental-siwc` wins over `--ai` for the run, `parseArgs` refuses
  // the two together, so this only sees one of them set.
  if (options.experimentalSiwc) {
    return oauthOps(EXPERIMENTAL_OAUTH_PROVIDER).createProvider(model);
  }
  if (options.ai === "openrouter") {
    return new OpenRouterProvider(options.aiToken ?? "", model);
  }
  if (options.ai === "openai") {
    return new OpenAiProvider(options.aiToken ?? "", model);
  }
  if (options.ai === "anthropic") {
    return new AnthropicProvider(options.aiToken ?? "", model);
  }
  if (options.ai === "openai-compatible") {
    return new OpenRouterProvider(
      options.aiToken ?? "",
      model,
      openAiCompatibleHost(model),
    );
  }
  if (options.ai === "opencode-zen" || options.ai === "opencode-go") {
    return new OpenRouterProvider(
      options.aiToken ?? "",
      model,
      openCodeHost(options.ai),
    );
  }
  // `none` is a choice that parses, so a run gets this far with it. Every
  // guide and every review is written by a provider, so say that plainly.
  const usable = AI_PROVIDERS.filter((provider) => provider !== "none").join(
    "|",
  );
  if (options.ai === "none") {
    die(
      options.command === "init" || options.command === "remake"
        ? `init and sync need an AI provider. Pass --ai=${usable}, or save one with co-maintainer set --ai=...`
        : `This run needs an AI provider. Pass --ai=${usable}`,
    );
  }
  die(
    `${options.ai} is not an AI provider this run can use. Use one of: ${usable}.`,
  );
}
