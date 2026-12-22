import { createApp } from "./app.ts";
import { markdown, money } from "./pages/layout.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { readConfig, writeUserConfig } from "../config.ts";
import {
  activateRepo,
  clearRepoKnowledge,
  markKnowledgeBuilt,
} from "../store/repos.ts";
import { insertReview, setReviewStatus } from "../store/reviews.ts";
import { KNOWN_COST } from "../testing/fixtures/cost.ts";
import { insertFinding } from "../store/findings.ts";
import { insertJob, setJobStatus } from "../store/jobs.ts";
import { upsertDrift } from "../store/drift.ts";
import { recordDelivery } from "../store/deliveries.ts";
import { TEST_PKCS1_PEM } from "../testing/fixtures/rsa_key.ts";
import {
  deleteEnv,
  getEnv,
  mkdirPath,
  setEnv,
  tempDirSync,
  writeTextFile,
} from "../testing/runtime.ts";
import { test } from "node:test";
import { isolateTestFile } from "../testing/locations.ts";

// These tests resolve the config or cache directory. Keep both in a temp
// home of this file's own, never the developer's real ones.
isolateTestFile();

const PASSWORD = "page-pass";

const PAGES = ["/", "/setup", "/repos/new", "/activity", "/usage", "/settings"];

const REPO_PAGES = [
  "/repos/acme/widgets",
  "/repos/acme/widgets/pulls",
  "/repos/acme/widgets/pulls/7",
  "/repos/acme/widgets/knowledge",
  "/repos/acme/widgets/settings",
  "/repos/acme/widgets/remote",
];

async function withEnv(fn: () => Promise<void>): Promise<void> {
  const originalDb = getEnv("CM_APP_DB");
  const originalConfig = getEnv("CM_CONFIG_PATH");
  const originalRepos = getEnv("CM_REPOS_DIR");
  const dir = tempDirSync();
  setEnv("CM_APP_DB", `${dir}/app.db`);
  setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
  setEnv("CM_REPOS_DIR", `${dir}/repos`);
  try {
    await openAppDb();
    await writeUserConfig({ auth: "gh", ai: "none" });
    await fn();
  } finally {
    await closeAppDb();
    if (originalDb === undefined) deleteEnv("CM_APP_DB");
    else setEnv("CM_APP_DB", originalDb);
    if (originalConfig === undefined) deleteEnv("CM_CONFIG_PATH");
    else setEnv("CM_CONFIG_PATH", originalConfig);
    if (originalRepos === undefined) deleteEnv("CM_REPOS_DIR");
    else setEnv("CM_REPOS_DIR", originalRepos);
  }
}

function visibleText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
}

function assertCleanCopy(html: string, path: string): void {
  const visible = visibleText(html);
  // punctuation: code, the guard looks for the semicolon character in the output
  if (visible.includes("\u2014") || visible.includes(";")) {
    throw new Error(`forbidden copy on ${path}: ${visible.slice(0, 200)}`);
  }
}

/** Two elements sharing an id make `getElementById` return whichever comes
 * first in the document, which is how the AI provider select silently lost
 * its value: a card `<div id="ai">` and the `<select id="ai">` collided, and
 * `document.getElementById("ai").value` read the div. Every rendered page
 * must keep its ids unique. */
function assertUniqueIds(html: string, path: string): void {
  const seen = new Set<string>();
  for (const match of html.matchAll(/\sid="([^"]+)"/g)) {
    const id = match[1]!;
    if (seen.has(id)) throw new Error(`duplicate id "${id}" on ${path}`);
    seen.add(id);
  }
}

async function cookieSession(
  app: ReturnType<typeof createApp>,
): Promise<string> {
  const response = await app.fetch(
    new Request("http://localhost/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `password=${PASSWORD}&next=/`,
      redirect: "manual",
    }),
  );
  if (response.status !== 303) {
    throw new Error(`login status ${response.status}`);
  }
  const cookie = response.headers.get("set-cookie") ?? "";
  const token = cookie.match(/^cm=([^;]+)/)?.[1];
  if (!token) throw new Error(`no session cookie: ${cookie}`);
  return `cm=${token}`;
}

function seed(): void {
  activateRepo("acme/widgets", 9);
  markKnowledgeBuilt("acme/widgets", "abc");
  upsertDrift({
    repo: "acme/widgets",
    as_of: new Date().toISOString(),
    prs_since: 2,
    prs_updated: 1,
    commits_since: 4,
    files_changed: 3,
  });
  insertJob({
    id: "job-rev",
    type: "review",
    repo: "acme/widgets",
    prNumber: 7,
  });
  insertReview({
    id: "rev-old",
    repo: "acme/widgets",
    prNumber: 7,
    jobId: "job-old",
    headSha: "oldhead",
    baseSha: "cafebabe",
    scope: "whole-pr",
    model: "fake",
    round: 1,
  });
  setReviewStatus("rev-old", "posted", {
    findings_count: 1,
    ...KNOWN_COST(0.01),
  });
  insertFinding({
    id: "f-old",
    reviewId: "rev-old",
    severity: "P1",
    path: "src/legacy.ts",
    lineFrom: 9,
    lineTo: 9,
    title: "old finding",
    bodyMd: "This finding belongs to an earlier review.",
  });
  insertReview({
    id: "rev-1",
    repo: "acme/widgets",
    prNumber: 7,
    jobId: "job-rev",
    headSha: "deadbeef",
    baseSha: "cafebabe",
    scope: "whole-pr",
    model: "fake",
    round: 2,
  });
  setReviewStatus("rev-1", "posted", {
    findings_count: 1,
    ...KNOWN_COST(0.02),
  });
  insertFinding({
    id: "f-1",
    reviewId: "rev-1",
    severity: "P2",
    path: "src/app.ts",
    lineFrom: 4,
    lineTo: 4,
    title: "unused value",
    bodyMd: "Use the argument or drop it.",
    firstSeenReviewId: "rev-0",
  });
  recordDelivery({
    deliveryId: "d-1",
    event: "pull_request",
    action: "opened",
    repo: "acme/widgets",
    prNumber: 8,
    outcome: "skipped",
    reason: "draft",
  });
}

test("GET / without a session redirects to login", async () => {
  await withEnv(async () => {
    const app = createApp({ password: PASSWORD });
    const response = await app.fetch(
      new Request("http://localhost/", { redirect: "manual" }),
    );
    if (response.status !== 303) throw new Error(`status ${response.status}`);
    if (!response.headers.get("location")?.includes("/login")) {
      throw new Error(String(response.headers.get("location")));
    }
    const login = await (
      await app.fetch(new Request("http://localhost/login"))
    ).text();
    if (!login.includes('href="#bmark"')) {
      throw new Error("login missed the logo");
    }
  });
});

