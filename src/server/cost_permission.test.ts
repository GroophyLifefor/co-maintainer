/** Who sees what a review cost. With the `rbac` module the permission
 * `cost.view` decides it, per repository: an Admin everywhere, a Team lead on
 * the repositories of the teams they lead, a Member nowhere. The server leaves
 * the cost out of the page and the response.
 *
 * The crawl below asks every GET route of the permission table that a signed
 * in user can ask, so a new page or API cannot show a cost unnoticed. A route
 * with a new kind of `:parameter` fails the crawl until it gets a value here. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { readInstallId } from "../../ee/license/bind.ts";
import { PERMISSIONS } from "../../ee/rbac/permissions.ts";
import { iso, makeTestSigner } from "../../ee/simulate/license_signer.ts";
import { writeUserConfig } from "../config.ts";
import { insertAiCost } from "../store/ai_costs.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { insertFinding } from "../store/findings.ts";
import { appendLog } from "../store/job_logs.ts";
import { insertJob, setJobStatus } from "../store/jobs.ts";
import { activateRepo } from "../store/repos.ts";
import {
  insertRemoteReview,
  insertReview,
  setReviewStatus,
} from "../store/reviews.ts";
import { getOrCreateRemoteSubject } from "../store/subjects.ts";
import { insertPushReview } from "../store/watch.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { createApp } from "./app.ts";
import { createSession } from "./auth.ts";
import { ROUTES } from "./route_permissions.ts";

isolateTestFile();

const PASSWORD = "cost-permission-test";
const DAY = 86_400_000;
const REFUSAL = "Your role does not allow this.";

/** `lee` leads the team of `LED` and is a plain member of the team of
 * `OTHER`. `mia` is in no team. Both see both repositories. */
const LED = "acme/widgets";
const OTHER = "acme/gadgets";

/** Amounts that can be told apart, one set per repository. */
const COSTS = {
  [LED]: {
    pr: 11.0137,
    push: 2.0237,
    remote: 3.0337,
    knowledge: 4.0437,
    extension: 0.7137,
    estimateLow: 12.0137,
    estimateHigh: 13.0137,
    spent: 14.0137,
    estimate: 15.0137,
    logged: 16.0137,
  },
  [OTHER]: {
    pr: 31.0561,
    push: 32.0561,
    remote: 33.0561,
    knowledge: 34.0561,
    extension: 0.7561,
    estimateLow: 35.0561,
    estimateHigh: 36.0561,
    spent: 37.0561,
    estimate: 38.0561,
    logged: 39.0561,
  },
};

/** How an amount reads on a page (`$11.01`) and in data (`11.0137`). */
const written = (amount: number) => [
  `$${amount.toFixed(2)}`,
  amount.toFixed(4),
];

/** `OTHER`'s amounts and every total that has one of them in it. */
const OTHER_MARKS = [
  ...Object.values(COSTS[OTHER]).flatMap(written),
  // Its reviews alone, then with its knowledge build.
  "$96.17",
  "96.168",
  "$130.22",
  "130.224",
  "$150.34",
  "150.339",
];
const LED_TOTAL = "$20.11";

const PR = 7;
const slug = (repo: string) => repo.split("/")[1]!;
const title = (repo: string) => `Off by one in ${slug(repo)}`;

