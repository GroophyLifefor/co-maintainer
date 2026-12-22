import { createApp } from "../app.ts";
import { closeAppDb, openAppDb } from "../../store/app_db.ts";
import { writeUserConfig } from "../../config.ts";
import { activateRepo } from "../../store/repos.ts";
import { insertReview, setReviewStatus } from "../../store/reviews.ts";
import { insertJob } from "../../store/jobs.ts";
import {
  deleteEnv,
  getEnv,
  removePath,
  setEnv,
  tempDirSync,
} from "../../testing/runtime.ts";
import { test } from "node:test";
import { isolateTestFile } from "../../testing/locations.ts";

// These tests resolve the config or cache directory. Keep both in a temp
// home of this file's own, never the developer's real ones.
isolateTestFile();

const PASSWORD = "usage-pass";

async function usage(path = "/usage"): Promise<string> {
  const keys = ["CM_APP_DB", "CM_CONFIG_PATH", "CM_REPOS_DIR"];
  const original = keys.map((key) => getEnv(key));
  const dir = tempDirSync();
  setEnv("CM_APP_DB", `${dir}/app.db`);
  setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
  setEnv("CM_REPOS_DIR", `${dir}/repos`);
  try {
    await openAppDb();
    await writeUserConfig({ auth: "gh", ai: "none" });
    activateRepo("acme/widgets", 9);
    const review = (id: string, pr: number) =>
      insertReview({
        id,
        repo: "acme/widgets",
        prNumber: pr,
        jobId: `job-${id}`,
        headSha: "h",
        baseSha: "b",
        scope: "full",
        model: "m",
      });
    review("posted", 1);
    setReviewStatus("posted", "posted", {
      cost: 0.01,
      cost_status: "known",
      duration_ms: 7000,
    });
    review("not-posted", 2);
    setReviewStatus("not-posted", "not_posted", {
      cost: 0.01,
      cost_status: "known",
    });
    review("failed", 3);
    setReviewStatus("failed", "failed", { cost: 0.02, cost_status: "known" });
    insertJob({ id: "job-init", type: "init", repo: "acme/widgets" });
    const app = createApp({ password: PASSWORD });
    const login = await app.fetch(
      new Request("http://localhost/login", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `password=${PASSWORD}&next=/`,
        redirect: "manual",
      }),
    );
    const token = (login.headers.get("set-cookie") ?? "").match(
      /^cm=([^;]+)/,
    )?.[1];
    if (!token) throw new Error("no session cookie");
    return await (
      await app.fetch(
        new Request(`http://localhost${path}`, {
          headers: { cookie: `cm=${token}` },
        }),
      )
    ).text();
  } finally {
    await closeAppDb();
    keys.forEach((key, i) => {
      const value = original[i];
      if (value === undefined) deleteEnv(key);
      else setEnv(key, value);
    });
    await removePath(dir, { recursive: true }).catch(() => {});
  }
}

function card(html: string, label: string): string {
  const at = html.indexOf(`</svg>${label}</span>`);
  if (at < 0) throw new Error(`no stat card "${label}"`);
  const end = html.indexOf('class="stat"', at + 1);
  return html.slice(at, end < 0 ? undefined : end);
}

function kindRow(html: string, label: string): string[] {
  const row = html.match(
    new RegExp(
      `<td class="first" data-label="Kind">${label}</td>([\\s\\S]*?)</tr>`,
    ),
  )?.[1];
  if (!row) throw new Error(`no By kind row "${label}"`);
  // The cell's text: a cost cell wraps its amount in a span.
  return [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) =>
    m[1]!.replace(/<[^>]+>/g, "").trim(),
  );
}

test("the range is a 7 / 30 / 90 days segmented control, not a dropdown", async () => {
  const html = await usage();
  if (html.includes('<select id="range"'))
    throw new Error("the range is still a dropdown");
  for (const range of [7, 30, 90]) {
    if (
      !new RegExp(
        `<a href="/usage\\?range=${range}d" aria-pressed="(true|false)">${range} days</a>`,
      ).test(html)
    ) {
      throw new Error(`no ${range} days segment`);
    }
  }
  if (
    !html.includes(`<a href="/usage?range=30d" aria-pressed="true">30 days</a>`)
  ) {
    throw new Error("30 days is not the default segment");
  }
  const week = await usage("/usage?range=7d");
  if (
    !week.includes(`<a href="/usage?range=7d" aria-pressed="true">7 days</a>`)
  ) {
    throw new Error("7 days is not marked when chosen");
  }
});

test("four stat cards: Spent, Reviews, Findings, Avg. review", async () => {
  const html = await usage();
  if ((html.match(/class="stat"/g) ?? []).length !== 4) {
    throw new Error("want four stat cards");
  }
  // Spent is every kind of review: posted, not posted and failed.
  if (!/<span class="v">\$0\.04<\/span>/.test(card(html, "Spent"))) {
    throw new Error(`spent is not $0.04: ${card(html, "Spent").slice(0, 200)}`);
  }
  const reviews = card(html, "Reviews");
  if (
    !reviews.includes("1 failed attempt") ||
    !reviews.includes("1 not posted") ||
    !reviews.includes("pull request")
  ) {
    throw new Error(`reviews hint wrong: ${reviews.slice(0, 300)}`);
  }
  // The same definition as the home list and the overview: every round
  // that did not fail, the failed attempt left out.
  if (!/<span class="v">2<\/span>/.test(reviews)) {
    throw new Error(`reviews is not 2: ${reviews.slice(0, 300)}`);
  }
  card(html, "Findings");
  if (
    !/<span class="v">7s<\/span>|<span class="v">7 s<\/span>/.test(
      card(html, "Avg. review"),
    )
  ) {
    throw new Error(
      `avg review wrong: ${card(html, "Avg. review").slice(0, 200)}`,
    );
  }
});

test("By kind splits runs and cost, knowledge builds included", async () => {
  const html = await usage();
  const cases: [string, string, string][] = [
    // A sync with no AI call recorded costs nothing known yet.
    ["init / sync", "1", "$0.00"],
    ["Pull request reviews", "1", "$0.01"],
    ["Not posted reviews", "1", "$0.01"],
    ["Failed review attempts", "1", "$0.02"],
    ["Remote reviews from the CLI", "0", "$0.00"],
  ];
  for (const [label, runs, cost] of cases) {
    const cells = kindRow(html, label);
    if (cells[0] !== runs || cells[1] !== cost) {
      throw new Error(`${label}: ${JSON.stringify(cells)}`);
    }
  }
});

test("By model and Findings by severity sit side by side", async () => {
  const html = await usage();
  const at = html.indexOf('<div class="grid-2 usage-pair">');
  const block = html.slice(at, html.indexOf("By kind", at));
  if (
    at < 0 ||
    !block.includes("By model") ||
    !block.includes("Findings by severity")
  ) {
    throw new Error("By model and Findings by severity are not in one row");
  }
});

test("Dismiss on Worth a look sends the header the API requires", async () => {
  const html = await usage();
  if (!html.includes(`"x-requested-with": "co-maintainer"`)) {
    throw new Error("the dismiss request does not send the CSRF header");
  }
});