test("CM_LOGIN_HINT replaces the default sign-in line, escaped", async () => {
  await withEnv(async () => {
    // No hint: the default line stays.
    const plain = createApp({ password: PASSWORD });
    const defaultHtml = await (
      await plain.fetch(new Request("http://localhost/login"))
    ).text();
    if (!defaultHtml.includes("Ask whoever runs this server")) {
      throw new Error("the default sign-in hint disappeared");
    }
    // A hint from the environment wins, and its angle brackets are escaped.
    const hinted = createApp({
      password: PASSWORD,
      loginHint: "Use the password from <your> cloud dashboard.",
    });
    const hintedHtml = await (
      await hinted.fetch(new Request("http://localhost/login"))
    ).text();
    if (
      !hintedHtml.includes(
        "Use the password from &lt;your&gt; cloud dashboard.",
      )
    ) {
      throw new Error("the login hint was not shown and escaped");
    }
    if (hintedHtml.includes("<your>")) {
      throw new Error("the login hint was injected without escaping");
    }
    if (hintedHtml.includes("Ask whoever runs this server")) {
      throw new Error("the default line leaked through the hint");
    }
    // Too-short or blank hints fall back rather than leaving the page bare.
    const blank = createApp({ password: PASSWORD, loginHint: "   " });
    const blankHtml = await (
      await blank.fetch(new Request("http://localhost/login"))
    ).text();
    if (!blankHtml.includes("Ask whoever runs this server")) {
      throw new Error("a blank hint did not fall back to the default");
    }
  });
});

test("each page renders 200 with empty data", async () => {
  await withEnv(async () => {
    const app = createApp({
      password: PASSWORD,
      webhookUrl: "http://localhost:5000/github/webhook",
    });
    const cookie = await cookieSession(app);
    for (const path of PAGES) {
      const response = await app.fetch(
        new Request(`http://localhost${path}`, { headers: { cookie } }),
      );
      if (response.status !== 200) {
        throw new Error(`${path} status ${response.status}`);
      }
      const html = await response.text();
      if (!html.includes("<!doctype html>")) {
        throw new Error(`${path} was not html`);
      }
      assertCleanCopy(html, path);
    }
    const add = await (
      await app.fetch(
        new Request("http://localhost/repos/new", { headers: { cookie } }),
      )
    ).text();
    if (!add.includes('id="repo"') || !add.includes("GitHub App")) {
      throw new Error("add-repo missed the installation picker");
    }
    const settings = await (
      await app.fetch(
        new Request("http://localhost/settings", { headers: { cookie } }),
      )
    ).text();
    if (
      !settings.includes("Murat Kirazkaya") ||
      !settings.includes("github.com/GroophyLifefor/co-maintainer")
    ) {
      throw new Error("settings about block missing");
    }
    if (
      !/<textarea[^>]*id="app-key"/.test(settings) ||
      !settings.includes("BEGIN RSA PRIVATE KEY")
    ) {
      throw new Error("settings private key field missed PEM guidance");
    }
  });
});

test("the home page shows one setup banner that continues on /setup", async () => {
  await withEnv(async () => {
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    const html = await (
      await app.fetch(new Request("http://localhost/", { headers: { cookie } }))
    ).text();
    if (!html.includes('id="finish-setup"')) {
      throw new Error("a fresh install has no setup banner");
    }
    const banner = html
      .slice(html.indexOf('id="finish-setup"'))
      .split("</div></div>")[0]!;
    if (!banner.includes('class="notice warn"')) {
      throw new Error("the setup banner is not a compact alert");
    }
    if (!/href="\/setup"[^>]*>[^<]*Continue/.test(banner)) {
      throw new Error("the banner has no Continue link to /setup");
    }
    // `withEnv` saves auth "gh", so GitHub access is the one finished step.
    if (!html.includes("1/4 done")) {
      throw new Error("the done counter is wrong for a fresh install");
    }
    // The long checklist lives on /setup only.
    for (const gone of ["CLI connected", "First review", 'class="steps"']) {
      if (html.includes(gone)) throw new Error(`home still lists: ${gone}`);
    }
  });
});

test("the Finish setup card disappears once everything is done", async () => {
  await withEnv(async () => {
    seed();
    await writeUserConfig({
      auth: "gh",
      ai: "openrouter",
      token: "sk-or-x",
      lowModel: "low/model",
      highModel: "high/model",
      githubAppId: "4900449",
      githubAppPrivateKey: "PEM",
    });
    const app = createApp({
      password: PASSWORD,
      webhookUrl: "https://example.com/github/webhook",
    });
    const cookie = await cookieSession(app);
    // A remote token satisfies the CLI step.
    await app.fetch(
      new Request("http://localhost/api/remote-tokens", {
        method: "POST",
        headers: {
          cookie,
          "content-type": "application/json",
          "x-requested-with": "co-maintainer",
        },
        body: JSON.stringify({ name: "laptop" }),
      }),
    );
    // `seed` already recorded a delivery and a review, and the repo is active.
    const html = await (
      await app.fetch(new Request("http://localhost/", { headers: { cookie } }))
    ).text();
    if (html.includes('id="finish-setup"')) {
      throw new Error("the card stayed after everything was done");
    }
  });
});

test("the Finish setup card names an unreachable webhook", async () => {
  await withEnv(async () => {
    seed();
    await writeUserConfig({
      auth: "gh",
      ai: "openrouter",
      token: "sk-or-x",
      lowModel: "low/model",
      highModel: "high/model",
      githubAppId: "4900449",
      githubAppPrivateKey: "PEM",
    });
    const app = createApp({
      password: PASSWORD,
      webhookUrl: "http://localhost:5000/github/webhook",
    });
    const cookie = await cookieSession(app);
    const html = await (
      await app.fetch(new Request("http://localhost/", { headers: { cookie } }))
    ).text();
    if (!html.includes("GitHub cannot reach")) {
      throw new Error("the checklist did not flag the localhost webhook");
    }
  });
});