/** One review of each kind, a knowledge build, a running job and a finding. */
function seed(repo: keyof typeof COSTS): string[] {
  const name = slug(repo);
  const cost = COSTS[repo];
  const known = (amount: number) => ({
    cost: amount,
    cost_status: "known" as const,
    findings_count: 1,
  });
  const job = (
    id: string,
    type: string,
    args: unknown,
    status: "done" | "running",
    prNumber?: number,
  ) => {
    insertJob({ id, type, repo, args, prNumber });
    setJobStatus(id, status);
    appendLog(
      id,
      "info",
      `AI total · calls=3 · input=100 tokens · output=50 tokens · cost=${cost.logged.toFixed(4)}`,
    );
    return id;
  };

  const prJob = job(
    `pr-${name}`,
    "review",
    { estimate: { usd: [cost.estimateLow, cost.estimateHigh] } },
    "done",
    PR,
  );
  insertReview({
    id: `rev-pr-${name}`,
    repo,
    prNumber: PR,
    jobId: prJob,
    headSha: "abc1234",
    baseSha: "def5678",
    scope: "full",
    model: "config/high",
  });
  setReviewStatus(`rev-pr-${name}`, "posted", known(cost.pr));
  getAppDb()
    .prepare(
      `INSERT INTO extension_results (id, review_id, name, status, data_json, usage_json, cost, created_at) VALUES (?, ?, 'lint', 'ok', '{"media":[],"metrics":[]}', ?, ?, ?)`,
    )
    .run(
      `ext-${name}`,
      `rev-pr-${name}`,
      JSON.stringify({ costUsd: cost.extension }),
      cost.extension,
      new Date().toISOString(),
    );
  insertFinding({
    id: `finding-${name}`,
    reviewId: `rev-pr-${name}`,
    severity: "P1",
    title: title(repo),
    bodyMd: "The loop reads one past the end.",
  });

  const pushJob = job(`push-${name}`, "review", {}, "done");
  insertPushReview({
    id: `rev-push-${name}`,
    subjectId: `subject-push-${name}`,
    repo,
    branch: "main",
    jobId: pushJob,
    beforeSha: "def5678",
    afterSha: "abc1234",
    model: "config/high",
  });
  setReviewStatus(`rev-push-${name}`, "posted", known(cost.push));

  const remoteJob = job(`remote-${name}`, "review", {}, "done");
  const subject = getOrCreateRemoteSubject(repo, "topic", "token-1");
  insertRemoteReview({
    id: `rev-remote-${name}`,
    subjectId: subject.id,
    repo,
    branch: "topic",
    tokenId: "token-1",
    tokenName: "laptop",
    jobId: remoteJob,
    scope: "full",
    model: "config/high",
  });
  setReviewStatus(`rev-remote-${name}`, "posted", known(cost.remote));

  const initJob = job(`init-${name}`, "init", {}, "done");
  insertAiCost({
    repo,
    jobId: initJob,
    kind: "knowledge",
    job: "init",
    tokensIn: 100,
    tokensOut: 50,
    costUsd: cost.knowledge,
    source: "server",
  });
  const running = job(
    `sync-${name}`,
    "remake",
    { spent: cost.spent, estimate: cost.estimate },
    "running",
  );
  return [prJob, pushJob, remoteJob, initJob, running];
}

/** `lee` leads the team of `LED` and is a member of the team of `OTHER`. */
function addPeople(): void {
  const db = getAppDb();
  const now = new Date().toISOString();
  const addUser = (login: string) =>
    (
      db
        .prepare(
          `INSERT INTO users (github_login, is_admin, created_at) VALUES (?, 0, ?) RETURNING id`,
        )
        .get(login, now) as { id: number }
    ).id;
  addUser("mia");
  const lee = addUser("lee");
  for (const [name, repo, role] of [
    ["core", LED, "lead"],
    ["tools", OTHER, "member"],
  ]) {
    const team = db
      .prepare(
        `INSERT INTO teams (name, created_at) VALUES (?, ?) RETURNING id`,
      )
      .get(name!, now) as { id: number };
    db.prepare(
      `INSERT INTO team_repos (team, kind, value) VALUES (?, 'one', ?)`,
    ).run(team.id, repo!);
    db.prepare(
      `INSERT INTO team_sources (team, kind, value, role) VALUES (?, 'user', ?, ?)`,
    ).run(team.id, String(lee), role!);
  }
}

type Who = "admin" | "member" | "lead";
type Answer = { status: number; type: string; text: string };
type Server = {
  get: (who: Who, path: string) => Promise<Answer>;
  /** Every GET path a signed in user can ask, with the seeded ids. */
  paths: string[];
};

