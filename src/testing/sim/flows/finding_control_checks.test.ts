/** The finding-control flow's check list, pinned: every check's name, result,
 * detail and skip reason, in order. The worlds are made up: one where every
 * step left what the flow expects, one where each left something wrong, and
 * one where no step ran. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Sim } from "../flow.ts";
import flow from "./finding_control.ts";

const STEP = {
  opened: "a review that blocks on one finding",
  withdrawn: "the bot withdraws its only blocking finding",
  stranger:
    "someone with no standing argues the finding is wrong and the bot agrees",
  dismissed: "the owner dismisses it in its thread",
  memberAsks: "a member asks in plain words to close it",
  ownerAsks: "the owner asks in plain words to close it",
  commentMode: "a repository in comment mode",
};

const review = (step: string, event: string, body = "") => ({
  step,
  method: "POST",
  path: "/repos/a/b/pulls/1/reviews",
  body: { event, body },
});

const reply = (step: string, body: string) => ({
  step,
  method: "POST",
  path: "/repos/a/b/pulls/1/comments",
  body: { body },
});

const call = (step: string, request: string) => ({
  step,
  job: "reply_to_github_comment",
  request,
});

const passing = {
  state: {
    withdrawn: { state: "withdrawn", reason: null },
    noHeader: { status: 403, error: "csrf", changed: false },
    reopened: { status: 200, state: "open" },
    stranger: { before: "open", after: "open", reason: null },
    member: { outcome: "skipped", changed: false },
    dismissed: { state: "closed", reason: "dismissed", replied: true },
    memberAsks: { reopened: 200, state: "open", reason: null },
    ownerAsks: { state: "closed", reason: "dismissed" },
    feedback: { kept: 1 },
    limits: {
      defaultState: "full",
      smallLimit: "partial",
      noLimit: "full",
    },
    flags: { key: "sim-ai-key-flag", auth: "gh" },
    noneProvider: {
      code: 2,
      message: "init and sync need an AI provider",
    },
  },
  writes: [
    review(STEP.opened, "REQUEST_CHANGES"),
    review(
      STEP.withdrawn,
      "APPROVE",
      "It was withdrawn, so no blocking finding is left open.",
    ),
    reply(STEP.stranger, "I still think it holds."),
    review(STEP.dismissed, "APPROVE"),
    reply(STEP.ownerAsks, "What was the problem with the finding?"),
    review(STEP.commentMode, "COMMENT"),
  ],
  ai: [
    call(STEP.stranger, "answer"),
    call(STEP.memberAsks, "say a maintainer can close it"),
    call(
      STEP.ownerAsks,
      "close it, even if you still think it is right, and ask what the problem with the finding was",
    ),
  ],
};

const failing = {
  state: {
    withdrawn: { state: "open", reason: null },
    noHeader: { status: 200, changed: true },
    reopened: { status: 409, state: "withdrawn" },
    stranger: { before: "open", after: "withdrawn", reason: null },
    member: { outcome: "queued", changed: true },
    dismissed: { state: "open", reason: null, replied: false },
    memberAsks: { reopened: 200, state: "closed", reason: "dismissed" },
    ownerAsks: { state: "open", reason: null },
    feedback: { kept: 0 },
    limits: { defaultState: "full", smallLimit: "full", noLimit: "full" },
    flags: { key: "other", auth: "pat" },
    noneProvider: { code: 0, message: "accepted" },
  },
  writes: [
    review(STEP.opened, "COMMENT"),
    reply(STEP.stranger, "You are right.\n\nWITHDRAWN"),
    review(STEP.stranger, "APPROVE"),
    reply(STEP.memberAsks, "Done.\n\nCLOSED"),
    review(STEP.commentMode, "COMMENT"),
    review(STEP.commentMode, "APPROVE"),
  ],
  ai: [call(STEP.stranger, "end with WITHDRAWN")],
};

const bare = { state: {}, writes: [], ai: [] };

const made = (
  world: { state: unknown; writes: unknown; ai: unknown },
  mode: "fake" | "live",
) =>
  ({
    mode,
    state: world.state,
    github: { writes: world.writes },
    trace: { ai: world.ai },
  }) as unknown as Sim;

const EXPECTED = new URL(
  "./finding_control_checks.expected.json",
  import.meta.url,
);

test("the finding-control flow returns the same checks, in the same order", () => {
  const actual: Record<string, unknown> = {};
  for (const [name, world] of Object.entries({ passing, failing, bare })) {
    for (const mode of ["fake", "live"] as const) {
      actual[`${name} ${mode}`] = flow.checks!(made(world, mode));
    }
  }
  assert.deepEqual(
    JSON.parse(JSON.stringify(actual)),
    JSON.parse(readFileSync(EXPECTED, "utf8")),
  );
});