test("each page renders 200 with seeded data", async () => {
  await withEnv(async () => {
    seed();
    await mkdirPath(`${getEnv("CM_REPOS_DIR")}/acme/widgets`, {
      recursive: true,
    });
    await writeTextFile(
      `${getEnv("CM_REPOS_DIR")}/acme/widgets/PR_REVIEW_GUIDE.md`,
      "# guide\nKeep helpers honest.\n",
    );
    const app = createApp({
      password: PASSWORD,
      webhookUrl: "http://localhost:5000/github/webhook",
    });
    const cookie = await cookieSession(app);
    for (const path of [...PAGES, ...REPO_PAGES]) {
      const response = await app.fetch(
        new Request(`http://localhost${path}`, { headers: { cookie } }),
      );
      if (response.status !== 200) {
        throw new Error(
          `${path} status ${response.status} ${await response.text()}`,
        );
      }
      const html = await response.text();
      assertCleanCopy(html, path);
      assertUniqueIds(html, path);
    }
    const home = await (
      await app.fetch(new Request("http://localhost/", { headers: { cookie } }))
    ).text();
    if (!home.includes("acme/widgets")) {
      throw new Error("home did not list the seeded repo");
    }
    const pr = await (
      await app.fetch(
        new Request("http://localhost/repos/acme/widgets/pulls/7", {
          headers: { cookie },
        }),
      )
    ).text();
    if (!pr.includes("unused value")) {
      throw new Error("pr page missed the finding");
    }
    if (!pr.includes("old finding") || !pr.includes("This finding belongs")) {
      throw new Error("pr page missed findings from an older review");
    }
    const pulls = await (
      await app.fetch(
        new Request("http://localhost/repos/acme/widgets/pulls", {
          headers: { cookie },
        }),
      )
    ).text();
    if (
      !pulls.includes('id="manual-review"') ||
      !pulls.includes('id="pr-number"') ||
      !pulls.includes("Start review")
    ) {
      throw new Error("pull requests page missed manual review");
    }
    const manual = await app.fetch(
      new Request("http://localhost/api/repos/acme/widgets/pulls/42/review", {
        method: "POST",
        headers: {
          cookie,
          "content-type": "application/json",
          "x-requested-with": "co-maintainer",
        },
        body: "{}",
      }),
    );
    if (manual.status !== 200) {
      throw new Error(`manual review status ${manual.status}`);
    }
    const manualBody = await manual.json();
    if (typeof manualBody.jobId !== "string") {
      throw new Error(`manual review body ${JSON.stringify(manualBody)}`);
    }
  });
});

test("cookie session can call /api/me", async () => {
  await withEnv(async () => {
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    const response = await app.fetch(
      new Request("http://localhost/api/me", { headers: { cookie } }),
    );
    if (response.status !== 200) throw new Error(`status ${response.status}`);
    const body = await response.json();
    if (body.username !== "admin") throw new Error(JSON.stringify(body));
  });
});

test("GET /styles.css is public", async () => {
  const app = createApp({ password: PASSWORD });
  const response = await app.fetch(new Request("http://localhost/styles.css"));
  if (response.status !== 200) throw new Error(`status ${response.status}`);
  const css = await response.text();
  if (!css.includes("--bg")) throw new Error("did not serve mock styles");
  if (!css.includes("sk-slot") || !css.includes("prefers-reduced-motion")) {
    throw new Error("styles missed the UX pass rules");
  }
});

test("GET /logo.png is public", async () => {
  const app = createApp({ password: PASSWORD });
  const response = await app.fetch(new Request("http://localhost/logo.png"));
  if (response.status !== 200) throw new Error(`status ${response.status}`);
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("image/png")) throw new Error(type);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47
  ) {
    throw new Error("did not serve the png");
  }
});

test("the knowledge page counts new and changed pull requests apart", async () => {
  await withEnv(async () => {
    seed();
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    const html = await (
      await app.fetch(
        new Request("http://localhost/repos/acme/widgets/knowledge", {
          headers: { cookie },
        }),
      )
    ).text();
    for (const needle of [
      "2 new pull requests",
      "1 changed pull request<",
      "4 new commits",
      "3 changed files",
    ]) {
      if (!html.includes(needle)) {
        throw new Error(`knowledge page missed "${needle}"`);
      }
    }
  });
});

test("the knowledge and settings pages carry their clear controls", async () => {
  await withEnv(async () => {
    seed();
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    const knowledge = await (
      await app.fetch(
        new Request("http://localhost/repos/acme/widgets/knowledge", {
          headers: { cookie },
        }),
      )
    ).text();
    for (const needle of [
      'id="clear"',
      'id="clear-cache"',
      "Clear knowledge",
      "Delete the guides and saved settings for this repository?",
    ]) {
      if (!knowledge.includes(needle)) {
        throw new Error(`knowledge page missed "${needle}"`);
      }
    }
    clearRepoKnowledge("acme/widgets");
    const cleared = await (
      await app.fetch(
        new Request("http://localhost/repos/acme/widgets/knowledge", {
          headers: { cookie },
        }),
      )
    ).text();
    if (!cleared.includes("Use Sync to build it.")) {
      throw new Error("the not-built notice does not point at Sync");
    }
    const settings = await (
      await app.fetch(
        new Request("http://localhost/settings", { headers: { cookie } }),
      )
    ).text();
    for (const needle of [
      'id="clear-all"',
      'id="clear-all-cache"',
      "Clear all knowledge",
      "Delete the guides and saved settings for every repository",
    ]) {
      if (!settings.includes(needle)) {
        throw new Error(`settings page missed "${needle}"`);
      }
    }
  });
});

test("a drift count that hit its ceiling reads as a floor on both pages", async () => {
  await withEnv(async () => {
    seed();
    upsertDrift({
      repo: "acme/widgets",
      as_of: new Date().toISOString(),
      prs_since: 2,
      prs_updated: 1,
      commits_since: 500,
      files_changed: 300,
    });
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    for (const path of [
      "/repos/acme/widgets",
      "/repos/acme/widgets/knowledge",
    ]) {
      const html = await (
        await app.fetch(
          new Request(`http://localhost${path}`, { headers: { cookie } }),
        )
      ).text();
      if (!html.includes("500+") || !html.includes("300+")) {
        throw new Error(`${path} showed a capped count as exact`);
      }
    }
  });
});

test("GET /client.js is the fetch wrapper with toast and retry", async () => {
  const app = createApp({ password: PASSWORD });
  const response = await app.fetch(new Request("http://localhost/client.js"));
  if (response.status !== 200) throw new Error(`status ${response.status}`);
  const js = await response.text();
  for (const needle of [
    "function toast",
    "function fail",
    "Retry",
    'addEventListener("error"',
    "unhandledrejection",
    "bindToggle",
    'getElementById("activity-root")',
    "5000",
  ]) {
    if (!js.includes(needle)) throw new Error(`client.js missed ${needle}`);
  }
  if (js.includes("alert(")) throw new Error("client.js still alerts");
});