/** Reads a body, and stops on a stream that stays open. */
async function read(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  for (;;) {
    let timer: NodeJS.Timeout | undefined;
    const idle = new Promise<undefined>((done) => {
      timer = setTimeout(done, 500, undefined);
    });
    const chunk = await Promise.race([reader.read(), idle]);
    clearTimeout(timer);
    if (!chunk || chunk.done) break;
    body += decoder.decode(chunk.value, { stream: true });
  }
  await reader.cancel().catch(() => {});
  return body;
}

/** Ids of the seeded rows of a table: the team `lee` leads and the one they
 * are a member of, or the two people. */
const ids = (table: "teams" | "users"): string[] =>
  (
    getAppDb().prepare(`SELECT id FROM ${table} ORDER BY id`).all() as {
      id: number;
    }[]
  ).map((found) => String(found.id));

function allPaths(jobs: string[]): string[] {
  const values: Record<string, string[]> = {
    ":job": jobs,
    ":pr": [String(PR)],
    ":section": ["account", "github", "danger"],
    ":finding": Object.keys(COSTS).map(
      (repo) => `finding-${slug(repo as string)}`,
    ),
    ":token": ["token-1"],
    ":extension": ["lint"],
    ":team": ids("teams"),
    ":user": ids("users"),
  };
  const paths: string[] = [];
  for (const rule of ROUTES) {
    if (rule.method !== "GET" || rule.token) continue;
    let found = rule.path.includes(":owner/:name")
      ? Object.keys(COSTS).map((repo) =>
          rule.path.replace(":owner/:name", repo),
        )
      : [rule.path];
    for (const [param, options] of Object.entries(values)) {
      found = found.flatMap((path) =>
        path.includes(param)
          ? options.map((option) => path.replace(param, option))
          : [path],
      );
    }
    for (const path of found) {
      assert.ok(!path.includes("/:"), `no value for a parameter of ${path}`);
    }
    paths.push(...found);
  }
  // The same pages with what their links add.
  paths.push(
    "/?status=reviewing",
    "/?q=acme",
    "/activity?state=running",
    "/activity?state=done",
    "/api/activity?state=done",
    "/api/search?q=acme",
    "/api/search?q=usage",
    `/api/jobs?repo=${OTHER}`,
    ...["7d", "90d"].flatMap((range) => [
      `/usage?range=${range}`,
      `/api/analytics?range=${range}`,
    ]),
    `/usage?repo=${OTHER}`,
    `/usage/export.csv?repo=${OTHER}`,
    `/api/analytics?repo=${OTHER}`,
  );
  return paths;
}

/** A dashboard with a license holding `modules`, or none at all. */
async function withServer(
  modules: string[] | undefined,
  fn: (server: Server) => Promise<void>,
): Promise<void> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    Response.json({ message: "Not Found" }, { status: 404 })) as typeof fetch;
  try {
    await withIsolatedHome(async () => {
      await openAppDb();
      try {
        await writeUserConfig({ auth: "gh", ai: "none" });
        for (const repo of [LED, OTHER]) activateRepo(repo, 9);
        const signer = makeTestSigner();
        const app = createApp({
          password: PASSWORD,
          licenseKeys: signer.keys,
          sees: () => true,
        });
        const call = (path: string, init: RequestInit) =>
          app.fetch(new Request(`http://localhost${path}`, init));
        const post = (path: string, body: unknown, token?: string) =>
          call(path, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-requested-with": "co-maintainer",
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify(body),
          });
        const login = await post("/api/login", { password: PASSWORD });
        const admin = (await login.json()).token as string;
        if (modules) {
          const now = Date.now();
          const loaded = await post(
            "/api/license",
            {
              text: signer.sign({
                install_id: readInstallId(getAppDb()),
                modules,
                issued_at: iso(now - DAY),
                not_before: iso(now - DAY),
                expires_at: iso(now + 200 * DAY),
              }),
            },
            admin,
          );
          assert.equal(loaded.status, 200, await loaded.text());
        }
        addPeople();
        const jobs = [...seed(LED), ...seed(OTHER)];
        const tokens: Record<Who, string> = {
          admin,
          member: (await createSession("mia")).token,
          lead: (await createSession("lee")).token,
        };
        await fn({
          paths: allPaths(jobs),
          get: async (who, path) => {
            const response = await call(path, {
              headers: { authorization: `Bearer ${tokens[who]}` },
            });
            return {
              status: response.status,
              type: response.headers.get("content-type") ?? "",
              text: await read(response),
            };
          },
        });
      } finally {
        await closeAppDb();
      }
    });
  } finally {
    globalThis.fetch = realFetch;
  }
}

