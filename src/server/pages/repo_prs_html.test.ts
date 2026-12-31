/** Pins the HTML of the Pull requests tab byte for byte, so that moving its
 * code around cannot change what the browser receives. The digests were taken
 * from the page before `renderRepoPulls` was split into functions. A change to
 * the page on purpose updates them: a failure prints the new one. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { renderRepoPulls } from "./repo_prs.ts";
import { layout } from "./layout.ts";
import { inPermitScope, setAnswers } from "../allows.ts";
import { setRepoView } from "../../util/repo_scope.ts";
import { writeUserConfig } from "../../config.ts";
import { deleteEnv, setEnv } from "../../testing/runtime.ts";
import { isolateTestFile } from "../../testing/locations.ts";

const home = isolateTestFile();
const REPO = "acme/widgets";
const AT = "2026-01-14T09:00:00.000Z";

type Data = Parameters<typeof renderRepoPulls>[2];
type Open = Parameters<typeof renderRepoPulls>[3];

const ITEMS = [
  { pr_number: 7, last_reviewed: AT, findings: 2, reviews: 1, costUsd: 0.5 },
  { pr_number: 8, last_reviewed: AT, findings: 0, reviews: 2, costUsd: 0 },
].map((item) => ({ completed: item.reviews, unknownCost: 0, ...item }));

function data(changes: Record<string, unknown> = {}): Data {
  return {
    items: ITEMS,
    page: 1,
    per: 2,
    total: 2,
    stats: { pullRequests: 3 },
    ...changes,
  } as unknown as Data;
}

const NONE = data({ items: [], total: 0 });

const PULLS: Open = {
  appConfigured: true,
  pulls: [
    {
      number: 12,
      title: 'Tidy <the> "helper" & co',
      draft: false,
      author: "octo<cat>",
      headRef: "fix/a&b",
      updatedAt: AT,
    },
  ],
};

type State = {
  name: string;
  data: Data;
  open: Open;
  /** A Member who sees the repository, may not review it or see its costs. */
  member?: boolean;
  /** Proof that the state renders what its name says. */
  shows: RegExp;
  sha256: string;
};

const STATES: State[] = [
  {
    name: "a middle page with open pull requests",
    data: data({ page: 2, total: 6 }),
    open: PULLS,
    shows: /3-4 of 6[\s\S]*\?page=1[\s\S]*\?page=3/,
    sha256: "b141836556255736136754e217ab8b72704e974e029265249544dba086033ef7",
  },
  {
    name: "the first of two pages",
    data: data({ total: 3 }),
    open: PULLS,
    shows: /disabled>Previous[\s\S]*\?page=2/,
    sha256: "857b763212a8c29a79ab80b9d6b0ae71566e4dc1da146b9566ccb5d425b1d0ba",
  },
  {
    name: "the only page, no open pull requests",
    data: data(),
    open: { appConfigured: true, pulls: [] },
    shows: /No open pull requests[\s\S]*disabled>Next/,
    sha256: "c1e472219eb3ca6941c361e8f5540dd8fdb47db719d3925a106c8f20812de8e1",
  },
  {
    name: "nothing reviewed, GitHub gave no list",
    data: NONE,
    open: { appConfigured: true, pulls: undefined },
    shows: /unavailable[\s\S]*manual-review[\s\S]*No pull requests reviewed/,
    sha256: "32174d28206da285a2b96a9319ebb42471dc5c5de0378842d2224b24ee1d24a5",
  },
  {
    name: "no GitHub App",
    data: NONE,
    open: { appConfigured: false, pulls: undefined },
    shows: /Connect the GitHub App[\s\S]*GitHub settings<\/a>/,
    sha256: "37d53ce328c0273d243eb9fd95abf195039af2194048e5cbdec38df793fde723",
  },
  {
    name: "a Member without reviews or costs",
    data: data(),
    open: PULLS,
    member: true,
    shows: /Tidy &lt;the&gt;/,
    sha256: "9b16db39ebb816b4e788aa0c20b466502ee6c06adf70d2747edeb93e6a6572a5",
  },
  {
    name: "a Member with no GitHub App",
    data: NONE,
    open: { appConfigured: false, pulls: undefined },
    member: true,
    shows: /Connect the GitHub App/,
    sha256: "c7b62bf1e0eb0715b02f79329ae84caf6eed0f22a2e78df68c7fdf6d5b4916ab",
  },
];

function asMember(): void {
  setAnswers({
    plain: new Set(["self.account"]),
    repos: new Map([[REPO, new Set(["repo.view"])]]),
    teams: new Set(),
  });
  setRepoView({
    visible: new Set([REPO]),
    led: new Set(),
    costs: new Set(),
    linked: true,
    failed: false,
    sso: false,
  });
}

/** The part of the page this module writes: what is left once the frame
 * `layout` puts around it, with its version and styles, is taken off. */
async function pageBody(state: State): Promise<string> {
  return await inPermitScope(async () => {
    if (state.member) asMember();
    const response = renderRepoPulls("alice", REPO, state.data, state.open);
    assert.equal(response.status, 200);
    const page = await response.text();
    const [head, tail] = layout({
      title: `Pull requests · ${REPO}`,
      username: "alice",
      active: "/",
      body: "\u0000",
    }).split("\u0000") as [string, string];
    assert.ok(page.startsWith(head), "the frame above the page changed");
    assert.ok(page.endsWith(tail), "the frame below the page changed");
    return page.slice(head.length, page.length - tail.length);
  });
}

async function seed(): Promise<void> {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("CO_MAINTAINER_")) deleteEnv(name);
  }
  setEnv("CM_APP_DB", `${home}/app.db`);
  setEnv("CM_CONFIG_PATH", `${home}/config.json`);
  await writeUserConfig({ auth: "gh", ai: "none" });
}

test("the Pull requests tab is the same HTML, byte for byte", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-01-15T12:00:00.000Z"),
  });
  await seed();

  for (const state of STATES) {
    await t.test(state.name, async () => {
      const body = await pageBody(state);
      assert.match(body, state.shows);
      assert.equal(
        createHash("sha256").update(body).digest("hex"),
        state.sha256,
      );
    });
  }
});

test("one Pull requests tab does not read the config file", async (t) => {
  await seed();
  const reads = t.mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  try {
    renderRepoPulls("alice", REPO, data(), PULLS);
    assert.equal(
      reads.mock.calls.filter(
        (call) => call.arguments[0] === `${home}/config.json`,
      ).length,
      0,
    );
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
});

test("bad input fails the Pull requests tab as before", async () => {
  await seed();
  const pull = { ...PULLS.pulls![0]!, title: undefined };
  assert.throws(
    () =>
      renderRepoPulls("alice", REPO, data(), {
        appConfigured: true,
        pulls: [pull as unknown as NonNullable<Open["pulls"]>[number]],
      }),
    { name: "TypeError", message: /reading 'replace'/ },
  );
  assert.throws(() => renderRepoPulls("alice", "acme/\ud800", data(), PULLS), {
    name: "URIError",
  });
});