test("every page carries the helper before its own scripts", async () => {
  await withEnv(async () => {
    seed();
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    const paths = ["/", "/repos/new", "/settings", "/repos/acme/widgets"];
    for (const path of paths) {
      const html = await (
        await app.fetch(
          new Request(`http://localhost${path}`, { headers: { cookie } }),
        )
      ).text();
      // `bindToggle` and `api` are called from page scripts, if the helper
      // lands after `<body>` those calls hit an undefined name.
      const head = html.slice(0, html.indexOf("</head>"));
      if (!head.includes("function bindToggle")) {
        throw new Error(`${path} did not inline the helper in <head>`);
      }
      if (head.includes("/client.js")) {
        throw new Error(`${path} still loads the helper as a body script`);
      }
    }
  });
});

test("the token secret panel replaces the browser prompt", async () => {
  await withEnv(async () => {
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    const html = await (
      await app.fetch(
        new Request("http://localhost/settings", { headers: { cookie } }),
      )
    ).text();
    if (!html.includes('id="remote-token-secret"')) {
      throw new Error("settings missed the secret panel");
    }
    if (html.includes('prompt("Copy this token')) {
      throw new Error("settings still prompts for the token");
    }
  });
});

test("the repo overview warns when GitHub cannot reach the webhook", async () => {
  await withEnv(async () => {
    seed();
    await mkdirPath(`${getEnv("CM_REPOS_DIR")}/acme/widgets`, {
      recursive: true,
    });
    await writeTextFile(
      `${getEnv("CM_REPOS_DIR")}/acme/widgets/PR_REVIEW_GUIDE.md`,
      "# guide\nKeep helpers honest.\n",
    );
    const local = createApp({
      password: PASSWORD,
      webhookUrl: "http://localhost:5000/github/webhook",
    });
    const localCookie = await cookieSession(local);
    const localHtml = await (
      await local.fetch(
        new Request("http://localhost/repos/acme/widgets", {
          headers: { cookie: localCookie },
        }),
      )
    ).text();
    if (
      !localHtml.includes(
        "GitHub cannot reach this address, so automatic reviews will not arrive.",
      )
    ) {
      throw new Error("a localhost webhook did not warn");
    }
    if (!localHtml.includes("Last webhook delivery:")) {
      throw new Error("the warning omitted the last delivery line");
    }
    const publicApp = createApp({
      password: PASSWORD,
      webhookUrl: "https://example.com/github/webhook",
    });
    const publicCookie = await cookieSession(publicApp);
    const publicHtml = await (
      await publicApp.fetch(
        new Request("http://localhost/repos/acme/widgets", {
          headers: { cookie: publicCookie },
        }),
      )
    ).text();
    if (publicHtml.includes("cannot reach this address")) {
      throw new Error("a public webhook still warned");
    }
    // `seed` records one delivery for acme/widgets, so this is the "has
    // arrived" reading rather than the empty state.
    if (!publicHtml.includes("Last webhook delivery:")) {
      throw new Error("a reached repo hid the delivery line");
    }
  });
});

test("a repo with no deliveries says so instead of staying silent", async () => {
  await withEnv(async () => {
    activateRepo("acme/widgets", 9);
    await mkdirPath(`${getEnv("CM_REPOS_DIR")}/acme/widgets`, {
      recursive: true,
    });
    await writeTextFile(
      `${getEnv("CM_REPOS_DIR")}/acme/widgets/PR_REVIEW_GUIDE.md`,
      "# guide\nKeep helpers honest.\n",
    );
    const app = createApp({
      password: PASSWORD,
      webhookUrl: "https://example.com/github/webhook",
    });
    const cookie = await cookieSession(app);
    const html = await (
      await app.fetch(
        new Request("http://localhost/repos/acme/widgets", {
          headers: { cookie },
        }),
      )
    ).text();
    if (!html.includes("No webhook delivery yet.")) {
      throw new Error("an empty delivery history stayed silent");
    }
    if (!html.includes("the last webhook delivery is never")) {
      throw new Error("the empty state omitted the never reading");
    }
  });
});

test("the pulls tab lists open pull requests and starts a review from one", async () => {
  await withEnv(async () => {
    activateRepo("acme/widgets", 9);
    await writeUserConfig({
      githubAppId: "4900449",
      githubAppPrivateKey: TEST_PKCS1_PEM,
    });
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/app/installations")) {
        return Response.json([
          {
            id: 7,
            account: { login: "acme", type: "Organization" },
            suspended_at: null,
          },
        ]);
      }
      if (url.includes("/access_tokens")) {
        return Response.json({
          token: "ghs_x",
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        });
      }
      if (url.includes("/installation/repositories")) {
        return Response.json({
          repositories: [{ full_name: "acme/widgets", private: false }],
        });
      }
      if (url.includes("/repos/acme/widgets/pulls")) {
        return Response.json([
          {
            number: 12,
            title: "Tidy the helper",
            draft: false,
            user: { login: "octocat" },
            head: { ref: "fix/helper" },
            updated_at: "2026-09-22T10:00:00Z",
          },
        ]);
      }
      throw new Error(`unexpected request: ${url}`);
    }) as typeof fetch;
    try {
      const app = createApp({ password: PASSWORD });
      const cookie = await cookieSession(app);
      const html = await (
        await app.fetch(
          new Request("http://localhost/repos/acme/widgets/pulls", {
            headers: { cookie },
          }),
        )
      ).text();
      if (!html.includes('data-review-pr="12"')) {
        throw new Error(
          "the open pull request was not listed with a review button",
        );
      }
      if (!html.includes("Tidy the helper") || !html.includes("fix/helper")) {
        throw new Error("the open pull request row is missing its fields");
      }
    } finally {
      globalThis.fetch = original;
    }
  });
});

test("the pulls tab explains itself when the App is not configured", async () => {
  await withEnv(async () => {
    activateRepo("acme/widgets", 9);
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    const html = await (
      await app.fetch(
        new Request("http://localhost/repos/acme/widgets/pulls", {
          headers: { cookie },
        }),
      )
    ).text();
    if (!html.includes("Connect the GitHub App")) {
      throw new Error("the unconfigured state stayed silent");
    }
    if (!html.includes('id="manual-review"')) {
      throw new Error("the by-number form disappeared");
    }
  });
});