const marksIn = (text: string, marks: string[]) =>
  marks.filter((mark) => text.includes(mark));

/** Cost fields with a figure other than zero in a JSON value, strings holding JSON included
 * (a job's `args`). */
function costFields(value: unknown, at = ""): string[] {
  if (typeof value === "string") {
    if (/^\s*[[{]/.test(value)) {
      try {
        return costFields(JSON.parse(value), at);
      } catch {
        // Not JSON after all.
      }
    }
    return /\$\d|cost=\d/.test(value) ? [`${at}: ${value}`] : [];
  }
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const path = `${at}.${key}`;
    if (/cost|usd|spent/i.test(key)) {
      const figure =
        typeof child === "number"
          ? child !== 0
          : typeof child === "string" && /^\W*\d/.test(child);
      if (figure) return [`${path}: ${child}`];
    }
    return costFields(child, path);
  });
}

/** Every cost a response carries. */
function costsIn(answer: Answer): string[] {
  const found = marksIn(answer.text, [
    ...[LED, OTHER].flatMap((repo) =>
      Object.values(COSTS[repo as keyof typeof COSTS]).flatMap(written),
    ),
    LED_TOTAL,
  ]);
  if (answer.type.includes("json")) {
    found.push(...costFields(JSON.parse(answer.text)));
  } else if (answer.type.includes("html")) {
    found.push(...amounts(answer.text));
  } else if (answer.type.includes("event-stream")) {
    for (const [, data] of answer.text.matchAll(/^data: (.*)$/gm)) {
      found.push(...costFields(JSON.parse(data!)));
    }
  }
  return found;
}

const USAGE_LINK = /href="\/usage["?]/;

/** The row of a repository in the Repositories table. */
function row(page: string, repo: string): string {
  const found = [...page.matchAll(/<tr\b[\s\S]*?<\/tr>/g)]
    .map(([html]) => html)
    .find((html) => html.includes(`href="/repos/${repo}"`));
  assert.ok(found, `a row for ${repo}`);
  return found;
}

/** The HTML without scripts and styles. */
const visible = (html: string) =>
  html.replace(/<(script|style)\b[\s\S]*?<\/\1>/g, "");

const amounts = (html: string): string[] =>
  visible(html).match(/\$\d+(\.\d+)?/g) ?? [];

test("cost.view is a permission an Admin and a Team lead hold, a Member does not", async () => {
  assert.ok(PERMISSIONS.some((p) => (p.name as string) === "cost.view"));
  const expected = ["See AI costs", "all", "own team's repositories", "no"];
  const cells = (html: string) =>
    [...html.matchAll(/<tr\b[\s\S]*?<\/tr>/g)]
      .map(([tr]) =>
        [...tr.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/g)].map(([, cell]) =>
          cell!
            .replace(/<[^>]*>/g, "")
            .replaceAll("&#39;", "'")
            .replaceAll("&#x27;", "'")
            .trim(),
        ),
      )
      .find((found) => found[0] === expected[0]);
  await withServer(["rbac"], async ({ get }) => {
    const page = await get("member", "/settings/roles");
    assert.deepEqual(cells(page.text), expected, "the Roles page");
  });
  const docs = new URL("../../docs/docs/", import.meta.url);
  const rows = readdirSync(docs)
    .filter((file) => file.endsWith(".html"))
    .map((file) => cells(readFileSync(new URL(file, docs), "utf8")))
    .filter((found) => found !== undefined);
  assert.deepEqual(rows, [expected], "the role table in the docs");
});

