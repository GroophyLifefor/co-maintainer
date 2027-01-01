/** The setting-resolution flow's check list, pinned: every check's name, result
 * and detail, in order. The sim is made up: one run where every check passes,
 * one where every step left a wrong value behind and one where no step left
 * anything. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Sim } from "../flow.ts";
import settingResolution from "./setting_resolution.ts";

const APP_REVIEW = "an App review of that repository";
const ACCOUNT = "sim-account-model-that-does-not-exist";

function made(state: Record<string, unknown>, models: string[]): Sim {
  const ai = models.map((model) => ({
    step: APP_REVIEW,
    request: { model },
  }));
  return { state, trace: { ai } } as unknown as Sim;
}

const passing = made(
  {
    realHigh: "real-high",
    afterInit: { initFallback: { highModel: "init-model" }, maxPrMonths: 3 },
    options: {
      remoteHigh: "real-high",
      remoteBlocking: "severity",
      appNone: "openrouter",
      remoteNone: "openrouter",
      pushModel: "real-high",
    },
    envServe: {
      appHigh: "env-high",
      remoteHigh: "env-high",
      appBlocking: "model",
      remoteBlocking: "model",
      syncHigh: "env-high",
      syncAi: "openai",
    },
    configGet: {
      global: ACCOUNT,
      repo: "real-high",
      listSource: "high-model real-high repo",
      token: "saved-anthropic-key",
      emptyAi: "anthropic",
    },
    setRepo: { written: "repo-set-model", cleared: undefined, badExit: 2 },
    webhook: {
      shown: "https://flag.example.com/github/webhook",
      lockedBy: "--webhook-url",
      savedOnly: "https://saved.example.com/github/webhook",
      badStatus: 400,
    },
    locks: { highLocked: true, lowFree: true },
    noFilter: { saved: true, turnedOff: false },
    lastInit: {
      noAccount: "init-high",
      withAccount: "account-high",
      moved: "copied-high",
      kept: "set-high",
    },
  },
  ["real-high", "real-high"],
);

const failing = made(
  {
    realHigh: "real-high",
    afterInit: { ai: "openrouter", highModel: "copied" },
    options: {
      remoteHigh: "remote-wrong",
      remoteBlocking: "model",
      appNone: "app-wrong",
      remoteNone: "none-wrong",
      pushModel: "push-wrong",
    },
    envServe: { appHigh: "serve-wrong", syncAi: "anthropic" },
    configGet: {
      global: "global-wrong",
      repo: "repo-wrong",
      listSource: "high-model global",
      token: "sk-or-unrelated",
      emptyAi: "empty-wrong",
    },
    setRepo: { written: "written-wrong", cleared: "left-over", badExit: 0 },
    webhook: {
      shown: "https://shown.example.com",
      lockedBy: "environment",
      savedOnly: "https://only.example.com",
      badStatus: 200,
    },
    locks: { highLocked: false, lowFree: false },
    noFilter: { saved: false, turnedOff: true },
    lastInit: {
      noAccount: "no-account-wrong",
      withAccount: "with-account-wrong",
      otherProvider: "leaked-high",
      moved: "moved-wrong",
      kept: "kept-wrong",
    },
  },
  [ACCOUNT, "other-model"],
);

const EXPECTED = new URL(
  "./setting_resolution_checks.expected.json",
  import.meta.url,
);

test("the setting-resolution flow returns the same checks, in the same order", async () => {
  const actual: Record<string, unknown> = {};
  for (const [scenario, sim] of Object.entries({
    passing,
    failing,
    empty: made({}, []),
  })) {
    actual[scenario] = await settingResolution.checks!(sim);
  }
  assert.deepEqual(
    JSON.parse(JSON.stringify(actual)),
    JSON.parse(readFileSync(EXPECTED, "utf8")),
  );
});