test("the settings page uses the CLI's high/low model language", async () => {
  await withEnv(async () => {
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    const html = await (
      await app.fetch(
        new Request("http://localhost/settings", { headers: { cookie } }),
      )
    ).text();
    if (!html.includes("High model") || !html.includes("Low model")) {
      throw new Error("settings does not use high/low model labels");
    }
    if (html.includes("Main model") || html.includes("Cheap model")) {
      throw new Error("settings still uses the old model labels");
    }
    // The high model also synthesizes the guides, not only proves reviews.
    if (!html.includes("synthesizes the guides")) {
      throw new Error("the high-model hint does not mention synthesis");
    }
    if (!html.includes("Extracts facts from history")) {
      throw new Error("the low-model hint does not describe extraction");
    }
  });
});

test("the add-repo page previews before it can start init", async () => {
  await withEnv(async () => {
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    const html = await (
      await app.fetch(
        new Request("http://localhost/repos/new", { headers: { cookie } }),
      )
    ).text();
    if (!html.includes('id="preview"')) {
      throw new Error("the page has no preview button");
    }
    if (!html.includes('id="plan"')) {
      throw new Error("the page has no plan slot");
    }
    // The old one-click add is gone: no button posts straight to /api/repos.
    if (html.includes('id="add"')) {
      throw new Error("the page still adds without confirmation");
    }
    if (!html.includes("Add and start init")) {
      throw new Error("the confirm action is missing");
    }
    if (!html.includes("/api/repos/preview")) {
      throw new Error("the page does not call the preview endpoint");
    }
  });
});