test("a Member gets no cost from any page or API", async () => {
  await withServer(["rbac"], async ({ get, paths }) => {
    const leaks: string[] = [];
    for (const path of paths) {
      const answer = await get("member", path);
      assert.ok(answer.status < 500, `${path}: ${answer.status}`);
      const found = costsIn(answer);
      if (found.length) leaks.push(`${path} → ${found.join(", ")}`);
    }
    assert.deepEqual(leaks, []);
  });
});

test("a Member still reads the reviews and findings", async () => {
  await withServer(["rbac"], async ({ get }) => {
    for (const [path, shown] of [
      [`/repos/${LED}/pulls/${PR}`, title(LED)],
      [`/repos/${OTHER}/pulls/${PR}`, title(OTHER)],
      ["/findings", title(LED)],
      [`/api/repos/${LED}/pulls/${PR}`, title(LED)],
      [`/activity/pr-${slug(LED)}`, LED],
      [`/repos/${LED}/pushes`, "abc1234"],
    ]) {
      const answer = await get("member", path!);
      assert.equal(answer.status, 200, path);
      assert.ok(answer.text.includes(shown!), `${path} shows ${shown}`);
    }
  });
});

test("Usage, its CSV and analytics are refused to a Member, who has no link to them", async () => {
  await withServer(["rbac"], async ({ get }) => {
    for (const path of ["/usage", "/usage/export.csv", "/analytics"]) {
      const answer = await get("member", path);
      assert.equal(answer.status, 403, path);
      assert.ok(answer.text.includes(REFUSAL), `${path} says why`);
    }
    const api = await get("member", "/api/analytics");
    assert.equal(api.status, 403, api.text);
    assert.equal(JSON.parse(api.text).error.message, REFUSAL);
    for (const path of ["/", "/activity", `/repos/${LED}`]) {
      const page = await get("member", path);
      assert.equal(page.status, 200, path);
      assert.doesNotMatch(page.text, USAGE_LINK, path);
    }
    const search = await get("member", "/api/search?q=usage");
    assert.ok(!search.text.includes('"/usage'), search.text);
    for (const who of ["lead", "admin"] as const) {
      assert.match((await get(who, "/")).text, USAGE_LINK, who);
    }
  });
});

test("a Team lead gets no cost of a repository outside the teams they lead", async () => {
  await withServer(["rbac"], async ({ get, paths }) => {
    const leaks: string[] = [];
    for (const path of paths) {
      const answer = await get("lead", path);
      assert.ok(answer.status < 500, `${path}: ${answer.status}`);
      const found = marksIn(answer.text, OTHER_MARKS);
      if (found.length) leaks.push(`${path} → ${found.join(", ")}`);
    }
    assert.deepEqual(leaks, []);
    // What belongs to that repository alone shows no amount at all.
    const own = paths.filter(
      (path) =>
        /^(\/api)?\/repos\/acme\/gadgets/.test(path) ||
        /^(\/api)?\/(activity|jobs)\/[a-z]+-gadgets/.test(path),
    );
    assert.ok(own.length > 10);
    for (const path of own) {
      const answer = await get("lead", path);
      assert.deepEqual(costsIn(answer), [], path);
    }
    const pr = await get("lead", `/repos/${OTHER}/pulls/${PR}`);
    assert.equal(pr.status, 200);
    assert.ok(pr.text.includes(title(OTHER)), "the review is still shown");
  });
});