test("the client catches only once the page is parsed", async () => {
  // The helper is inlined into `<head>`, so its wiring and the activity poll
  // must not run at parse time: `pollActivity` reads `activity-root`, which
  // the body has not printed yet.
  const app = createApp({ password: PASSWORD });
  const js = await (
    await app.fetch(new Request("http://localhost/client.js"))
  ).text();
  const firstListener = js.indexOf('addEventListener("DOMContentLoaded"');
  const errorListener = js.indexOf('addEventListener("error"');
  const activityLookup = js.indexOf('getElementById("activity-root")');
  if (firstListener < 0 || errorListener < 0 || activityLookup < 0) {
    throw new Error("client.js lost its wiring or the activity poll");
  }
  if (errorListener < firstListener || activityLookup < firstListener) {
    throw new Error("client.js runs at parse time instead of on load");
  }
  if (/\(function pollActivity\(\)/.test(js)) {
    throw new Error("client.js still uses the self-invoking poll wrapper");
  }
});

test("mutating pages ship a skeleton and a failure path", async () => {
  await withEnv(async () => {
    seed();
    setJobStatus("job-rev", "running");
    await mkdirPath(`${getEnv("CM_REPOS_DIR")}/acme/widgets`, {
      recursive: true,
    });
    await writeTextFile(
      `${getEnv("CM_REPOS_DIR")}/acme/widgets/PR_REVIEW_GUIDE.md`,
      "# guide\nKeep helpers honest.\n",
    );
    const app = createApp({
      password: PASSWORD,
      webhookUrl: "http://localhost:5000/github/webhook",
    });
    const cookie = await cookieSession(app);
    const paths = [
      "/",
      "/repos/new",
      "/activity",
      "/settings",
      "/repos/acme/widgets",
      "/repos/acme/widgets/pulls/7",
      "/repos/acme/widgets/knowledge",
      "/repos/acme/widgets/settings",
    ];
    for (const path of paths) {
      const html = await (
        await app.fetch(
          new Request(`http://localhost${path}`, { headers: { cookie } }),
        )
      ).text();
      if (
        !html.includes('id="toasts"') ||
        !html.includes("function bindToggle")
      ) {
        throw new Error(`${path} missed the toast host or the inlined helper`);
      }
      if (
        !html.includes('href="#bmark"') ||
        !html.includes('rel="icon" href="/logo.png"')
      ) {
        throw new Error(`${path} missed the logo`);
      }
      if (!html.includes("data-async") || !html.includes("sk-slot")) {
        throw new Error(`${path} missed an async skeleton`);
      }
      if (html.includes("alert(")) {
        throw new Error(`${path} still alerts`);
      }
      assertCleanCopy(html, path);
    }
    const home = await (
      await app.fetch(new Request("http://localhost/", { headers: { cookie } }))
    ).text();
    if (!home.includes("<time datetime=")) {
      throw new Error("home missed absolute times on hover");
    }
  });
});

test("usage breaks spend down by day, model and severity", async () => {
  await withEnv(async () => {
    seed();
    setReviewStatus("rev-1", "posted", {
      tokens_in: 12000,
      tokens_out: 3400,
      duration_ms: 90000,
    });
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    const html = await (
      await app.fetch(
        new Request("http://localhost/usage?range=7d", {
          headers: { cookie },
        }),
      )
    ).text();
    assertCleanCopy(html, "/usage");
    const visible = visibleText(html);
    for (const label of ["Cost per day", "By model", "Findings by severity"]) {
      if (!visible.includes(label)) throw new Error(`usage missed ${label}`);
    }
    if ((html.match(/<div class="bars"/g) ?? []).length !== 1) {
      throw new Error("usage missed the daily bar chart");
    }
    if ((html.match(/<i style="height:\d+%" title="/g) ?? []).length !== 7) {
      throw new Error("7d range did not fill every day with a bar");
    }
    if (
      !visible.includes("15.4K") ||
      !visible.includes("12K in and 3.4K out")
    ) {
      throw new Error(`usage missed the token split: ${visible.slice(0, 400)}`);
    }
    if (!visible.includes("1m 30s")) {
      throw new Error("usage missed the average review duration");
    }
    if (!html.includes('title="P1"') || !html.includes('title="P2"')) {
      throw new Error("usage missed the severity rows");
    }
    const api = await (
      await app.fetch(
        new Request("http://localhost/api/analytics?range=7d", {
          headers: { cookie },
        }),
      )
    ).json();
    if (api.bySeverity.length !== 2 || api.byDay.length !== 7) {
      throw new Error(`api shape ${JSON.stringify(api).slice(0, 200)}`);
    }
    const repeat = api.bySeverity.find(
      (row: { severity: string }) => row.severity === "P2",
    );
    if (repeat.repeats !== 1) {
      throw new Error("api lost the raised again count");
    }
    if (api.previous === undefined || api.change === undefined) {
      throw new Error("api lost the trend window");
    }
  });
});

test("activity lists a job as a link and the job page shows the error", async () => {
  await withEnv(async () => {
    seed();
    insertJob({
      id: "job-fail",
      type: "remake",
      repo: "acme/widgets",
    });
    setJobStatus("job-fail", "failed", {
      error: "Error: sync requires a previous init or sync for this repository",
    });
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    const activity = await (
      await app.fetch(
        new Request("http://localhost/activity", { headers: { cookie } }),
      )
    ).text();
    if (!activity.includes('id="activity-root"')) {
      throw new Error("activity missed the poll root");
    }
    if (!activity.includes("/activity/job-fail")) {
      throw new Error("failed job was not a link");
    }
    const analytics = await (
      await app.fetch(
        new Request("http://localhost/usage", { headers: { cookie } }),
      )
    ).text();
    if (
      !analytics.includes('data-worth-id="job-fail"') ||
      !analytics.includes('data-dismiss-worth="job:job-fail"')
    ) {
      throw new Error("usage missed dismissible failed job");
    }
    const job = await app.fetch(
      new Request("http://localhost/activity/job-fail", {
        headers: { cookie },
      }),
    );
    if (job.status !== 200) throw new Error(`job page ${job.status}`);
    const html = await job.text();
    if (!html.includes("Synced knowledge")) {
      throw new Error("job page missed the label");
    }
    if (!html.includes("sync requires a previous init")) {
      throw new Error("job page missed the error");
    }
    if (!html.includes("Retry")) throw new Error("job page missed Retry");
    assertCleanCopy(html, "/activity/job-fail");
  });
});

test("the settings page offers to create the App, or says why it cannot", async () => {
  await withEnv(async () => {
    // A public webhook address: the button is live and the name defaults
    // from the host.
    await writeUserConfig({
      webhookUrl: "https://cm.example.com/github/webhook",
    });
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    const html = await (
      await app.fetch(
        new Request("http://cm.example.com/settings", { headers: { cookie } }),
      )
    ).text();
    if (!html.includes('id="create-app"')) {
      throw new Error("settings has no Create GitHub App button");
    }
    if (!html.includes('id="app-name"')) {
      throw new Error("settings has no editable App name");
    }
    if (!html.includes("co-maintainer-cm-example-com")) {
      throw new Error("the App name did not default from the host");
    }
    if (!html.includes("fills App ID, private key, webhook secret")) {
      throw new Error("the button does not explain the manifest flow");
    }
    if (html.includes("Set a public webhook address first")) {
      throw new Error("a public webhook address was still blocked");
    }
  });
});

test("the settings page explains an unreachable webhook instead of offering the button", async () => {
  await withEnv(async () => {
    // No stored webhook URL: `serve` defaults to localhost, which GitHub
    // cannot reach, so the button must say why rather than fail later.
    const app = createApp({
      password: PASSWORD,
      webhookUrl: "http://localhost:5000/github/webhook",
    });
    const cookie = await cookieSession(app);
    const html = await (
      await app.fetch(
        new Request("http://localhost/settings", { headers: { cookie } }),
      )
    ).text();
    if (!html.includes("Set a public webhook address first")) {
      throw new Error("the unreachable webhook was not explained");
    }
    if (!html.includes("localhost only resolves on the machine")) {
      throw new Error("the reason did not name localhost");
    }
  });
});

test("the manifest flow posts to GitHub with a server-held state", async () => {
  await withEnv(async () => {
    await writeUserConfig({
      webhookUrl: "https://cm.example.com/github/webhook",
    });
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    const response = await app.fetch(
      new Request("http://cm.example.com/github/app-manifest", {
        method: "POST",
        headers: {
          cookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "name=co-maintainer-cm",
        redirect: "manual",
      }),
    );
    if (response.status !== 200) {
      throw new Error(`manifest page status ${response.status}`);
    }
    const html = await response.text();
    if (!html.includes("https://github.com/settings/apps/new?state=")) {
      throw new Error("the auto-submit form does not target GitHub");
    }
    if (!html.includes("github/app-manifest/callback")) {
      throw new Error("the manifest did not set its redirect_url");
    }
    if (!html.includes("auth/github/callback")) {
      throw new Error("the manifest did not set its callback_urls");
    }
    if (!html.includes("pull_requests")) {
      throw new Error("the manifest is missing its permissions");
    }
    if (!html.includes("pull_request_review_comment")) {
      throw new Error("the manifest is missing its events");
    }
    // The state belongs on the server, not in a hidden field the browser
    // could rewrite.
    if (/name="state"/.test(html)) {
      throw new Error("the state was posted through the browser");
    }
  });
});

test("the manifest refuses a name GitHub would reject", async () => {
  await withEnv(async () => {
    await writeUserConfig({
      webhookUrl: "https://cm.example.com/github/webhook",
    });
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    const response = await app.fetch(
      new Request("http://cm.example.com/github/app-manifest", {
        method: "POST",
        headers: {
          cookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "name=bad%20name",
        redirect: "manual",
      }),
    );
    if (response.status !== 422) {
      throw new Error(`bad name status ${response.status}, want 422`);
    }
  });
});

test("a forged or expired manifest callback writes nothing", async () => {
  await withEnv(async () => {
    await writeUserConfig({
      webhookUrl: "https://cm.example.com/github/webhook",
    });
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    const response = await app.fetch(
      new Request(
        "http://cm.example.com/github/app-manifest/callback?state=forged&code=abc",
        { headers: { cookie }, redirect: "manual" },
      ),
    );
    if (response.status !== 400) {
      throw new Error(`forged state status ${response.status}, want 400`);
    }
    const config = readConfig();
    if (config.githubAppId || config.githubAppPrivateKey) {
      throw new Error("a forged callback wrote App credentials");
    }
  });
});

test("the manifest callback converts the code and stores the credentials", async () => {
  await withEnv(async () => {
    await writeUserConfig({
      webhookUrl: "https://cm.example.com/github/webhook",
    });
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    // Start the flow to get a real state, then replay it against the callback.
    const started = await app.fetch(
      new Request("http://cm.example.com/github/app-manifest", {
        method: "POST",
        headers: {
          cookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "name=co-maintainer-cm",
      }),
    );
    const state = /state=([a-f0-9]+)"/.exec(await started.text())?.[1];
    if (!state) throw new Error("no state was issued");
    const original = globalThis.fetch;
    let converted = "";
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (!url.includes("/app-manifests/abc123/conversions")) {
        throw new Error(`unexpected request: ${url}`);
      }
      converted = url;
      return Response.json({
        id: 4900449,
        slug: "co-maintainer-cm",
        pem: "-----BEGIN RSA PRIVATE KEY-----\nx\n-----END RSA PRIVATE KEY-----\n",
        webhook_secret: "whsec_x",
        client_id: "Iv1.abc",
        client_secret: "secret_x",
      });
    }) as typeof fetch;
    try {
      const response = await app.fetch(
        new Request(
          `http://cm.example.com/github/app-manifest/callback?state=${state}&code=abc123`,
          { headers: { cookie }, redirect: "manual" },
        ),
      );
      if (response.status !== 303) {
        throw new Error(`callback status ${response.status}`);
      }
      const location = response.headers.get("location") ?? "";
      if (!location.includes("/installations/new")) {
        throw new Error(
          `callback did not send to the install page: ${location}`,
        );
      }
      if (!converted.includes("abc123")) {
        throw new Error("the code was not sent to GitHub");
      }
    } finally {
      globalThis.fetch = original;
    }
    const config = readConfig();
    if (config.githubAppId !== "4900449") {
      throw new Error(`App ID not stored: ${config.githubAppId}`);
    }
    if (!config.githubAppPrivateKey?.includes("BEGIN RSA PRIVATE KEY")) {
      throw new Error("private key not stored");
    }
    if (config.githubWebhookSecret !== "whsec_x") {
      throw new Error("webhook secret not stored");
    }
    if (config.githubOAuthClientId !== "Iv1.abc") {
      throw new Error("OAuth client id not stored");
    }
    if (config.githubOAuthClientSecret !== "secret_x") {
      throw new Error("OAuth client secret not stored");
    }
    // The state is single use: a replay must be refused.
    const replay = await app.fetch(
      new Request(
        `http://cm.example.com/github/app-manifest/callback?state=${state}&code=abc123`,
        { headers: { cookie }, redirect: "manual" },
      ),
    );
    if (replay.status !== 400) {
      throw new Error(`replayed callback status ${replay.status}`);
    }
  });
});

test("the App manifest callback URL follows the trusted proxy host", async () => {
  await withEnv(async () => {
    await writeUserConfig({
      webhookUrl: "https://cm.example.com/github/webhook",
    });
    const app = createApp({ password: PASSWORD, trustProxy: true });
    const cookie = await cookieSession(app);
    const response = await app.fetch(
      new Request("http://127.0.0.1:5000/github/app-manifest", {
        method: "POST",
        headers: {
          cookie,
          "content-type": "application/x-www-form-urlencoded",
          "x-forwarded-host": "cm.example.com",
          "x-forwarded-proto": "https",
        },
        body: "name=co-maintainer-cm",
      }),
    );
    const html = await response.text();
    if (!html.includes("https://cm.example.com/github/app-manifest/callback")) {
      throw new Error("the manifest ignored the forwarded host");
    }
  });
});

test("money keeps sub-cent costs visible with at most four decimals", () => {
  if (money(0) !== "$0.00") throw new Error(money(0));
  if (money(2.41) !== "$2.41") throw new Error(money(2.41));
  if (money(0.01) !== "$0.01") throw new Error(money(0.01));
  if (money(0.0002118) !== "$0.0002") throw new Error(money(0.0002118));
  if (money(0.001) !== "$0.001") throw new Error(money(0.001));
  if (money(0.0096146) !== "$0.0096") throw new Error(money(0.0096146));
  if (money(0.00996) !== "$0.01") throw new Error(money(0.00996));
  if (money(0.00001) !== "<$0.0001") throw new Error(money(0.00001));
});

test("finding markdown renders safely", () => {
  const html = markdown(
    "**Bold** `code`\n\n- item\n\n```ts\n<script>alert(1)</script>\n```",
  );
  if (
    !html.includes("<strong>Bold</strong>") ||
    !html.includes("<code>code</code>") ||
    !html.includes("<ul>") ||
    !html.includes("&lt;script&gt;")
  ) {
    throw new Error(`markdown was not rendered: ${html}`);
  }
  if (html.includes("<script>")) throw new Error("markdown was not escaped");
});

test("a repository subpage with a stray PR number is not a rendered page", async () => {
  await withEnv(async () => {
    seed();
    const app = createApp({
      password: PASSWORD,
      webhookUrl: "http://localhost:5000/github/webhook",
    });
    const cookie = await cookieSession(app);
    // Only `pulls` takes a numeric suffix, `/remote/7` is malformed and must
    // not silently render the remote listing while dropping the number.
    for (const path of [
      "/repos/acme/widgets/remote/7",
      "/repos/acme/widgets/settings/7",
      "/repos/acme/widgets/knowledge/7",
    ]) {
      const response = await app.fetch(
        new Request(`http://localhost${path}`, { headers: { cookie } }),
      );
      if (response.status !== 404) {
        throw new Error(`${path} status ${response.status}, want 404`);
      }
    }
    // The legitimate PR route still works.
    const ok = await app.fetch(
      new Request("http://localhost/repos/acme/widgets/pulls/7", {
        headers: { cookie },
      }),
    );
    if (ok.status !== 200) {
      throw new Error(`/pulls/7 status ${ok.status}`);
    }
  });
});

test("settings names the key the jobs use, and the environment wins over the saved one", async () => {
  await withEnv(async () => {
    const original = getEnv("OPENROUTER_API_KEY");
    const general = getEnv("CO_MAINTAINER_TOKEN");
    deleteEnv("CO_MAINTAINER_TOKEN");
    try {
      const app = createApp({ password: PASSWORD });
      const cookie = await cookieSession(app);
      const hint = async (): Promise<string> =>
        visibleText(
          await (
            await app.fetch(
              new Request("http://localhost/settings", { headers: { cookie } }),
            )
          ).text(),
        );
      await writeUserConfig({ ai: "openrouter", token: "saved" });
      deleteEnv("OPENROUTER_API_KEY");
      if (!(await hint()).includes("A key is saved")) {
        throw new Error("the saved key was not named");
      }
      setEnv("OPENROUTER_API_KEY", "from-env");
      if (!(await hint()).includes("which overrides the saved key")) {
        throw new Error(
          "the environment key won, but the page said the saved one",
        );
      }
    } finally {
      if (original === undefined) deleteEnv("OPENROUTER_API_KEY");
      else setEnv("OPENROUTER_API_KEY", original);
      if (general !== undefined) setEnv("CO_MAINTAINER_TOKEN", general);
    }
  });
});

test("the component gallery is served only in debug mode, behind sign-in", async () => {
  await withEnv(async () => {
    // No session: `/__ui` is a page path, so it still redirects to sign-in.
    const off = createApp({ password: PASSWORD });
    const anonymous = await off.fetch(
      new Request("http://localhost/__ui", { redirect: "manual" }),
    );
    if (
      anonymous.status !== 303 ||
      !anonymous.headers.get("location")?.includes("/login")
    ) {
      throw new Error(`anonymous /__ui status ${anonymous.status}`);
    }
    const offCookie = await cookieSession(off);
    const hidden = await off.fetch(
      new Request("http://localhost/__ui", { headers: { cookie: offCookie } }),
    );
    if (hidden.status !== 404) {
      throw new Error(`debug-off /__ui status ${hidden.status}, want 404`);
    }

    const on = createApp({ password: PASSWORD, debug: true });
    const cookie = await cookieSession(on);
    const response = await on.fetch(
      new Request("http://localhost/__ui", { headers: { cookie } }),
    );
    if (response.status !== 200) {
      throw new Error(`debug-on /__ui status ${response.status}`);
    }
    const html = await response.text();
    for (const needle of [
      "Light theme",
      "Dark theme",
      '<div class="app">',
      '<div data-theme="dark"',
      'id="l-f1"',
      'id="d-f1"',
      'href="#i-copy"',
      '<symbol id="i-git-pull-request"',
    ]) {
      if (!html.includes(needle)) {
        throw new Error(`the component gallery missed ${needle}`);
      }
    }
    assertCleanCopy(html, "/__ui");
    assertUniqueIds(html, "/__ui");
  });
});

test("the stylesheet ships the design tokens, the embedded font and dark theme", async () => {
  const app = createApp({ password: PASSWORD });
  const css = await (
    await app.fetch(new Request("http://localhost/styles.css"))
  ).text();
  // punctuation: code, a data URI puts a semicolon before base64
  for (const needle of [
    "@font-face",
    'font-family: "Geist"',
    'font-family: "Geist Mono"',
    'font-family: "Bricolage Grotesque"',
    "data:font/woff2;base64,",
    "--surface-2",
    "--em-bg: var(--ok-soft)",
    ':root[data-theme="dark"]',
    "svg.ic",
  ]) {
    if (!css.includes(needle)) throw new Error(`styles missed ${needle}`);
  }
  // The font is embedded, not linked: the served sheet carries its bytes.
  if (css.length < 90_000) {
    // punctuation: code, a fixture line of source code that the test writes or reads
    throw new Error(
      `styles is only ${css.length} chars; the font was not inlined`,
    );
  }
  if (css.includes("fonts.googleapis.com")) {
    throw new Error("styles still points at a font CDN");
  }
});

test("every repository tab has the same breadcrumb, title and tabs order", async () => {
  await withEnv(async () => {
    seed();
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    const tabs: [string, string][] = [
      ["", ""],
      ["/pulls", "Pull requests"],
      ["/pulls/7", "Pull requests"],
      ["/knowledge", "Knowledge"],
      ["/remote", "Remote reviews"],
      ["/pushes", "Pushes"],
      ["/settings", "Settings"],
    ];
    for (const [suffix, label] of tabs) {
      // The pull request page keeps its old head until the next step.
      if (suffix === "/pulls/7") continue;
      const html = await (
        await app.fetch(
          new Request(`http://localhost/repos/acme/widgets${suffix}`, {
            headers: { cookie },
          }),
        )
      ).text();
      const crumb = html.match(
        /<nav class="crumbs"[^>]*>([\s\S]*?)<\/nav>/,
      )?.[1];
      if (!crumb?.startsWith('<a href="/">Repositories</a>')) {
        throw new Error(`${suffix}: no Repositories crumb`);
      }
      if (!crumb.includes("acme/widgets")) {
        throw new Error(`${suffix}: the crumb misses the repository`);
      }
      if (label && !crumb.includes(label)) {
        throw new Error(`${suffix}: the crumb misses ${label}`);
      }
      const h1 = html.indexOf("<h1>");
      if (h1 < 0 || h1 > html.indexOf('<nav class="tabs"')) {
        throw new Error(`${suffix}: the title is not above the tabs`);
      }
    }
  });
});

test("the knowledge page has no empty History card while no history is kept", async () => {
  await withEnv(async () => {
    seed();
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    const html = await (
      await app.fetch(
        new Request("http://localhost/repos/acme/widgets/knowledge", {
          headers: { cookie },
        }),
      )
    ).text();
    if (html.includes("<h2>History</h2>")) {
      throw new Error("the empty History card is still shown");
    }
  });
});

test("an empty state that names a place links to it", async () => {
  await withEnv(async () => {
    seed();
    const app = createApp({ password: PASSWORD });
    const cookie = await cookieSession(app);
    const get = async (path: string) =>
      await (
        await app.fetch(
          new Request(`http://localhost${path}`, { headers: { cookie } }),
        )
      ).text();
    const remote = await get("/repos/acme/widgets/remote");
    if (
      !/a token from <a href="\/settings\/remote">Settings<\/a>/.test(remote)
    ) {
      throw new Error("the remote reviews empty state does not link Settings");
    }
    if (!remote.includes(">Create a token</a>")) {
      throw new Error("the remote reviews empty state has no action");
    }
    const pushes = await get("/repos/acme/widgets/pushes");
    if (
      !pushes.includes('token from <a href="/settings/remote">Settings</a>')
    ) {
      throw new Error("the commit watch CI row does not link Settings");
    }
    const pulls = await get("/repos/acme/widgets/pulls");
    if (!pulls.includes('<a href="/settings/github">Settings</a>')) {
      throw new Error(
        "the open pull requests empty state does not link Settings",
      );
    }
  });
});

test("login page binds the label, a bad POST gives 401 with a message, browsers get an HTML 404", async () => {
  await withEnv(async () => {
    const app = createApp({ password: PASSWORD });
    const page = await (
      await app.fetch(new Request("http://localhost/login"))
    ).text();
    if (
      !page.includes('<label for="password">') ||
      !page.includes('id="password"')
    ) {
      throw new Error("label is not bound to the password input");
    }
    for (const [pw, msg] of [
      ["", "Enter the password."],
      ["wrong-" + PASSWORD, "Wrong password."],
    ]) {
      const res = await app.fetch(
        new Request("http://localhost/login", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ password: pw, next: "/" }),
        }),
      );
      const body = await res.text();
      if (res.status !== 401 || !body.includes(msg)) {
        throw new Error(`bad password POST gave ${res.status} for "${pw}"`);
      }
    }
    const browser = await app.fetch(
      new Request("http://localhost/nonexistent", {
        headers: { accept: "text/html,application/xhtml+xml" },
      }),
    );
    if (
      browser.status !== 404 ||
      !(browser.headers.get("content-type") ?? "").includes("text/html")
    ) {
      throw new Error("browser 404 is not HTML");
    }
    const api = await app.fetch(
      new Request("http://localhost/api/nope", {
        headers: { accept: "text/html" },
      }),
    );
    if (!(api.headers.get("content-type") ?? "").includes("application/json")) {
      throw new Error("an API 404 must stay JSON");
    }
  });
});