test("a Team lead sees the costs of the led repository, and totals of it alone", async () => {
  await withServer(["rbac"], async ({ get }) => {
    const cost = COSTS[LED];
    for (const [path, amount] of [
      [`/repos/${LED}/pulls/${PR}`, `$${cost.pr.toFixed(2)}`],
      [`/repos/${LED}/pushes`, `$${cost.push.toFixed(2)}`],
      [`/repos/${LED}/remote`, `$${cost.remote.toFixed(2)}`],
      [`/activity/pr-${slug(LED)}`, `$${cost.pr.toFixed(2)}`],
      [`/activity/init-${slug(LED)}`, `$${cost.knowledge.toFixed(2)}`],
      [`/api/repos/${LED}/pulls/${PR}`, cost.pr.toFixed(4)],
      [`/api/jobs/init-${slug(LED)}`, cost.logged.toFixed(4)],
      ["/usage", LED_TOTAL],
      ["/usage/export.csv", cost.pr.toFixed(4)],
    ]) {
      const answer = await get("lead", path!);
      assert.equal(answer.status, 200, path);
      assert.ok(answer.text.includes(amount!), `${path} shows ${amount}`);
    }

    // Home may or may not show a cost to a Team lead. What it shows is the
    // led repository's.
    const asAdmin = (await get("admin", "/")).text;
    const allowed = amounts(row(asAdmin, LED));
    assert.notDeepEqual(allowed, []);
    for (const amount of amounts((await get("lead", "/")).text)) {
      assert.ok(allowed.includes(amount), `home shows ${amount}`);
    }

    const stats = JSON.parse((await get("lead", "/api/analytics")).text);
    assert.equal(stats.totals.cost.toFixed(4), "20.1148");

    const csv = (await get("lead", "/usage/export.csv")).text.trim();
    const [header, ...lines] = csv.split("\r\n");
    const at = header!.split(",").indexOf("cost_usd");
    const sum = lines.reduce(
      (total, line) => total + Number(line.split(",")[at]),
      0,
    );
    assert.equal(sum.toFixed(4), "20.1148");
  });
});

test("an Admin sees every cost", async () => {
  await withServer(["rbac"], async ({ get }) => {
    for (const [path, amount] of [
      [`/repos/${OTHER}/pulls/${PR}`, `$${COSTS[OTHER].pr.toFixed(2)}`],
      [`/repos/${OTHER}/pushes`, `$${COSTS[OTHER].push.toFixed(2)}`],
      [`/repos/${LED}/remote`, `$${COSTS[LED].remote.toFixed(2)}`],
      [
        `/activity/init-${slug(OTHER)}`,
        `$${COSTS[OTHER].knowledge.toFixed(2)}`,
      ],
      ["/usage", "$150.34"],
      ["/usage/export.csv", COSTS[OTHER].pr.toFixed(4)],
    ]) {
      const answer = await get("admin", path!);
      assert.equal(answer.status, 200, path);
      assert.ok(answer.text.includes(amount!), `${path} shows ${amount}`);
    }
    const stats = JSON.parse((await get("admin", "/api/analytics")).text);
    assert.equal(stats.totals.cost.toFixed(4), "150.3392");
  });
});

test("without the rbac module an admin sees the costs and a Member is turned away", async () => {
  for (const modules of [undefined, ["sso"]]) {
    await withServer(modules, async ({ get }) => {
      // A server has users only after `rbac`, which made the password user,
      // the row with no GitHub account, an admin.
      getAppDb()
        .prepare(`INSERT INTO users (is_admin, created_at) VALUES (1, ?)`)
        .run(new Date().toISOString());
      for (const [path, amount] of [
        [`/repos/${OTHER}/pulls/${PR}`, `$${COSTS[OTHER].pr.toFixed(2)}`],
        [`/api/repos/${OTHER}/pulls/${PR}`, COSTS[OTHER].pr.toFixed(4)],
        ["/usage", "$150.34"],
        ["/usage/export.csv", COSTS[OTHER].pr.toFixed(4)],
      ]) {
        const answer = await get("admin", path!);
        assert.equal(answer.status, 200, path);
        assert.ok(answer.text.includes(amount!), `${path} shows ${amount}`);
      }
      assert.match((await get("admin", "/")).text, USAGE_LINK);
      assert.equal((await get("member", "/usage")).status, 303);
    });
  }
});
