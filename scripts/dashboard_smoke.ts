/** Dashboard browser smoke test.
 *
 *   npm run dashboard:smoke
 *
 * Starts the real `co-maintainer serve` against a throwaway config, repo
 * directory and app.db seeded with one repository, then drives a headless
 * Chromium through every page the router can render. A console error or an
 * uncaught page error fails the run, the dashboard's inline scripts only
 * misbehave in a browser, which no `node:test` can see.
 *
 * The `bindToggle` and `loadRemoteTokens` crashes that once hit these pages are gone
 * from the marks below: the helper is inlined into `<head>` ahead of every
 * page script, and the token list waits for `DOMContentLoaded`. Everything
 * here must be clean now.
 *
 * `SMOKE_SHOTS=<dir>` also saves a screenshot of the review policy editor,
 * so a change to it can be looked at, not only asserted.
 *
 * CI runs this only on the ubuntu job (`npx playwright install --with-deps
 * chromium`). The Windows test job does not pay for a browser.
 */
import { join } from "node:path";
import { chromium } from "playwright";
import { readConfig, writeRepoConfig, writeUserConfig } from "../src/config.ts";
import { parseRemakeCron } from "../src/services/remake_cron.ts";
import { stat } from "../src/util/runtime.ts";
import { cacheGet } from "../src/store/cache_db.ts";
import { VERSION } from "../src/version.ts";
import {
  GUIDE,
  PASSWORD,
  REPO,
  PAGES,
  REPO_PAGES,
  SETTINGS_PAGES,
  createSamplePanel,
  RUN_JOB,
} from "./sample_panel.ts";

/** App pages, minus the debug component gallery, which has its own layout. */
const SHELL_PAGES = PAGES.filter((path) => path !== "/__ui");

/** Which nav item should carry the active mark for a resolved pathname. Repo
 * pages live under the Reviews group's Repositories item. Returns undefined
 * for a path whose active item is not part of this contract. */
function expectedActive(pathname: string): string | undefined {
  if (pathname === "/" || pathname.startsWith("/repos/")) return "/";
  if (pathname === "/setup") return "/setup";
  if (pathname === "/activity" || pathname.startsWith("/activity/")) {
    return "/activity";
  }
  if (pathname === "/usage") return "/usage";
  if (pathname === "/findings") return "/findings";
  // The smoke server runs on the free license, where the audit screen is
  // closed and the page shows the License menu item as active.
  if (pathname === "/settings/audit") return "/settings/license";
  if (pathname.startsWith("/settings/")) return pathname;
  return undefined;
}

type Issue = {
  path: string;
  kind: "console" | "pageerror" | "text";
  text: string;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const sample = await createSamplePanel("cm-dashboard-smoke-");
const env = sample.env;
const sandboxDatabase = sample.database;

function finishRunningJob(): void {
  const db = sandboxDatabase();
  try {
    db.prepare(
      "UPDATE jobs SET status = 'done', finished_at = ? WHERE id = ?",
    ).run(new Date().toISOString(), RUN_JOB);
  } finally {
    db.close();
  }
}

function appendRunningLog(level: string, message: string): number {
  const db = sandboxDatabase();
  try {
    const max =
      db
        .prepare<{ max_seq: number | null }>(
          `SELECT MAX(seq) AS max_seq FROM job_logs WHERE job_id = ?`,
        )
        .get(RUN_JOB)?.max_seq ?? 0;
    const seq = max + 1;
    db.prepare(
      `INSERT INTO job_logs (job_id, seq, at, level, message)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(RUN_JOB, seq, new Date().toISOString(), level, message);
    return seq;
  } finally {
    db.close();
  }
}

function updateRunningJobArgs(args: unknown): void {
  const db = sandboxDatabase();
  try {
    db.prepare("UPDATE jobs SET args = ? WHERE id = ?").run(
      JSON.stringify(args),
      RUN_JOB,
    );
  } finally {
    db.close();
  }
}

/** A card with no heading pads its buttons the same above as below, on a wide
 * and on a narrow screen. Only a browser can see which rule wins. */
async function checkHeadlessCard(
  page: import("playwright").Page,
  base: string,
  issues: Issue[],
): Promise<void> {
  const path = `/repos/${REPO}/settings`;
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 720 });
    await page.goto(`${base}${path}`, { waitUntil: "load" });
    const gap = await page.evaluate(() => {
      const card = document.querySelector("#settings-footer");
      const row = card?.querySelector(".actions");
      if (!card || !row) return undefined;
      const outer = card.getBoundingClientRect();
      const inner = row.getBoundingClientRect();
      return {
        top: inner.top - outer.top,
        bottom: outer.bottom - inner.bottom,
      };
    });
    if (!gap || gap.bottom < 8 || Math.abs(gap.top - gap.bottom) > 0.5) {
      issues.push({
        path,
        kind: "text",
        text: `at ${width}px the save buttons sit ${gap?.top}px under the card top and ${gap?.bottom}px above its bottom`,
      });
    }
    // A card that shows a loading slot while busy leaves the body below it
    // hidden, only holding its place, so that body takes no top padding.
    const slotted = await page.evaluate(() => {
      const card = document.querySelector("#settings-footer");
      const body = card?.querySelector(".card-body");
      if (!card || !body) return undefined;
      const slot = document.createElement("div");
      slot.className = "sk-slot";
      card.prepend(slot);
      const idle = getComputedStyle(body).paddingTop;
      card.classList.add("busy");
      return { idle, busy: getComputedStyle(body).paddingTop };
    });
    if (!slotted || slotted.idle === "0px" || slotted.busy !== "0px") {
      issues.push({
        path,
        kind: "text",
        text: `at ${width}px a body behind a loading slot is padded ${slotted?.idle} at the top, ${slotted?.busy} while busy`,
      });
    }
  }
  await page.setViewportSize({ width: 1280, height: 720 });
}

/** Seeds two earlier days that cost more and less than each other, then
 * measures the Usage page's daily chart. Every bar, the empty days included,
 * has to end where the chart does. */
async function checkCostBars(
  page: import("playwright").Page,
  base: string,
  issues: Issue[],
): Promise<void> {
  const path = "/usage?range=7d";
  const add = (text: string): void => {
    issues.push({ path, kind: "text", text });
  };
  const db = sandboxDatabase();
  try {
    for (const [id, daysAgo, cost] of [
      ["rev-bar-high", 3, 4],
      ["rev-bar-low", 1, 1],
    ] as const) {
      db.prepare(
        `INSERT INTO reviews
         (id, kind, repo, pr_number, job_id, head_sha, base_sha, scope, model,
          status, created_at, round, cost, cost_status, billed_to)
       VALUES (?, 'pr', ?, 7, ?, 'bar', 'cafebabe', 'whole-pr', 'fake',
          'posted', ?, 1, ?, 'known', 'server')`,
      ).run(
        id,
        REPO,
        `job-${id}`,
        new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
        cost,
      );
    }
  } finally {
    db.close();
  }

  await page.goto(`${base}${path}`, { waitUntil: "load" });
  const chart = await page.evaluate(() => {
    const box = document.querySelector(".bars");
    if (!box) return undefined;
    return {
      baseline: box.getBoundingClientRect().bottom,
      bars: [...box.querySelectorAll("i")].map((bar) => {
        const rect = bar.getBoundingClientRect();
        return { bottom: rect.bottom, height: rect.height };
      }),
    };
  });
  if (!chart || chart.bars.length !== 7) {
    add(`the cost chart has ${chart?.bars.length ?? "no"} bars, want 7`);
    return;
  }
  const off = chart.bars.filter(
    (bar) => Math.abs(bar.bottom - chart.baseline) > 0.5,
  );
  if (off.length > 0) {
    add(
      `${off.length} cost bars do not end on the baseline ${chart.baseline}: ${off.map((bar) => bar.bottom).join(", ")}`,
    );
  }
  // Oldest first, so three days ago is the fourth bar and yesterday the sixth.
  const high = chart.bars[3]!.height;
  const low = chart.bars[5]!.height;
  const empty = chart.bars[0]!.height;
  if (!(high > low && low > empty)) {
    add(
      `bar heights do not follow cost: $4 ${high}px, $1 ${low}px, none ${empty}px`,
    );
  }
}

function addSettingsIssue(issues: Issue[], text: string): void {
  issues.push({ path: `/repos/${REPO}/settings`, kind: "text", text });
}

async function openSettings(
  page: import("playwright").Page,
  base: string,
): Promise<void> {
  await page.goto(`${base}/repos/${REPO}/settings`, { waitUntil: "load" });
  await sleep(300);
}

function saveChangesButton(page: import("playwright").Page) {
  return page.getByRole("button", { name: "Save changes" });
}

function resetButton(page: import("playwright").Page) {
  return page.getByRole("button", { name: "Reset to defaults" });
}

/** Clicks the single Save footer. False when the page has no one such button. */
async function saveSettings(page: import("playwright").Page): Promise<boolean> {
  const saveChanges = saveChangesButton(page);
  if ((await saveChanges.count()) !== 1) return false;
  await saveChanges.click();
  await sleep(600);
  return true;
}

/** The first segmented control after a label. */
function settingsSegment(page: import("playwright").Page, label: string) {
  return page.locator(
    `xpath=//*[text()[contains(.,"${label}")]]/following::div[contains(@class,"seg")][1]`,
  );
}

async function isPressed(
  locator: import("playwright").Locator,
): Promise<boolean> {
  return (
    (await locator.getAttribute("aria-pressed").catch(() => null)) === "true"
  );
}

/** The section titles and the single Save and Reset controls. */
async function checkSettingsSections(
  page: import("playwright").Page,
  issues: Issue[],
): Promise<void> {
  const saveChanges = saveChangesButton(page);
  const reset = resetButton(page);
  for (const title of ["How reviews run", "What knowledge reads", "Danger"]) {
    if ((await page.locator(`h2:has-text("${title}")`).count()) === 0) {
      addSettingsIssue(
        issues,
        `the section title ${JSON.stringify(title)} is missing`,
      );
    }
  }
  const saveCount = await saveChanges.count();
  if (saveCount !== 1) {
    addSettingsIssue(
      issues,
      `the page has ${saveCount} Save changes controls, want 1`,
    );
  }
  const resetCount = await reset.count();
  if (resetCount !== 1) {
    addSettingsIssue(
      issues,
      `the page has ${resetCount} Reset to defaults controls, want 1`,
    );
  }
}

/** The Speed card shows the repo's override and its CLI flags. */
async function checkSpeedCard(
  page: import("playwright").Page,
  issues: Issue[],
): Promise<void> {
  const text = await page.locator("body").innerText();
  const ghSeg = settingsSegment(page, "GitHub requests at once");
  const aiSeg = settingsSegment(page, "AI calls at once");
  if ((await ghSeg.count()) === 0) {
    addSettingsIssue(
      issues,
      "the Speed card has no GitHub concurrency segment",
    );
  } else {
    const selected = await ghSeg
      .locator('button[aria-pressed="true"]')
      .first()
      .innerText()
      .catch(() => "");
    if (!selected.trim().startsWith("8")) {
      addSettingsIssue(
        issues,
        `the GitHub segment shows ${JSON.stringify(selected)}, want 8`,
      );
    }
  }
  if ((await aiSeg.count()) === 0) {
    addSettingsIssue(issues, "the Speed card has no AI concurrency segment");
  } else {
    const selected = await aiSeg
      .locator('button[aria-pressed="true"]')
      .first()
      .innerText()
      .catch(() => "");
    if (!selected.trim().startsWith("6")) {
      addSettingsIssue(
        issues,
        `the AI segment shows ${JSON.stringify(selected)}, want 6`,
      );
    }
  }
  if (!/Overridden/i.test(text)) {
    addSettingsIssue(issues, "the Speed card has no Overridden badge");
  }
  if (
    !text.includes("--gh-concurrent=8") ||
    !text.includes("--ai-concurrent=6")
  ) {
    addSettingsIssue(
      issues,
      "the Speed card's CLI equivalent does not show --gh-concurrent=8 --ai-concurrent=6",
    );
  }
}

/** Use recommended saves the values it shows. */
async function checkUseRecommended(
  page: import("playwright").Page,
  base: string,
  issues: Issue[],
): Promise<void> {
  const useRecommended = page.getByRole("button", { name: /Use recommended/i });
  if ((await useRecommended.count()) === 0) {
    addSettingsIssue(issues, "the Speed card has no Use recommended control");
  } else {
    const label = (await useRecommended.first().innerText()) ?? "";
    const match = /\((\d+)\s*[·x/]\s*(\d+)\)/.exec(label);
    if (!match) {
      addSettingsIssue(
        issues,
        `Use recommended has no readable values: ${JSON.stringify(label)}`,
      );
    } else if (await saveSettings(page)) {
      const repo = readConfig().repos?.[REPO];
      if (
        repo?.ghConcurrent !== Number(match[1]) ||
        repo?.aiConcurrent !== Number(match[2])
      ) {
        addSettingsIssue(
          issues,
          `Use recommended showed ${match[1]} · ${match[2]} but saved ${repo?.ghConcurrent} · ${repo?.aiConcurrent}`,
        );
      }
    }
  }
  await openSettings(page, base);
}

/** Reset drops the repo's Speed override. */
async function checkSpeedReset(
  page: import("playwright").Page,
  base: string,
  issues: Issue[],
): Promise<void> {
  const reset = resetButton(page);
  const ghSeg = settingsSegment(page, "GitHub requests at once");
  if ((await reset.count()) === 1) {
    await reset.click();
    await sleep(300);
    await saveSettings(page);
    const repo = readConfig().repos?.[REPO];
    if (repo?.ghConcurrent !== undefined || repo?.aiConcurrent !== undefined) {
      addSettingsIssue(
        issues,
        `Reset left the repo Speed override: ${JSON.stringify({
          gh: repo?.ghConcurrent,
          ai: repo?.aiConcurrent,
        })}`,
      );
    }
    await openSettings(page, base);
    if ((await ghSeg.count()) > 0) {
      const selected = await ghSeg
        .locator('button[aria-pressed="true"]')
        .first()
        .innerText()
        .catch(() => "");
      if (!selected.trim().startsWith("2")) {
        addSettingsIssue(
          issues,
          `after Reset the GitHub segment shows ${JSON.stringify(selected)}, want the default 2`,
        );
      }
    }
  }
}

/** Custom reveals the cron field and an invalid cron shows a reason. */
async function checkCustomCron(
  page: import("playwright").Page,
  issues: Issue[],
): Promise<void> {
  const scheduled = settingsSegment(page, "Scheduled sync");
  const custom = scheduled.getByRole("button", {
    name: "Custom",
    exact: true,
  });
  const cron = page.locator("#cron");
  await custom.click();
  await sleep(200);
  if (!(await cron.isVisible())) {
    addSettingsIssue(issues, "choosing Custom does not reveal the cron field");
  }
  const issuesBefore = issues.length;
  await cron.fill("not a cron");
  if (await saveSettings(page)) {
    const reason = await page
      .locator("[data-fail], #toasts")
      .innerText()
      .catch(() => "");
    if (!/cron|field|minute|hour/i.test(reason)) {
      addSettingsIssue(issues, "an invalid custom cron showed no reason");
    }
  }
  for (let index = issues.length - 1; index >= issuesBefore; index--) {
    const issue = issues[index]!;
    if (issue.kind === "console" && issue.text.includes("422")) {
      issues.splice(index, 1);
    }
  }
}

/** The Weekly choice saves a valid cron and stays selected. */
async function checkWeeklySchedule(
  page: import("playwright").Page,
  base: string,
  issues: Issue[],
): Promise<void> {
  const weekly = settingsSegment(page, "Scheduled sync").getByRole("button", {
    name: "Weekly",
    exact: true,
  });
  if ((await weekly.count()) === 1) {
    await weekly.click();
    if (await saveSettings(page)) {
      const saved = readConfig().repos?.[REPO]?.remakeCron;
      if (!saved) {
        addSettingsIssue(issues, "choosing Weekly did not save a cron");
      } else {
        try {
          parseRemakeCron(saved);
        } catch (error) {
          addSettingsIssue(
            issues,
            `the saved Weekly cron is invalid: ${String(error)}`,
          );
        }
      }
    }
    await openSettings(page, base);
    const selectedWeekly = settingsSegment(page, "Scheduled sync").getByRole(
      "button",
      {
        name: "Weekly",
        exact: true,
      },
    );
    if (!(await isPressed(selectedWeekly))) {
      addSettingsIssue(
        issues,
        "the saved Weekly schedule is not selected after reload",
      );
    }
  }
}

/** Scheduled sync offers its four choices and saves them. */
async function checkScheduledSync(
  page: import("playwright").Page,
  base: string,
  issues: Issue[],
): Promise<void> {
  const scheduled = settingsSegment(page, "Scheduled sync");
  if ((await scheduled.count()) === 0) {
    addSettingsIssue(
      issues,
      "Scheduled sync has no Off/Daily/Weekly/Custom segment",
    );
  } else {
    for (const label of ["Off", "Daily", "Weekly", "Custom"]) {
      if (
        (await scheduled
          .getByRole("button", { name: label, exact: true })
          .count()) === 0
      ) {
        addSettingsIssue(issues, `Scheduled sync has no ${label} choice`);
      }
    }
    const custom = scheduled.getByRole("button", {
      name: "Custom",
      exact: true,
    });
    const cron = page.locator("#cron");
    if ((await custom.count()) === 1 && (await cron.count()) === 1) {
      await checkCustomCron(page, issues);
      await openSettings(page, base);
      await checkWeeklySchedule(page, base, issues);
    }
  }
}

/** Blocking offers the severity mode and saves it. */
async function checkBlockingMode(
  page: import("playwright").Page,
  base: string,
  issues: Issue[],
): Promise<void> {
  const blocking = page.locator(
    'xpath=//*[text()[contains(.,"The model says so")]]/ancestor::div[contains(@class,"seg")][1]',
  );
  if ((await blocking.count()) === 0) {
    addSettingsIssue(issues, "blocking has no model/severity segment");
  } else {
    const severity = blocking.getByRole("button", {
      name: "Severity is Critical or High",
      exact: true,
    });
    if ((await severity.count()) === 0) {
      addSettingsIssue(
        issues,
        "blocking has no Severity is Critical or High choice",
      );
    }
    if (!(await page.content()).includes("--review-blocking=model|severity")) {
      addSettingsIssue(
        issues,
        "blocking has no --review-blocking=model|severity hint",
      );
    }
    if ((await severity.count()) === 1) {
      await severity.click();
      if (await saveSettings(page)) {
        const config = readConfig();
        const repo = (config.repos?.[REPO] ?? {}) as Record<string, unknown>;
        const mode = repo.reviewBlocking ?? config.reviewBlocking;
        if (mode !== "severity") {
          addSettingsIssue(
            issues,
            `saving severity stored ${JSON.stringify(mode)}`,
          );
        }
      }
    }
    await openSettings(page, base);
    const selectedSeverity = page
      .locator(
        'xpath=//*[text()[contains(.,"The model says so")]]/ancestor::div[contains(@class,"seg")][1]',
      )
      .getByRole("button", {
        name: "Severity is Critical or High",
        exact: true,
      });
    if (!(await isPressed(selectedSeverity))) {
      addSettingsIssue(
        issues,
        "the saved severity blocking mode is not selected after reload",
      );
    }
  }
}

/** The policy card offers its choices and saves Trusted authors. */
async function checkPolicyCard(
  page: import("playwright").Page,
  base: string,
  issues: Issue[],
): Promise<void> {
  const policy = page.locator('.card:has-text("Who gets a review")').first();
  for (const label of ["Everyone", "Trusted authors", "Only when asked"]) {
    if ((await policy.getByText(label, { exact: true }).count()) === 0) {
      addSettingsIssue(issues, `the policy card has no ${label} choice`);
    }
  }
  const policyText = await policy.innerText().catch(() => "");
  if (!/Default|Overridden/.test(policyText)) {
    addSettingsIssue(
      issues,
      "the policy card has no Default or Overridden badge",
    );
  }
  const trustedRadio = policy.locator(
    'label:has-text("Trusted authors") input[type="radio"]',
  );
  const trustedButton = policy.getByRole("button", {
    name: "Trusted authors",
    exact: true,
  });
  let choseTrusted = false;
  if ((await trustedRadio.count()) > 0) {
    await trustedRadio.first().check();
    choseTrusted = true;
  } else if ((await trustedButton.count()) > 0) {
    await trustedButton.first().click();
    choseTrusted = true;
  }
  if (!choseTrusted) {
    addSettingsIssue(issues, "the Trusted authors policy choice is not usable");
  } else if (await saveSettings(page)) {
    const db = sandboxDatabase();
    try {
      const stored =
        db
          .prepare<{ review_policy_json: string | null }>(
            "SELECT review_policy_json FROM repos WHERE full_name = ?",
          )
          .get(REPO)?.review_policy_json ?? "";
      if (!stored.includes("trusted-auto")) {
        addSettingsIssue(
          issues,
          `saving Trusted authors stored ${JSON.stringify(stored)}`,
        );
      }
    } finally {
      db.close();
    }
  }
  await openSettings(page, base);
  const reloadedPolicy = page
    .locator('.card:has-text("Who gets a review")')
    .first();
  const checkedRadio = reloadedPolicy.locator(
    'label:has-text("Trusted authors") input[type="radio"]:checked',
  );
  const checkedButton = reloadedPolicy.locator(
    'button[aria-pressed="true"]:has-text("Trusted authors")',
  );
  if (
    (await checkedRadio.count()) === 0 &&
    (await checkedButton.count()) === 0
  ) {
    addSettingsIssue(
      issues,
      "the saved Trusted authors policy is not selected after reload",
    );
  }
}

/** A free model warns above AI 1 and still lets it be saved. */
async function checkFreeModelWarning(
  page: import("playwright").Page,
  base: string,
  issues: Issue[],
): Promise<void> {
  await writeUserConfig({
    ai: "openrouter",
    lowModel: "deepseek/deepseek-chat-v3.1:free",
    highModel: "paid/high",
  });
  await writeRepoConfig(REPO, { aiConcurrent: 2 });
  await openSettings(page, base);
  const freeWarning = page.getByText(
    /Free OpenRouter models hit rate limits|free OpenRouter model is in use/i,
  );
  if ((await freeWarning.count()) === 0) {
    addSettingsIssue(
      issues,
      "AI 2 with a free OpenRouter model shows no warning",
    );
  }
  const aiSegment = settingsSegment(page, "AI calls at once");
  if ((await aiSegment.count()) > 0) {
    const one = aiSegment.getByRole("button", { name: "1", exact: true });
    if ((await one.count()) === 1) {
      await one.click();
      await sleep(200);
      if (
        (await page
          .getByText(
            /Free OpenRouter models hit rate limits|free OpenRouter model is in use/i,
          )
          .count()) > 0
      ) {
        addSettingsIssue(
          issues,
          "the free-model warning did not clear at AI 1",
        );
      }
      const two = aiSegment.getByRole("button", { name: "2", exact: true });
      if ((await two.count()) === 1) {
        await two.click();
        if (await saveSettings(page)) {
          const saved = readConfig().repos?.[REPO]?.aiConcurrent;
          if (saved !== 2) {
            addSettingsIssue(
              issues,
              `the free-model warning blocked saving AI 2 (saved ${saved})`,
            );
          }
        }
      }
    }
  }
}

/** The repository settings controls the mock shows: Speed, scheduled sync,
 * blocking, the policy choices and the single Save footer. Every check records
 * an issue instead of throwing, so one missing card still reports the rest. */
async function checkRepoSettingsVision(
  page: import("playwright").Page,
  base: string,
  issues: Issue[],
): Promise<void> {
  await writeUserConfig({
    auth: "gh",
    ai: "openrouter",
    lowModel: "paid/low",
    highModel: "paid/high",
    defaults: { ghConcurrent: 2, aiConcurrent: 4 },
  });
  await writeRepoConfig(REPO, { ghConcurrent: 8, aiConcurrent: 6 });
  await openSettings(page, base);

  await checkSettingsSections(page, issues);
  await checkSpeedCard(page, issues);
  await checkUseRecommended(page, base, issues);
  await checkSpeedReset(page, base, issues);
  await checkScheduledSync(page, base, issues);
  await checkBlockingMode(page, base, issues);
  await checkPolicyCard(page, base, issues);
  await checkFreeModelWarning(page, base, issues);
}

try {
  const base = await sample.start();
  console.log(`serve up on ${base}`);

  const browser = await chromium.launch();
  const issues: Issue[] = [];
  try {
    const page = await browser.newPage();
    // Derive the path from the live URL instead of a loop variable: the
    // post-login redirect lands on `/` before the loop starts, and a stale
    // label would blame the login page for an error on home.
    const pathOf = (): string => {
      try {
        return new URL(page.url()).pathname;
      } catch {
        return page.url();
      }
    };
    const visionShot = async (name: string): Promise<void> => {
      const dir = process.env.SMOKE_SHOTS;
      if (dir) {
        await page.screenshot({
          path: join(dir, `${name}.png`),
          fullPage: true,
        });
      }
    };
    const contrastCheck = async (path: string): Promise<void> => {
      const name =
        path === "/"
          ? "home"
          : path === "/settings/ai"
            ? "settings-ai"
            : "repo-settings";
      for (const theme of ["light", "dark"] as const) {
        await page.evaluate((dark) => {
          document.documentElement.dataset.theme = dark ? "dark" : "light";
        }, theme === "dark");
        await sleep(120);
        const data = (await page.evaluate(() => {
          const lum = (rgb: string): number => {
            const parts = (rgb.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
            const channel = (value: number): number => {
              const v = value / 255;
              return v <= 0.03928
                ? v / 12.92
                : Math.pow((v + 0.055) / 1.055, 2.4);
            };
            return (
              0.2126 * channel(parts[0] ?? 0) +
              0.7152 * channel(parts[1] ?? 0) +
              0.0722 * channel(parts[2] ?? 0)
            );
          };
          const ratio = (a: string, b: string): number => {
            const first = lum(a);
            const second = lum(b);
            const light = Math.max(first, second);
            const dark = Math.min(first, second);
            return (light + 0.05) / (dark + 0.05);
          };
          const composite = (fg: string, bg: string): string => {
            const f = (fg.match(/[\d.]+/g) ?? []).map(Number);
            const b = (bg.match(/[\d.]+/g) ?? []).map(Number);
            const alpha = f[3] ?? 1;
            const channel = (index: number): number =>
              Math.round(
                (f[index] ?? 0) * alpha + (b[index] ?? 0) * (1 - alpha),
              );
            return `rgb(${channel(0)}, ${channel(1)}, ${channel(2)})`;
          };
          const pick = (sel: string) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const style = getComputedStyle(el);
            let bg = style.backgroundColor;
            const card = el.closest(".card");
            const base = card
              ? getComputedStyle(card).backgroundColor
              : getComputedStyle(document.body).backgroundColor;
            const alpha = Number((bg.match(/[\d.]+/g) ?? [])[3] ?? 1);
            if (bg === "rgba(0, 0, 0, 0)" || bg === "transparent") bg = base;
            else if (alpha < 1) bg = composite(bg, base);
            const borderWidth = Math.max(
              parseFloat(style.borderTopWidth),
              parseFloat(style.borderRightWidth),
              parseFloat(style.borderBottomWidth),
              parseFloat(style.borderLeftWidth),
            );
            const borderColor = style.borderBottomColor;
            return {
              bg,
              fg: style.color,
              ratio: ratio(style.color, bg),
              bgLum: lum(bg),
              borderColor,
              borderWidth,
              borderRatio: ratio(borderColor, bg),
              borderLum: lum(borderColor),
            };
          };
          return {
            primary: pick(".primary"),
            btn: pick("button.btn"),
            input: pick('input:not([type="checkbox"]):not([type="radio"])'),
            select: pick("select"),
            hint: pick(".hint"),
            help: pick(".help"),
            ft: pick(".card .ft"),
            stepN: pick(".steps .n"),
            stepLi: pick(".steps li"),
            th: pick("th"),
          };
        })) as Record<
          string,
          {
            bg: string;
            fg: string;
            ratio: number;
            bgLum: number;
            borderColor: string;
            borderWidth: number;
            borderRatio: number;
            borderLum: number;
          } | null
        >;
        for (const [label, item] of Object.entries(data)) {
          if (!item) continue;
          if (item.ratio < 4.5) {
            issues.push({
              path,
              kind: "text",
              text: `${theme} ${label} contrast ${item.ratio.toFixed(2)} is below 4.5`,
            });
          }
          if (
            theme === "dark" &&
            (label === "input" || label === "select" || label === "ft") &&
            item.bgLum > 0.3
          ) {
            issues.push({
              path,
              kind: "text",
              text: `${theme} ${label} background is too bright`,
            });
          }
          if (
            theme === "dark" &&
            (label === "input" || label === "select") &&
            item.borderWidth > 0 &&
            item.borderRatio < 1.5
          ) {
            issues.push({
              path,
              kind: "text",
              text: `${theme} ${label} border contrast ${item.borderRatio.toFixed(2)} is too low`,
            });
          }
          if (
            theme === "dark" &&
            (label === "hint" || label === "help") &&
            item.ratio < 4.5
          ) {
            issues.push({
              path,
              kind: "text",
              text: `${theme} ${label} contrast ${item.ratio.toFixed(2)} is below 4.5`,
            });
          }
          if (theme === "dark" && label === "stepN" && item.bgLum > 0.3) {
            issues.push({
              path,
              kind: "text",
              text: `${theme} setup number circle is too bright`,
            });
          }
          if (
            theme === "dark" &&
            label === "stepLi" &&
            item.borderWidth > 0 &&
            item.borderLum > 0.3
          ) {
            issues.push({
              path,
              kind: "text",
              text: `${theme} setup separator is too bright`,
            });
          }
          if (theme === "dark" && label === "th" && item.bgLum > 0.3) {
            issues.push({
              path,
              kind: "text",
              text: `${theme} table header is too bright`,
            });
          }
        }
        if (process.env.SMOKE_SHOTS) {
          await page.screenshot({
            path: join(process.env.SMOKE_SHOTS, `${name}-${theme}.png`),
            fullPage: true,
          });
        }
      }
      await page.evaluate(
        () => (document.documentElement.dataset.theme = "light"),
      );
    };
    // One listener for the whole run, plus a per-navigation set of failed
    // requests so each page is judged on its own.
    let failedRequests = new Set<string>();
    page.on("console", (message) => {
      if (message.type() === "error") {
        issues.push({ path: pathOf(), kind: "console", text: message.text() });
      }
    });
    page.on("pageerror", (error) => {
      issues.push({
        path: pathOf(),
        kind: "pageerror",
        text: error.message,
      });
    });
    page.on("requestfailed", (request) => {
      failedRequests.add(request.url());
    });

    await page.goto(`${base}/login`, { waitUntil: "load" });
    await page.fill('input[name="password"]', PASSWORD);
    await Promise.all([
      page.waitForURL(`${base}/`, { timeout: 15_000 }),
      page.click('button[type="submit"]'),
    ]);
    console.log("signed in");

    for (const path of [...PAGES, ...REPO_PAGES]) {
      failedRequests = new Set<string>();
      const response = await page.goto(`${base}${path}`, {
        waitUntil: "load",
      });
      if (response && response.status() !== 200) {
        throw new Error(`${path} returned ${response.status()}`);
      }
      // Inline and deferred page scripts settle a tick after `load`.
      await sleep(400);
      for (const url of failedRequests) {
        issues.push({
          path,
          kind: "console",
          text: `request failed: ${url}`,
        });
      }
      if (path === "/settings") {
        const list =
          (await page.locator("#remote-token-list").textContent()) ?? "";
        if (list.includes("Could not load tokens.")) {
          issues.push({
            path,
            kind: "text",
            text: "Could not load tokens.",
          });
        }
      }
      if (path === "/settings") {
        const boxes = await page
          .locator('input[type="checkbox"]:not([role="switch"])')
          .evaluateAll((inputs) =>
            // A box in a closed part of a form has no layout to measure.
            inputs
              .filter((input) => input.checkVisibility())
              .map((input) => {
                const box = input.getBoundingClientRect();
                const label = input.closest("label");
                const range = document.createRange();
                range.selectNodeContents(label ?? input);
                const line = range.getBoundingClientRect();
                const middle = box.top + box.height / 2;
                return {
                  id: input.id,
                  width: box.width,
                  sameLine: middle >= line.top && middle <= line.bottom,
                  textOnBoxLine:
                    label !== null && line.height < box.height * 2.5,
                };
              }),
          );
        if (boxes.length === 0) {
          issues.push({ path, kind: "text", text: "no checkbox found" });
        }
        // A switch is a checkbox drawn 32px by 20px, so it is not held to the
        // checkbox size above, it is held to its own.
        const switches = await page
          .locator('input.switch[role="switch"]')
          .evaluateAll((inputs) =>
            inputs.map((input) => {
              const box = input.getBoundingClientRect();
              return { id: input.id, width: box.width, height: box.height };
            }),
          );
        for (const item of switches) {
          if (Math.round(item.width) !== 32 || Math.round(item.height) !== 20) {
            issues.push({
              path,
              kind: "text",
              text: `switch #${item.id} is ${Math.round(item.width)}x${Math.round(item.height)}px, want 32x20`,
            });
          }
        }
        for (const box of boxes) {
          if (box.width >= 32 || !box.sameLine || !box.textOnBoxLine) {
            issues.push({
              path,
              kind: "text",
              text: `checkbox #${box.id} is ${Math.round(box.width)}px wide or off its label line`,
            });
          }
        }
      }
      // The seeded PR carries a real $0.00 review and an unknown-cost one:
      // the page must show both, and never turn the unknown one
      // into the same $0.00 as the free one.
      if (
        [
          "/activity",
          "/analytics",
          `/repos/${REPO}`,
          `/repos/${REPO}/pulls`,
          `/repos/${REPO}/pulls/7`,
        ].includes(path)
      ) {
        const body = await page.locator("body").innerText();
        if (!body.includes("unknown")) {
          issues.push({
            path,
            kind: "text",
            text: "an unknown-cost review is missing its unknown label",
          });
        }
      }
      if (path === `/repos/${REPO}/pulls/7`) {
        const body = await page.locator("body").innerText();
        if (!body.includes("$0.00")) {
          issues.push({
            path,
            kind: "text",
            text: "the free review's real $0.00 did not render",
          });
        }
      }
      if (path === "/") await visionShot("home");
      if (path === "/") await contrastCheck(path);
      if (path === "/analytics") await visionShot("usage");
      if (path === "/activity") await visionShot("activity");
      if (path === `/repos/${REPO}`) await visionShot("repo");
      if (path === `/repos/${REPO}/settings`) {
        await visionShot("repo-settings");
      }
      if (path === "/findings") await visionShot("findings");
      if (path === `/repos/${REPO}/pulls/7`) await visionShot("pr");
      if (path === `/repos/${REPO}/pushes`) await visionShot("pushes");
      console.log(`visited ${path}`);
    }

    // --- Tables that must fit their card at desktop width: Usage By model
    // and the Findings list never scroll sideways.
    await page.setViewportSize({ width: 1280, height: 800 });
    for (const [path, selector] of [
      ["/usage", ".usage-pair > .card:first-child .card-body"],
      [`/repos/${REPO}/findings?state=all`, ".card .card-body.flush"],
    ] as const) {
      await page.goto(`${base}${path}`, { waitUntil: "load" });
      await sleep(150);
      const overflow = await page.evaluate((sel) => {
        const box = document.querySelector(sel);
        return box ? box.scrollWidth - box.clientWidth : -1;
      }, selector);
      if (overflow !== 0) {
        issues.push({
          path,
          kind: "text",
          text: `${selector} scrolls sideways by ${overflow}px at 1280px`,
        });
      }
    }
    // A finding title with a long name in code wraps: neither Findings page
    // scrolls sideways, at desktop or phone width.
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      for (const path of [
        "/findings?state=all",
        `/repos/${REPO}/findings?state=all`,
      ]) {
        await page.goto(`${base}${path}`, { waitUntil: "load" });
        await sleep(150);
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        if (overflow > 1) {
          issues.push({
            path,
            kind: "text",
            text: `the page scrolls sideways by ${overflow}px at ${width}px`,
          });
        }
      }
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    console.log("wide tables fit at desktop width");

    // --- Usage: the daily cost bars stand on one baseline, and a dearer day
    // is a taller bar. Only a browser can see where a bar ends up.
    await checkCostBars(page, base, issues);
    console.log("cost bars stand on the baseline");

    await checkHeadlessCard(page, base, issues);
    console.log("a card without a heading keeps its top padding");

    // --- Server page: the status rows describe this process, not just the
    // saved config. The port and data directory are unique to this sandbox.
    await page.goto(`${base}/settings/server`, { waitUntil: "load" });
    await sleep(250);
    const serverRows = await page.evaluate(() => {
      const rows: Record<string, string> = {};
      document.querySelectorAll("dt").forEach((dt) => {
        const dd = dt.nextElementSibling;
        if (dd && dd.tagName === "DD") {
          rows[(dt.textContent ?? "").trim()] = (dd.textContent ?? "").trim();
        }
      });
      document.querySelectorAll("tr").forEach((tr) => {
        const cells = tr.querySelectorAll("td");
        if (cells.length === 2) {
          rows[(cells[0]!.textContent ?? "").trim()] = (
            cells[1]!.textContent ?? ""
          ).trim();
        }
      });
      return rows;
    });
    const expectedDataDir = join(env.XDG_CACHE_HOME ?? "", "co-maintainer");
    for (const [label, value] of [
      ["Version", VERSION],
      ["Port", new URL(base).port],
      ["Behind a proxy", "No"],
      ["Data", expectedDataDir],
    ] as const) {
      const actual = serverRows[label];
      if (actual === undefined) {
        issues.push({
          path: "/settings/server",
          kind: "text",
          text: `the server page has no ${label} row`,
        });
      } else if (!actual.includes(value)) {
        issues.push({
          path: "/settings/server",
          kind: "text",
          text: `${label} shows ${JSON.stringify(actual)}, want ${JSON.stringify(value)}`,
        });
      }
    }
    for (const id of ["max-jobs", "queue-age", "remote-tool-chars"]) {
      if ((await page.locator(`#${id}`).count()) !== 1) {
        issues.push({
          path: "/settings/server",
          kind: "text",
          text: `the server page lost the #${id} field`,
        });
      }
    }
    await page.fill("#max-jobs", "-1");
    await page.click("#save-server");
    let sawLimitReason = true;
    try {
      await page.waitForFunction(
        () => {
          const box = document.querySelector("#server [data-fail]");
          return Boolean(
            box && /positive whole number/i.test(box.textContent ?? ""),
          );
        },
        null,
        { timeout: 2000 },
      );
    } catch {
      sawLimitReason = false;
    }
    if (!sawLimitReason) {
      issues.push({
        path: "/settings/server",
        kind: "text",
        text: "an invalid job limit did not show its reason",
      });
    }
    if ((await page.locator("#toasts").innerText()).includes("Saved")) {
      issues.push({
        path: "/settings/server",
        kind: "text",
        text: "an invalid job limit showed Saved",
      });
    }
    await page.fill("#max-jobs", "2");
    await page.click("#save-server");
    let sawSavedLimit = true;
    try {
      await page.waitForFunction(
        () =>
          (document.querySelector("#toasts")?.textContent ?? "").includes(
            "Saved",
          ),
        null,
        { timeout: 3000 },
      );
    } catch {
      sawSavedLimit = false;
    }
    if (!sawSavedLimit) {
      issues.push({
        path: "/settings/server",
        kind: "text",
        text: "a valid job limit did not save",
      });
    }
    await page.reload({ waitUntil: "load" });
    if ((await page.locator("#max-jobs").inputValue()) !== "2") {
      issues.push({
        path: "/settings/server",
        kind: "text",
        text: "the saved job limit did not round-trip",
      });
    }
    console.log("server page runtime values work");

    // --- Document viewer: markdown, Copy, Download, missing documents and a
    // long code block. All three read paths must start from the same file.
    const docPath = `/repos/${REPO}/knowledge?view=guide`;
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${base}${docPath}`, { waitUntil: "load" });
    await sleep(300);
    const docState = await page.evaluate(() => {
      const source = document.querySelector('[data-doc-source="guide"]');
      const download = document.querySelector('a[data-doc-download="guide"]');
      return {
        markdown: Boolean(document.querySelector(".markdown")),
        heading: document.querySelector(".markdown h2")?.textContent ?? "",
        strong: document.querySelector(".markdown strong")?.textContent ?? "",
        code: document.querySelector(".markdown code")?.textContent ?? "",
        copy: Boolean(document.querySelector('[data-copy-doc="guide"]')),
        source: source?.textContent ?? "",
        download: download?.getAttribute("href") ?? "",
      };
    });
    if (!docState.markdown) {
      issues.push({
        path: docPath,
        kind: "text",
        text: "the document is not rendered as markdown",
      });
    }
    if (docState.heading !== "Review guide") {
      issues.push({
        path: docPath,
        kind: "text",
        text: `the markdown heading is ${JSON.stringify(docState.heading)}`,
      });
    }
    if (docState.strong !== "helpers") {
      issues.push({
        path: docPath,
        kind: "text",
        text: "the markdown bold is missing",
      });
    }
    if (docState.code !== "id") {
      issues.push({
        path: docPath,
        kind: "text",
        text: "the markdown inline code is missing",
      });
    }
    if (!docState.copy) {
      issues.push({
        path: docPath,
        kind: "text",
        text: "the document has no Copy control",
      });
    } else {
      await page.evaluate(() => {
        (window as unknown as Record<string, string>).__copied = "";
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: (text: string) => {
              (window as unknown as Record<string, string>).__copied = text;
              return Promise.resolve();
            },
          },
        });
      });
      await page.click('[data-copy-doc="guide"]');
      await sleep(200);
      const copied = await page.evaluate(
        () =>
          (window as unknown as Record<string, string | undefined>).__copied,
      );
      if (copied !== GUIDE) {
        issues.push({
          path: docPath,
          kind: "text",
          text: "Copy copied a different text than the raw document",
        });
      }

      await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText: () => Promise.reject(new Error("denied")) },
        });
        document.execCommand = () => false;
        const host = document.getElementById("toasts");
        if (host) host.replaceChildren();
      });
      await page.click('[data-copy-doc="guide"]');
      await sleep(300);
      const toastText = await page.locator("#toasts").innerText();
      if (
        !/copy failed|could not copy|copy did not work|clipboard.*(failed|unavailable|blocked)/i.test(
          toastText,
        )
      ) {
        issues.push({
          path: docPath,
          kind: "text",
          text: "a failed copy was not reported",
        });
      }
      if (/\bCopied\b/.test(toastText)) {
        issues.push({
          path: docPath,
          kind: "text",
          text: "a failed copy still showed Copied",
        });
      }
    }
    if (!docState.source) {
      issues.push({
        path: docPath,
        kind: "text",
        text: "the document has no raw Copy source",
      });
    } else if (docState.source !== GUIDE) {
      issues.push({
        path: docPath,
        kind: "text",
        text: "the Copy source differs from the raw document",
      });
    }
    if (!docState.download) {
      issues.push({
        path: docPath,
        kind: "text",
        text: "the document has no Download link",
      });
    } else {
      const download = await page.request.get(
        new URL(docState.download, base).toString(),
      );
      const headers = download.headers();
      const body = await download.text();
      if (download.status() !== 200) {
        issues.push({
          path: docPath,
          kind: "text",
          text: `Download returned ${download.status()}`,
        });
      }
      if (!/^text\/markdown\b/i.test(headers["content-type"] ?? "")) {
        issues.push({
          path: docPath,
          kind: "text",
          text: `Download content type is ${JSON.stringify(headers["content-type"])}`,
        });
      }
      if (
        !/filename="?PR_REVIEW_GUIDE\.md"?/i.test(
          headers["content-disposition"] ?? "",
        )
      ) {
        issues.push({
          path: docPath,
          kind: "text",
          text: `Download filename is ${JSON.stringify(headers["content-disposition"])}`,
        });
      }
      if (body !== GUIDE) {
        issues.push({
          path: docPath,
          kind: "text",
          text: "Download content differs from the document",
        });
      }
    }

    const missingDoc = await page.goto(
      `${base}/repos/${REPO}/knowledge?view=missing`,
      { waitUntil: "load" },
    );
    if (!missingDoc || missingDoc.status() !== 404) {
      issues.push({
        path: "/repos/acme/widgets/knowledge?view=missing",
        kind: "text",
        text: `a missing document returned ${missingDoc?.status()}`,
      });
    }
    const traversalDoc = await page.goto(
      `${base}/repos/${REPO}/knowledge?view=${encodeURIComponent("../../../../etc/passwd")}`,
      { waitUntil: "load" },
    );
    if (!traversalDoc || traversalDoc.status() !== 404) {
      issues.push({
        path: "/repos/acme/widgets/knowledge?view=traversal",
        kind: "text",
        text: `a path outside the repository returned ${traversalDoc?.status()}`,
      });
    }

    await page.setViewportSize({ width: 375, height: 800 });
    await page.goto(`${base}${docPath}`, { waitUntil: "load" });
    await sleep(300);
    const docOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    if (docOverflow > 1) {
      issues.push({
        path: docPath,
        kind: "text",
        text: `the document overflows horizontally at 375px by ${docOverflow}px`,
      });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    console.log("document view copy and download work");

    // Component gallery (A1). It only exists with `--debug`, so it proves the
    // icon sprite resolves and the two themes are genuinely different, and it
    // is the surface the visual baseline is captured from.
    await page.goto(`${base}/__ui`, { waitUntil: "load" });
    await sleep(400);
    const spriteProblem = await page.evaluate(() => {
      const symbol = document.querySelector("#i-git-pull-request");
      const use = document.querySelector('use[href="#i-git-pull-request"]');
      if (!symbol || !use) return "the sprite or a use is missing";
      const box = use.getBoundingClientRect();
      if (box.width < 1 || box.height < 1) return "the icon did not paint";
      return "";
    });
    if (spriteProblem) {
      issues.push({ path: "/__ui", kind: "text", text: spriteProblem });
    }
    const theme = await page.evaluate(() => {
      const light = getComputedStyle(document.body).backgroundColor;
      document.documentElement.dataset.theme = "dark";
      const dark = getComputedStyle(document.body).backgroundColor;
      document.documentElement.dataset.theme = "light";
      return { light, dark };
    });
    if (!theme.light || theme.light === theme.dark) {
      issues.push({
        path: "/__ui",
        kind: "text",
        text: "light and dark do not use different backgrounds",
      });
    }

    // The shared Copy control must copy the visible code, and a rejected
    // clipboard must be reported instead of claiming success.
    const codeCopy = page.locator("[data-copy]").first();
    if ((await codeCopy.count()) === 0) {
      issues.push({
        path: "/__ui",
        kind: "text",
        text: "the component gallery has no Copy control",
      });
    } else {
      const codeText = await codeCopy.evaluate((button) => {
        const box = button.closest(".code-wrap");
        return box?.querySelector("code")?.textContent ?? "";
      });
      await page.evaluate(() => {
        (window as unknown as Record<string, string>).__copied = "";
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: (text: string) => {
              (window as unknown as Record<string, string>).__copied = text;
              return Promise.resolve();
            },
          },
        });
      });
      await codeCopy.click();
      await sleep(200);
      const copiedCode = await page.evaluate(
        () =>
          (window as unknown as Record<string, string | undefined>).__copied,
      );
      if (copiedCode !== codeText) {
        issues.push({
          path: "/__ui",
          kind: "text",
          text: "the code Copy control copied a different text",
        });
      }

      await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText: () => Promise.reject(new Error("denied")) },
        });
        document.execCommand = () => false;
        const host = document.getElementById("toasts");
        if (host) host.replaceChildren();
      });
      await codeCopy.click();
      await sleep(300);
      const copyToast = await page.locator("#toasts").innerText();
      if (
        !/copy failed|could not copy|copy did not work|clipboard.*(failed|unavailable|blocked)/i.test(
          copyToast,
        )
      ) {
        issues.push({
          path: "/__ui",
          kind: "text",
          text: "a failed copy was not reported",
        });
      }
      if (/\bCopied\b/.test(copyToast)) {
        issues.push({
          path: "/__ui",
          kind: "text",
          text: "a failed copy still showed Copied",
        });
      }
    }

    if (process.env.SMOKE_SHOTS) {
      await page.screenshot({
        path: join(process.env.SMOKE_SHOTS, "ui-light.png"),
        fullPage: true,
      });
      await page.evaluate(
        () => (document.documentElement.dataset.theme = "dark"),
      );
      await sleep(150);
      await page.screenshot({
        path: join(process.env.SMOKE_SHOTS, "ui-dark.png"),
        fullPage: true,
      });
      await page.evaluate(
        () => (document.documentElement.dataset.theme = "light"),
      );
    }
    console.log("component gallery renders");

    // The review policy editor, driven the way a maintainer would.
    const shot = async (name: string): Promise<void> => {
      const dir = process.env.SMOKE_SHOTS;
      if (dir)
        await page.screenshot({
          path: join(dir, `${name}.png`),
          fullPage: true,
        });
    };
    const controlIssues = async (scope: string): Promise<string[]> =>
      await page.locator(scope).evaluate((root) => {
        const problems: string[] = [];
        for (const control of root.querySelectorAll("input, select")) {
          const id = control.id;
          const named =
            control.closest("label") !== null ||
            (id !== "" && root.querySelector(`label[for="${id}"]`) !== null);
          if (!named) problems.push(`#${id || "(no id)"} has no label`);
          if (control.getAttribute("type") === "checkbox") {
            const width = control.getBoundingClientRect().width;
            if (width >= 32)
              problems.push(`checkbox #${id} is ${Math.round(width)}px wide`);
          }
        }
        return problems;
      });
    const flowHas = async (text: string): Promise<void> => {
      await page.waitForFunction(
        (wanted) =>
          document.querySelector("#policy-flow")?.textContent?.includes(wanted),
        text,
        { timeout: 5000 },
      );
    };

    // The editor is driven from the start: a repository nobody gave a policy.
    const db = sandboxDatabase();
    try {
      db.prepare(
        "UPDATE repos SET review_policy_json = NULL WHERE full_name = ?",
      ).run(REPO);
    } finally {
      db.close();
    }
    await page.goto(`${base}/repos/${REPO}/settings`, { waitUntil: "load" });
    if ((await page.locator("#policy-template").inputValue()) !== "legacy") {
      throw new Error(
        "a repository nobody gave a policy must show the simple switches",
      );
    }
    if ((await page.locator("#auto").count()) !== 1) {
      throw new Error(
        "the switches must be shown while the repository follows them",
      );
    }
    await shot("policy-legacy");

    await page.selectOption("#policy-template", "trusted-auto");
    await flowHas("Waits for a request");
    await page.click("#policy-details summary");
    await page.click("#add-rule");
    await page.fill("#r3-name", "newcomers");
    await page.check("#r3-a-FIRST_TIME_CONTRIBUTOR");
    await page.selectOption("#r3-action", "skip");
    await flowHas("author is First time contributor");
    if ((await page.locator("#policy-template").inputValue()) !== "custom") {
      throw new Error(
        "editing a rule must turn the template into custom rules",
      );
    }
    // The rule card's rows, measured in the browser: a grid rule that leaks
    // into it squeezes every field to a fraction of the card.
    const layout = await page.evaluate(() => {
      const rule = document.querySelector("#r3-name")!.closest(".rule")!;
      const inner = rule.clientWidth - 2 * 16;
      const box = (id: string) =>
        document.getElementById(`r3-${id}`)!.getBoundingClientRect();
      const row = (...ids: string[]) =>
        new Set(ids.map((id) => Math.round(box(id).top))).size === 1;
      const wide = (share: number, ...ids: string[]) =>
        ids.every((id) => box(id).width >= inner * share);
      const tick = getComputedStyle(rule.querySelector(".check")!);
      const gaps = (nodes: Element[]) =>
        nodes.slice(1).map((node, i) => {
          const above = nodes[i]!.getBoundingClientRect().bottom;
          return Math.round(node.getBoundingClientRect().top - above);
        });
      const list = rule.parentElement!;
      const listGap = Math.round(parseFloat(getComputedStyle(list).rowGap));
      return {
        "every row of the card is spaced alike":
          new Set(gaps([...rule.children])).size === 1,
        "rules are apart by the list gap only": gaps([...list.children]).every(
          (gap) => gap === listGap,
        ),
        "Name and Then share a row": row("name", "action"),
        "Name and Then take half each": wide(0.45, "name", "action"),
        "the yes or no selects share a row": row("fork", "draft", "bot"),
        "the yes or no selects take a third each": wide(
          0.3,
          "fork",
          "draft",
          "bot",
        ),
        "labels and branches take the whole card": wide(
          0.95,
          "labels",
          "branches",
        ),
        "the line counts share a row": row("min", "max"),
        "a tick box row has no divider": tick.borderBottomWidth === "0px",
      };
    });
    for (const [rule, holds] of Object.entries(layout)) {
      if (!holds) {
        issues.push({
          path: `/repos/${REPO}/settings`,
          kind: "text",
          text: `rule card layout: ${rule} does not hold`,
        });
      }
    }
    const editorIssues = await controlIssues("#policy-card");
    for (const problem of editorIssues) {
      issues.push({
        path: `/repos/${REPO}/settings`,
        kind: "text",
        text: problem,
      });
    }
    await shot("policy-custom");

    const issuesBefore = issues.length;
    await page.fill("#p-max", "0");
    await page.waitForSelector("#policy-problem:not([hidden])", {
      timeout: 5000,
    });
    if (!(await page.locator("#save-policy").isDisabled())) {
      throw new Error("a policy the server refuses must not be saveable");
    }
    // The refusal is a 422 on purpose, and the browser logs it as a console
    // error. That one line is expected here and nowhere else.
    for (let i = issues.length - 1; i >= issuesBefore; i--) {
      if (issues[i]!.kind === "console" && issues[i]!.text.includes("422")) {
        issues.splice(i, 1);
      }
    }
    await page.fill("#p-max", "");
    await page.waitForFunction(
      () => !document.querySelector("#save-policy")?.hasAttribute("disabled"),
      null,
      { timeout: 5000 },
    );

    const perPerson = page.locator("#p-mention-pr");
    const perRepo = page.locator("#p-mention-repo");
    if (
      (await perPerson.inputValue()) !== "5" ||
      (await perRepo.inputValue()) !== "30"
    ) {
      throw new Error("the mention limits must show their defaults");
    }
    await perRepo.fill("100");

    await page.click("#save-policy");
    await page.waitForFunction(
      () => !document.querySelector("#save-policy")?.hasAttribute("disabled"),
      null,
      { timeout: 5000 },
    );
    await sleep(400);
    // Read the page again without reloading this one, which keeps the switches
    // the next steps go back to.
    const reopened = await (await page.request.get(page.url())).text();
    if (!reopened.includes('"mentionLimitPerRepo":100')) {
      throw new Error("the saved mention limit did not come back");
    }
    if ((await page.locator("#policy-template").inputValue()) !== "custom") {
      throw new Error("the saved custom policy did not come back as custom");
    }
    if (await page.locator("#auto").isVisible()) {
      throw new Error("the switches must be hidden once a policy decides");
    }
    if ((await page.locator("#r3-name").inputValue()) !== "newcomers") {
      throw new Error("the saved rule did not come back");
    }

    await page.selectOption("#policy-template", "legacy");
    await page.click("#save-policy");
    await page.waitForFunction(
      () => !document.querySelector("#save-policy")?.hasAttribute("disabled"),
      null,
      { timeout: 5000 },
    );
    await sleep(400);
    if (!(await page.locator("#auto").isVisible())) {
      throw new Error("going back to the simple switches must show them again");
    }
    console.log("review policy editor works");

    await page.goto(`${base}/settings`, { waitUntil: "load" });
    await page.selectOption("#def-policy", "trusted-auto");
    const described =
      (await page.locator("#def-policy-desc").textContent()) ?? "";
    if (!described.includes("Owners, members and collaborators")) {
      throw new Error(
        `the default policy description did not update: ${described}`,
      );
    }
    await page.click("#save-def-policy");
    await page.waitForFunction(
      () =>
        !document.querySelector("#save-def-policy")?.hasAttribute("disabled"),
      null,
      { timeout: 5000 },
    );
    await sleep(400);
    if ((await page.locator("#def-policy").inputValue()) !== "trusted-auto") {
      throw new Error("the server default policy did not stick");
    }
    console.log("server default policy works");

    await page.goto(`${base}/repos/new`, { waitUntil: "load" });
    const cliDisclosure = page
      .locator('details:has-text("CLI equivalent")')
      .first();
    if ((await cliDisclosure.count()) === 0) {
      issues.push({
        path: "/repos/new",
        kind: "text",
        text: "the add repository page has no CLI equivalent disclosure",
      });
    } else {
      const cliOpen = await cliDisclosure.evaluate(
        (element) => (element as HTMLDetailsElement).open,
      );
      if (cliOpen) {
        issues.push({
          path: "/repos/new",
          kind: "text",
          text: "the CLI equivalent is open on first load",
        });
      }
      const cliSummary = cliDisclosure.locator("summary").first();
      if ((await cliSummary.count()) === 0) {
        issues.push({
          path: "/repos/new",
          kind: "text",
          text: "the CLI equivalent disclosure has no summary",
        });
      } else {
        await cliSummary.focus();
        await page.keyboard.press("Enter");
        const opened = await cliDisclosure.evaluate(
          (element) => (element as HTMLDetailsElement).open,
        );
        if (!opened) {
          issues.push({
            path: "/repos/new",
            kind: "text",
            text: "the keyboard did not open the CLI equivalent",
          });
        }
        if (!(await cliDisclosure.innerText()).includes("co-maintainer init")) {
          issues.push({
            path: "/repos/new",
            kind: "text",
            text: "the CLI equivalent has no command",
          });
        }
      }
    }
    await page.evaluate(() => {
      // The plan step normally comes from a GitHub preview, which this
      // sandbox cannot reach, so the page is handed a plan directly.
      (window as unknown as { showPlan: (plan: unknown) => void }).showPlan({
        repo: "acme/other",
        command: "co-maintainer init acme/other",
        patch: {},
        reasons: [],
        estimate: {
          extract: 1,
          synth: 1,
          tokensIn: [1, 2],
          tokensOut: [1, 2],
          seconds: [1, 2],
          usd: null,
          estimateBasis: "history",
        },
        summary: {
          recommended: {
            label: "24 months · 3200 commits",
            time: "2h 9m-3h 34m, GitHub time decides",
            github: "8,289 calls · stays under 5,000 per hour as it runs",
            cost: "$0.38-$0.63 · 1,660 extract + 10 synth jobs",
            command: "co-maintainer init acme/other --max-pr-months=24",
          },
          faster: {
            label: "3 months · 400 commits",
            time: "29m-48m, GitHub time decides",
            github: "1,817 calls · fits in this hour's quota (3,374 left)",
            cost: "$0.11-$0.19 · learns from 3 months of review history instead of 24",
            command: "co-maintainer init acme/other --max-pr-months=3",
            fits: false,
          },
          review: "median $0.0991 · 187 changed lines",
          basis:
            "typical job sizes measured on a sample repository, an estimate, not a bill",
        },
      });
    });
    const estimateStats = await page.locator("#plan .stat").count();
    if (estimateStats !== 3) {
      throw new Error(
        `expected the time, GitHub and cost figures of the plan, found ${estimateStats}`,
      );
    }
    const planText = await page.locator("#plan").innerText();
    if (!planText.includes("29m-48m") || !planText.includes("$0.11-$0.19")) {
      throw new Error("the faster estimate is missing");
    }
    if (
      !(await page.locator("#plan").innerText()).includes("--max-pr-months=3")
    ) {
      throw new Error("the faster option's command is missing");
    }
    const radios = await page.locator('input[name="policy"]').count();
    if (radios !== 3)
      throw new Error(`expected 3 policy choices, found ${radios}`);
    if (!(await page.locator("#policy-trusted-auto").isChecked())) {
      throw new Error(
        "the server default must be pre-selected when adding a repository",
      );
    }
    for (const problem of await controlIssues("#plan")) {
      issues.push({ path: "/repos/new", kind: "text", text: problem });
    }
    // The command lines of the plan are long, so on a phone they must wrap and not push the page sideways.
    const viewBefore = page.viewportSize();
    await page.setViewportSize({ width: 375, height: 900 });
    const planOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    if (process.env.SMOKE_SHOTS) {
      await page.setViewportSize({ width: 375, height: 1500 });
      await page.locator("#plan").scrollIntoViewIfNeeded();
      await page.waitForTimeout(800); // the menu drawer finishes sliding out
      await page.screenshot({
        path: join(process.env.SMOKE_SHOTS, "repos_new_plan-light-375.png"),
      });
      await page.setViewportSize({ width: 375, height: 900 });
    }
    if (viewBefore) await page.setViewportSize(viewBefore);
    if (planOverflow > 0) {
      throw new Error(
        `the plan on Add repository scrolls sideways at 375 px by ${planOverflow} px`,
      );
    }
    console.log("add repository policy choice works");

    await page.goto(`${base}/activity`, { waitUntil: "load" });
    const reviewNow = page.locator("[data-post$='/pulls/9/review']");
    if ((await reviewNow.count()) !== 1) {
      throw new Error(
        "a pull request waiting for a request needs a Review now button",
      );
    }
    if ((await page.locator("[data-post$='/pulls/8/review']").count()) !== 0) {
      throw new Error("a skipped draft must not offer Review now");
    }
    if (!((await reviewNow.getAttribute("aria-label")) ?? "").includes("#9")) {
      throw new Error("the Review now button must name its pull request");
    }
    console.log("review now button shown");

    // --- Activity: the failed list, its row actions, bulk select and the
    // keyboard shortcuts. Nothing is clicked that would start a job.
    await page.goto(`${base}/activity?status=failed`, { waitUntil: "load" });
    await sleep(300);
    const failedRow = page.locator('tr[data-key="job:job-fail"]');
    if ((await failedRow.count()) !== 1) {
      throw new Error("the failed list misses the failed sync");
    }
    if (
      (await failedRow.locator("button", { hasText: "Retry" }).count()) !== 1
    ) {
      throw new Error("a failed row needs a Retry button");
    }
    if (
      (await failedRow.locator("button", { hasText: "Dismiss" }).count()) !== 1
    ) {
      throw new Error("a failed row needs a Dismiss button");
    }
    const bulkDismiss = page.locator('[data-bulk-action="dismiss"]');
    if (!(await bulkDismiss.isDisabled())) {
      throw new Error("bulk Dismiss must wait for a selection");
    }
    await page.keyboard.press("j");
    if ((await page.locator("tr.kb-on").count()) !== 1) {
      throw new Error("j did not move to a row");
    }
    await page.keyboard.press("x");
    if (!(await failedRow.locator("input[data-select]").isChecked())) {
      throw new Error("x did not select the row");
    }
    if (await bulkDismiss.isDisabled()) {
      throw new Error("bulk Dismiss stayed off with a failed row selected");
    }
    if (await page.locator('[data-bulk-action="retry"]').isDisabled()) {
      throw new Error("bulk Retry stayed off with a failed row selected");
    }
    await page.keyboard.press("x");
    await page.keyboard.press("?");
    if (!(await page.locator("#kb-help").isVisible())) {
      throw new Error("? did not open the shortcuts panel");
    }
    await page.keyboard.press("Escape");
    if (await page.locator("#kb-help").isVisible()) {
      throw new Error("Escape did not close the shortcuts panel");
    }
    await page.keyboard.press("/");
    const focused = await page.evaluate(() =>
      document.activeElement?.hasAttribute("data-kb-search"),
    );
    if (!focused) throw new Error("/ did not focus the search box");
    await page.keyboard.type("jk");
    if ((await page.locator("[data-kb-search]").inputValue()) !== "jk") {
      throw new Error("a shortcut fired inside the search box");
    }
    await page.goto(`${base}/activity`, { waitUntil: "load" });
    await sleep(300);
    if (
      (await page.locator('tr[data-key="job:job-rev"] .warn-mark').count()) !==
      1
    ) {
      throw new Error("a review that logged a problem has no warning mark");
    }
    await page.goto(`${base}/activity/job-rev`, { waitUntil: "load" });
    if ((await page.locator(".job-warning").count()) !== 1) {
      throw new Error("the job page does not warn about the check run");
    }
    if (
      (await page
        .locator('a[href$="/pull/7#pullrequestreview-4242"]')
        .count()) !== 1
    ) {
      throw new Error("the job page does not link the posted review");
    }
    if ((await page.locator("[data-log-clear]").count()) !== 0) {
      throw new Error("a finished job must not offer Clear");
    }
    await page.goto(`${base}/findings?state=all`, { waitUntil: "load" });
    await sleep(200);
    await page.keyboard.press("j");
    await Promise.all([
      page.waitForURL(/\/pulls\/7/, { timeout: 5_000 }),
      page.keyboard.press("Enter"),
    ]);
    // A click on a row of the Pull requests tab opens that pull request.
    await page.goto(`${base}/repos/${REPO}/pulls`, { waitUntil: "load" });
    await Promise.all([
      page.waitForURL(/\/pulls\/7$/, { timeout: 5_000 }),
      page
        .locator('tr[data-href$="/pulls/7"] td[data-label="Last reviewed"]')
        .first()
        .click(),
    ]);
    console.log("activity actions and list shortcuts work");

    // The settings search jumps to the field, and a settings page says when
    // a change is not saved yet and when it is.
    await page.goto(`${base}/settings/ai`, { waitUntil: "load" });
    await page.fill("[data-settings-search]", "concurrent jobs");
    await Promise.all([
      page.waitForURL(/\/settings\/server#max-jobs$/, { timeout: 5_000 }),
      page.keyboard.press("Enter"),
    ]);
    await sleep(300);
    if (
      (await page.evaluate(() => document.activeElement?.id)) !== "max-jobs"
    ) {
      throw new Error("the settings search did not land on the field");
    }
    const saveState = () => page.textContent("[data-save-state]");
    if ((await saveState()) !== "All changes saved") {
      throw new Error(`a fresh settings page says ${await saveState()}`);
    }
    await page.fill("#max-jobs", await page.inputValue("#max-jobs"));
    if ((await saveState()) !== "Unsaved changes") {
      throw new Error("an edited setting does not say Unsaved changes");
    }
    await page.click("#save-server");
    await page.waitForFunction(
      () =>
        document.querySelector("[data-save-state]")?.textContent ===
        "All changes saved",
      null,
      { timeout: 5_000 },
    );
    console.log("settings search and save state work");

    // The setup wizard's last step: the preview follows the options.
    await page.goto(`${base}/setup?step=look`, { waitUntil: "load" });
    await page.check('input[name="blocking"][value="severity"]');
    await page.selectOption("#look-refs", "on");
    const shown = await page
      .locator("#rv-preview .f:visible .finding-head")
      .first()
      .textContent();
    if (!shown?.includes("Blocking") || shown.includes("Not blocking")) {
      throw new Error(`the preview did not follow the blocking rule: ${shown}`);
    }
    if (
      !(await page.locator('#rv-preview [data-when-refs="on"]:visible').count())
    ) {
      throw new Error("the preview did not show the references");
    }
    await Promise.all([
      page.waitForURL(/step=repo/, { timeout: 5_000 }),
      page.click('a[rel="prev"]'),
    ]);
    console.log("setup wizard works");

    // --- Job page and live log panel: append-only, selection, tail, jump,
    // pause/resume, clear, level colors, themes and overflow. These checks are
    // red until `renderJob` renders the live panel and the client wires it.
    sample.insertRunningJob();
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${base}/activity/${RUN_JOB}`, { waitUntil: "load" });
    await sleep(500);

    const panel = page.locator("[data-log]");
    if ((await panel.count()) !== 1) {
      throw new Error("the running job page has no log panel");
    }
    const log = panel.locator(".log");
    const logLines = log.locator("p[data-seq]");
    const lineCount = (): Promise<number> => logLines.count();
    const waitForMessage = async (message: string): Promise<void> => {
      try {
        await page.waitForFunction(
          (wanted) =>
            Array.from(
              document.querySelectorAll("[data-log] .log p[data-seq] span"),
            ).some((node) => node.textContent === wanted),
          message,
          { timeout: 8000 },
        );
      } catch {
        throw new Error(`the log panel never showed: ${message}`);
      }
    };

    const initialCount = await lineCount();
    if (initialCount < 5) {
      throw new Error(
        `the log panel shows ${initialCount} lines, want at least 5`,
      );
    }
    const firstLine = await logLines.first().evaluate((line) => ({
      className: line.className,
      timestamp: line.querySelector("time")?.textContent ?? "",
      message: line.querySelector("span")?.textContent ?? "",
    }));
    if (!/^(dim|ok|warn|error)?$/.test(firstLine.className)) {
      throw new Error(`a log line has no level class: ${firstLine.className}`);
    }
    if (!/\d{2}:\d{2}:\d{2}/.test(firstLine.timestamp)) {
      throw new Error(
        `a log line has no clock timestamp: ${JSON.stringify(firstLine)}`,
      );
    }
    if (!firstLine.message) {
      throw new Error("a log line has no message");
    }
    const levels = await logLines.evaluateAll((lines) =>
      Array.from(new Set(lines.map((line) => line.className || "info"))),
    );
    for (const level of ["info", "dim", "ok", "warn", "error"]) {
      if (!levels.includes(level)) {
        throw new Error(`the log panel has no ${level} line`);
      }
    }

    const levelColors = await page.evaluate(() => {
      const found: Record<string, string> = {};
      for (const level of ["info", "dim", "ok", "warn", "error"]) {
        const line = document.querySelector(
          `[data-log] .log p${level === "info" ? ":not([class])" : `.${level}`}`,
        );
        if (!line) continue;
        const message = line.querySelector("span") ?? line;
        found[level] = getComputedStyle(message).color;
      }
      return found;
    });
    for (const level of ["info", "dim", "ok", "warn", "error"]) {
      if (!levelColors[level]) {
        throw new Error(`no ${level} line to compare colors`);
      }
    }
    if (new Set(Object.values(levelColors)).size < 5) {
      throw new Error(
        `log levels do not use distinct colors: ${JSON.stringify(levelColors)}`,
      );
    }

    await page.evaluate(() => {
      (window as unknown as Record<string, string>).__logMarker = "kept";
      document
        .querySelectorAll("[data-log] .log p[data-seq]")
        .forEach((line) => line.setAttribute("data-smoke-old", "1"));
    });
    const appendedMessage = `appended without reload ${Date.now()}`;
    appendRunningLog("info", appendedMessage);
    await waitForMessage(appendedMessage);
    if ((await lineCount()) <= initialCount) {
      throw new Error("the appended line did not reach the open panel");
    }
    const marker = await page.evaluate(
      () =>
        (window as unknown as Record<string, string | undefined>).__logMarker,
    );
    if (marker !== "kept") {
      throw new Error("the page reloaded when a log line arrived");
    }
    const oldNodes = await page
      .locator("[data-log] .log p[data-seq][data-smoke-old]")
      .count();
    if (oldNodes !== initialCount) {
      throw new Error(
        `the panel replaced its list: ${oldNodes} of ${initialCount} old lines survived`,
      );
    }

    const selectedText = await page.evaluate(() => {
      const message = document.querySelector(
        "[data-log] .log p[data-seq] span",
      );
      if (!message || !message.firstChild) return "";
      const range = document.createRange();
      range.selectNodeContents(message.firstChild);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return selection?.toString() ?? "";
    });
    if (!selectedText) {
      throw new Error("could not select text in an existing log line");
    }
    const selectionMessage = `selection stays ${Date.now()}`;
    appendRunningLog("info", selectionMessage);
    await waitForMessage(selectionMessage);
    const keptSelection = await page.evaluate(
      () => window.getSelection()?.toString() ?? "",
    );
    if (keptSelection !== selectedText) {
      throw new Error("the log append cleared the text selection");
    }

    const atBottom = (): Promise<boolean> =>
      page.evaluate(() => {
        const box = document.querySelector("[data-log] .log");
        if (!box) return false;
        return box.scrollTop + box.clientHeight >= box.scrollHeight - 4;
      });
    await page.evaluate(() => {
      const box = document.querySelector("[data-log] .log");
      if (box) box.scrollTop = box.scrollHeight;
    });
    await sleep(100);
    const tailMessage = `tail follows ${Date.now()}`;
    appendRunningLog("info", tailMessage);
    await waitForMessage(tailMessage);
    if (!(await atBottom())) {
      throw new Error("the log did not follow the bottom while at the bottom");
    }

    await page.evaluate(() => {
      const box = document.querySelector("[data-log] .log");
      if (!box) return;
      box.scrollTop = 0;
      box.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await sleep(150);
    const scrollBefore = await page.evaluate(
      () => document.querySelector("[data-log] .log")?.scrollTop ?? 0,
    );
    const scrolledUpMessage = `stays put ${Date.now()}`;
    appendRunningLog("info", scrolledUpMessage);
    await waitForMessage(scrolledUpMessage);
    await sleep(300);
    const scrollAfter = await page.evaluate(
      () => document.querySelector("[data-log] .log")?.scrollTop ?? 0,
    );
    if (Math.abs(scrollAfter - scrollBefore) > 4) {
      throw new Error(
        `the scroll position moved while scrolled up: ${scrollBefore} -> ${scrollAfter}`,
      );
    }
    const jump = page.locator("[data-log-jump]");
    if (!(await jump.isVisible())) {
      throw new Error("Jump to latest did not appear while scrolled up");
    }
    const jumpText = (await jump.textContent()) ?? "";
    if (!/Jump to latest \(\d+\)/.test(jumpText)) {
      throw new Error(`Jump to latest has no pending count: ${jumpText}`);
    }
    await jump.click();
    await sleep(200);
    if (!(await atBottom())) {
      throw new Error("Jump to latest did not go to the bottom");
    }
    if (await jump.isVisible()) {
      throw new Error("Jump to latest stayed visible after jumping");
    }
    if (/\(\d+\)/.test((await jump.textContent()) ?? "")) {
      throw new Error("Jump to latest kept its count after jumping");
    }

    const pause = page.locator("[data-log-pause]");
    await pause.click();
    await sleep(150);
    const pausedCount = await lineCount();
    const pausedMessage = `paused line ${Date.now()}`;
    appendRunningLog("info", pausedMessage);
    await sleep(2000);
    if ((await lineCount()) !== pausedCount) {
      throw new Error("Pause did not stop appending lines");
    }
    await pause.click();
    await waitForMessage(pausedMessage);

    const clear = page.locator("[data-log-clear]");
    await clear.click();
    await sleep(150);
    if ((await lineCount()) !== 0) {
      throw new Error("Clear did not empty the log view");
    }
    if (!/Running/.test(await page.locator("body").innerText())) {
      throw new Error("Clear stopped the job instead of only the view");
    }
    const afterClearMessage = `after clear ${Date.now()}`;
    appendRunningLog("info", afterClearMessage);
    await waitForMessage(afterClearMessage);

    await page.setViewportSize({ width: 375, height: 800 });
    await page.goto(`${base}/activity/${RUN_JOB}`, { waitUntil: "load" });
    await sleep(400);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    if (overflow > 1) {
      throw new Error(
        `the job page overflows horizontally at 375px by ${overflow}px`,
      );
    }

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${base}/activity/${RUN_JOB}`, { waitUntil: "load" });
    await sleep(400);
    const contrast = (): Promise<Record<string, number>> =>
      page.evaluate(() => {
        const luminance = (rgb: string): number => {
          const parts = (rgb.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
          const channel = (value: number): number => {
            const v = value / 255;
            return v <= 0.03928
              ? v / 12.92
              : Math.pow((v + 0.055) / 1.055, 2.4);
          };
          return (
            0.2126 * channel(parts[0] ?? 0) +
            0.7152 * channel(parts[1] ?? 0) +
            0.0722 * channel(parts[2] ?? 0)
          );
        };
        const ratio = (a: string, b: string): number => {
          const first = luminance(a);
          const second = luminance(b);
          const light = Math.max(first, second);
          const dark = Math.min(first, second);
          return (light + 0.05) / (dark + 0.05);
        };
        const panel = document.querySelector("[data-log] .log");
        if (!panel) return {};
        const background = getComputedStyle(panel).backgroundColor;
        const out: Record<string, number> = {};
        for (const level of ["info", "dim", "ok", "warn", "error"]) {
          const line = document.querySelector(
            `[data-log] .log p${level === "info" ? ":not([class])" : `.${level}`}`,
          );
          if (!line) continue;
          const message = line.querySelector("span") ?? line;
          out[level] = ratio(getComputedStyle(message).color, background);
        }
        return out;
      });
    const lightContrast = await contrast();
    await page.evaluate(
      () => (document.documentElement.dataset.theme = "dark"),
    );
    await sleep(150);
    const darkContrast = await contrast();
    await page.evaluate(
      () => (document.documentElement.dataset.theme = "light"),
    );
    for (const [theme, values] of [
      ["light", lightContrast],
      ["dark", darkContrast],
    ] as const) {
      for (const level of ["info", "dim", "ok", "warn", "error"]) {
        const value = values[level];
        if (value === undefined) {
          throw new Error(`the ${theme} theme has no ${level} line`);
        }
        if (value < 3) {
          throw new Error(
            `the ${theme} theme ${level} line contrast ${value.toFixed(2)} is below 3`,
          );
        }
      }
    }
    console.log("job page live log panel works");
    await visionShot("job-running");

    // --- Running job refresh, connection loss and log-panel accessibility.
    // These checks are red until the job page refreshes its stage/spent state
    // in place, reports a failed refresh, and the log panel distinguishes an
    // empty log and a broken stream.
    const jobPath = `/activity/${RUN_JOB}`;
    const jobUrl = `${base}${jobPath}`;

    await page.goto(jobUrl, { waitUntil: "load" });
    await sleep(300);
    await page.evaluate(() => {
      (window as unknown as Record<string, string>).__jobRefreshMarker = "kept";
    });
    updateRunningJobArgs({
      stages: [
        { name: "Read code", state: "done", detail: "112 files" },
        { name: "Read pull requests", state: "done", detail: "50 of 50" },
        {
          name: "Extract facts",
          state: "current",
          detail: "20 of 51",
          percent: 39,
        },
        { name: "Write the guides", state: "pending" },
      ],
      spent: 0.02,
      estimate: 0.05,
    });
    let refreshedInTime = true;
    try {
      await page.waitForFunction(
        () => {
          const items = Array.from(document.querySelectorAll(".stages li"));
          const extract = items.find((item) =>
            (item.textContent ?? "").includes("Extract facts"),
          );
          return Boolean(
            extract &&
            extract.getAttribute("data-stage-state") === "current" &&
            document.body.innerText.includes("$0.02"),
          );
        },
        null,
        { timeout: 3000 },
      );
    } catch {
      refreshedInTime = false;
    }
    if (!refreshedInTime) {
      issues.push({
        path: jobPath,
        kind: "text",
        text: "the running job page did not refresh its stage and spent state within 3 s",
      });
    }
    const refreshMarker = await page.evaluate(
      () =>
        (window as unknown as Record<string, string | undefined>)
          .__jobRefreshMarker,
    );
    if (refreshMarker !== "kept") {
      issues.push({
        path: jobPath,
        kind: "text",
        text: "the running job page reloaded instead of updating in place",
      });
    }

    const connectionIssuesBefore = issues.length;
    const abortJobRequests = async (route: import("playwright").Route) => {
      await route.abort("failed");
    };
    await page.route("**/api/jobs/**", abortJobRequests);
    await page.route(`**${jobPath}`, abortJobRequests);
    let sawConnectionLoss = true;
    try {
      await page.waitForFunction(
        () =>
          /connection (lost|problem)|could not refresh|reconnecting|not refreshing/i.test(
            document.body.innerText,
          ),
        null,
        { timeout: 3000 },
      );
    } catch {
      sawConnectionLoss = false;
    }
    if (!sawConnectionLoss) {
      issues.push({
        path: jobPath,
        kind: "text",
        text: "the running job page did not show a connection-loss state when the refresh failed",
      });
    }

    await page.unroute("**/api/jobs/**", abortJobRequests);
    await page.unroute(`**${jobPath}`, abortJobRequests);
    await page.route("**/api/jobs/**", abortJobRequests);
    await page.goto(jobUrl, { waitUntil: "load" });
    await sleep(300);
    let sawLogConnectionError = true;
    try {
      await page.waitForFunction(
        () => {
          const panel = document.querySelector("[data-log]");
          return Boolean(
            panel &&
            /connection (lost|error|problem)|could not (connect|refresh)|reconnecting/i.test(
              panel.textContent ?? "",
            ),
          );
        },
        null,
        { timeout: 3000 },
      );
    } catch {
      sawLogConnectionError = false;
    }
    if (!sawLogConnectionError) {
      issues.push({
        path: jobPath,
        kind: "text",
        text: "the log panel did not show a connection error when the stream failed",
      });
    }
    await page.unroute("**/api/jobs/**", abortJobRequests);

    await page.goto(jobUrl, { waitUntil: "load" });
    await sleep(300);
    const keyboardScroll = await page.evaluate(() => {
      const log = document.querySelector("[data-log] .log");
      if (!log) return { focusable: false, scrolled: false };
      const focusable = (log as HTMLElement).tabIndex >= 0;
      (log as HTMLElement).focus();
      log.scrollTop = 0;
      return { focusable, scrolled: false };
    });
    if (!keyboardScroll.focusable) {
      issues.push({
        path: jobPath,
        kind: "text",
        text: "the log is not focusable for keyboard scrolling",
      });
    }
    const scrollBeforeKey = await page.evaluate(
      () => document.querySelector("[data-log] .log")?.scrollTop ?? 0,
    );
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await sleep(100);
    const scrollAfterKey = await page.evaluate(
      () => document.querySelector("[data-log] .log")?.scrollTop ?? 0,
    );
    if (scrollAfterKey <= scrollBeforeKey) {
      issues.push({
        path: jobPath,
        kind: "text",
        text: "the arrow keys did not scroll the focused log",
      });
    }

    // The aborted requests above are the asserted condition, not a product
    // error. The browser logs them as console or page errors.
    for (let i = issues.length - 1; i >= connectionIssuesBefore; i--) {
      const issue = issues[i]!;
      if (
        (issue.kind === "console" || issue.kind === "pageerror") &&
        /ERR_FAILED|Failed to load resource|NetworkError|Failed to fetch|api\/jobs|activity\/job-live-smoke/i.test(
          issue.text,
        )
      ) {
        issues.splice(i, 1);
      }
    }

    finishRunningJob();

    // The token secret panel only exists after a real create, so drive the
    // button the same way an operator would and assert the panel appears.
    await page.goto(`${base}/settings`, { waitUntil: "load" });
    const tokenName = `smoke-${Date.now()}`;
    await page.fill("#remote-token-name", tokenName);
    await page.click("#create-remote-token");
    await page.waitForSelector("#remote-token-secret:not([hidden])", {
      timeout: 10_000,
    });
    const secret =
      (await page.locator("#remote-token-secret").textContent()) ?? "";
    if (!secret.includes("cmr_")) {
      throw new Error("the secret panel did not show a token");
    }
    if (!secret.includes("is not shown again")) {
      throw new Error("the secret panel is missing its warning");
    }
    console.log("token secret panel shown");

    // Clear knowledge with the cached-evidence checkbox, the way an operator
    // would. The page asks for a confirmation first.
    await page.goto(`${base}/repos/${REPO}/knowledge`, { waitUntil: "load" });
    let sawConfirm = false;
    page.once("dialog", (dialog) => {
      sawConfirm = true;
      void dialog.accept();
    });
    await page.check("#clear-cache");
    await Promise.all([page.waitForEvent("load"), page.click("#clear")]);
    if (!sawConfirm) throw new Error("the clear did not ask for confirmation");
    await sleep(400);
    const notice = (await page.locator(".notice").first().textContent()) ?? "";
    if (!notice.includes("Knowledge has not been built yet")) {
      throw new Error(`the clear did not reset the notice: ${notice}`);
    }
    let guideSurvived = true;
    try {
      await stat(join(env.CM_REPOS_DIR ?? "", REPO, "PR_REVIEW_GUIDE.md"));
    } catch {
      guideSurvived = false;
    }
    if (guideSurvived) throw new Error("the guide file survived the clear");
    if ((await cacheGet("state", REPO)) !== undefined) {
      throw new Error("the skill state survived the clear");
    }
    if ((await cacheGet("cost", `${REPO}:smoke`)) !== undefined) {
      throw new Error("the cached evidence survived includeCache");
    }
    console.log("clear knowledge works");

    // --- A2 shell: shared left menu, active item, 404 in the shell ---
    for (const path of [...SHELL_PAGES, ...SETTINGS_PAGES, ...REPO_PAGES]) {
      const response = await page.goto(`${base}${path}`, { waitUntil: "load" });
      await sleep(150);
      if (path === "/settings/ai") await visionShot("settings-ai");
      if (path === "/settings/ai" || path === `/repos/${REPO}/settings`) {
        await contrastCheck(path);
      }
      const finalPath = pathOf();
      const shell = await page.evaluate(() => {
        const side = document.querySelector("aside.side");
        const text = side ? side.textContent || "" : "";
        const active = side
          ? Array.from(side.querySelectorAll("a"))
              .filter(
                (a) =>
                  a.classList.contains("item") &&
                  a.getAttribute("aria-current") === "page",
              )
              .map((a) => a.getAttribute("href"))
          : [];
        return {
          hasSide: Boolean(side),
          groups: ["Reviews", "Setup", "Settings"].filter((g) =>
            text.includes(g),
          ),
          active,
        };
      });
      const status = response ? response.status() : 0;
      if (!shell.hasSide || status !== 200) {
        issues.push({
          path,
          kind: "text",
          text: `shell left menu missing (status ${status})`,
        });
        continue;
      }
      for (const group of ["Reviews", "Setup", "Settings"]) {
        if (!shell.groups.includes(group)) {
          issues.push({
            path,
            kind: "text",
            text: `shell nav is missing the "${group}" group`,
          });
        }
      }
      const want = expectedActive(finalPath);
      if (want && !(shell.active.length === 1 && shell.active[0] === want)) {
        issues.push({
          path,
          kind: "text",
          text: `active nav item is ${JSON.stringify(
            shell.active,
          )}, want exactly ${want}`,
        });
      }
    }

    // --- A2 theme: toggle changes the theme, persists, and no white flash ---
    await page.goto(`${base}/`, { waitUntil: "load" });
    if ((await page.locator("#theme").count()) !== 1) {
      issues.push({ path: "/", kind: "text", text: "no #theme toggle" });
    } else {
      // The theme switch lives in the account menu.
      await page.click(".acct");
      const before = await page.evaluate(
        () => document.documentElement.dataset.theme === "dark",
      );
      await page.click("#theme");
      await sleep(150);
      const after = await page.evaluate(
        () => document.documentElement.dataset.theme === "dark",
      );
      if (before === after) {
        issues.push({
          path: "/",
          kind: "text",
          text: "the theme toggle did not change the theme",
        });
      }
      await page.reload({ waitUntil: "load" });
      const persisted = await page.evaluate(
        () => document.documentElement.dataset.theme === "dark",
      );
      if (persisted !== after) {
        issues.push({
          path: "/",
          kind: "text",
          text: "the theme choice did not persist across reload",
        });
      }
      const bootstrap = await page.evaluate(() =>
        Array.from(document.head.querySelectorAll("script")).some(
          (script) =>
            !script.defer &&
            !(script.getAttribute("type") || "").includes("module") &&
            /localStorage/.test(script.textContent || "") &&
            /dark/.test(script.textContent || ""),
        ),
      );
      if (!bootstrap) {
        issues.push({
          path: "/",
          kind: "text",
          text: "no inline head theme bootstrap (white flash)",
        });
      }
      await page.evaluate(() => {
        delete document.documentElement.dataset.theme;
        try {
          localStorage.removeItem("theme");
        } catch {
          // storage may be unavailable. Nothing to reset
        }
      });
    }

    // --- A2 404: rendered inside the shell ---
    const notFound = await page.goto(`${base}/this-page-does-not-exist`, {
      waitUntil: "load",
    });
    await sleep(150);
    if (!notFound || notFound.status() !== 404) {
      issues.push({
        path: "/404",
        kind: "text",
        text: `404 status ${notFound ? notFound.status() : "?"}, want 404`,
      });
    } else {
      const inside = await page.evaluate(() => {
        const side = document.querySelector("aside.side");
        const sideText = side ? side.textContent || "" : "";
        return {
          hasSide: Boolean(side),
          hasHeading: /not found/i.test(document.body.innerText),
          groups: ["Reviews", "Setup", "Settings"].every((g) =>
            sideText.includes(g),
          ),
        };
      });
      if (!inside.hasSide) {
        issues.push({
          path: "/404",
          kind: "text",
          text: "404 outside the shell",
        });
      }
      if (!inside.hasHeading) {
        issues.push({
          path: "/404",
          kind: "text",
          text: "404 has no not-found heading",
        });
      }
      if (!inside.groups) {
        issues.push({
          path: "/404",
          kind: "text",
          text: "404 shell is missing its nav groups",
        });
      }
    }

    // --- A2 responsive: no horizontal overflow at the three widths ---
    for (const width of [375, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      for (const path of [...SHELL_PAGES, ...SETTINGS_PAGES, ...REPO_PAGES]) {
        await page.goto(`${base}${path}`, { waitUntil: "load" });
        await sleep(120);
        const { overflow, culprits } = await page.evaluate(() => ({
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          culprits: [...document.querySelectorAll("body *")]
            .filter(
              (node) =>
                node.getBoundingClientRect().right > innerWidth ||
                node.scrollWidth > node.clientWidth + 1,
            )
            .slice(-4)
            .map((node) => `${node.tagName.toLowerCase()}.${node.className}`),
        }));
        if (overflow > 1) {
          issues.push({
            path,
            kind: "text",
            text: `horizontal overflow at ${width}px: ${overflow}px (${culprits.join(", ")})`,
          });
        }
      }
    }

    // --- A2 mobile drawer: opens, closes, and closes on a link ---
    await page.setViewportSize({ width: 375, height: 800 });
    await page.goto(`${base}/`, { waitUntil: "load" });
    await sleep(120);
    if ((await page.locator("#menu").count()) !== 1) {
      issues.push({
        path: "/",
        kind: "text",
        text: "no #menu drawer button at 375px",
      });
    } else {
      const drawerOpen = (): Promise<boolean> =>
        page.evaluate(() => Boolean(document.querySelector("aside.side.open")));
      await page.click("#menu");
      await sleep(200);
      if (!(await drawerOpen())) {
        issues.push({
          path: "/",
          kind: "text",
          text: "the drawer did not open",
        });
      }
      if ((await page.locator("#overlay").count()) === 1) {
        // the menu covers most of the width, the scrim is the strip beside it
        await page.click("#overlay", { position: { x: 360, y: 400 } });
        await sleep(200);
        if (await drawerOpen()) {
          issues.push({
            path: "/",
            kind: "text",
            text: "the drawer did not close on the overlay",
          });
        }
      }
      await page.click("#menu");
      await sleep(200);
      const link = page.locator("aside.side a.item").first();
      if ((await link.count()) === 1) {
        await link.click();
        await sleep(250);
        if (await drawerOpen()) {
          issues.push({
            path: "/",
            kind: "text",
            text: "the drawer did not close when a link was chosen",
          });
        }
      }
    }

    // --- A2 heading alignment: same h1 left edge across pages at 1280 ---
    await page.setViewportSize({ width: 1280, height: 900 });
    const offsets: { path: string; x: number }[] = [];
    for (const path of [...SHELL_PAGES, ...SETTINGS_PAGES, ...REPO_PAGES]) {
      await page.goto(`${base}${path}`, { waitUntil: "load" });
      await sleep(120);
      const h1 = page.locator("h1").first();
      if ((await h1.count()) === 0) {
        issues.push({ path, kind: "text", text: "no h1 on the page" });
        continue;
      }
      const box = await h1.boundingBox();
      if (box) offsets.push({ path, x: Math.round(box.x) });
    }
    if (offsets.length > 1) {
      const first = offsets[0]!.x;
      if (offsets.some((entry) => Math.abs(entry.x - first) > 1)) {
        issues.push({
          path: "/",
          kind: "text",
          text: `h1 left edge differs across pages: ${JSON.stringify(offsets)}`,
        });
      }
    }

    // --- Save feedback: every settings Save button reports Saving then Saved
    // without reloading the page. These checks are red until `save()` stops
    // calling `location.reload()` and shows a "Saved" toast.
    type SaveTarget = {
      cardIndex: number;
      cardId: string;
      buttonIndex: number;
      buttonId: string;
      label: string;
    };
    const saveTargets = async (): Promise<SaveTarget[]> =>
      await page.evaluate(() => {
        const cards = Array.from(document.querySelectorAll("[data-async]"));
        const found: SaveTarget[] = [];
        cards.forEach((card, cardIndex) => {
          const buttons = Array.from(card.querySelectorAll("button"));
          buttons.forEach((button, buttonIndex) => {
            const label = (button.textContent || "").trim();
            if (label.includes("Save")) {
              found.push({
                cardIndex,
                cardId: card.id,
                buttonIndex,
                buttonId: button.id,
                label,
              });
            }
          });
        });
        return found;
      });
    const setSaveMarker = (): Promise<void> =>
      page.evaluate(() => {
        (window as unknown as Record<string, string>).__saveMarker = "kept";
      });
    const saveMarker = (): Promise<string | undefined> =>
      page.evaluate(
        () =>
          (window as unknown as Record<string, string | undefined>)
            .__saveMarker,
      );

    const checkSaveFeedback = async (
      path: string,
      routePattern: string,
      method: string,
    ): Promise<void> => {
      await page.goto(`${base}${path}`, { waitUntil: "load" });
      await sleep(200);
      const targets = await saveTargets();
      if (targets.length === 0) {
        console.log(`save feedback: ${path} has no Save button, skipped`);
        return;
      }
      for (const target of targets) {
        const name = `${path}#${target.buttonId || target.label}`;
        const card = page.locator("[data-async]").nth(target.cardIndex);
        const button = card.locator("button").nth(target.buttonIndex);
        const isSaveRequest = (route: import("playwright").Route): boolean =>
          route.request().method() === method;

        // Success path: the request is delayed, so "Saved" cannot appear
        // before the server answers, and the page must stay in place.
        await page.goto(`${base}${path}`, { waitUntil: "load" });
        await sleep(200);
        if (await button.isDisabled().catch(() => false)) {
          issues.push({
            path,
            kind: "text",
            text: `${name}: Save was disabled before the click, so the save feedback could not be tested`,
          });
          continue;
        }
        await setSaveMarker();
        let requests = 0;
        const okHandler = async (route: import("playwright").Route) => {
          if (!isSaveRequest(route)) {
            await route.continue();
            return;
          }
          requests++;
          await sleep(700);
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: "{}",
          });
        };
        await page.route(routePattern, okHandler);
        await button.click();
        await sleep(200);
        const early = await page.evaluate(
          ({ cardIndex, buttonIndex }) => {
            const scope = document.querySelectorAll("[data-async]")[cardIndex];
            const control = scope?.querySelectorAll("button")[buttonIndex];
            return {
              disabled: Boolean(control && control.disabled),
              busy: Boolean(scope && scope.classList.contains("busy")),
              savedText: document.body.innerText.includes("Saved"),
            };
          },
          { cardIndex: target.cardIndex, buttonIndex: target.buttonIndex },
        );
        if (!early.disabled && !early.busy) {
          issues.push({
            path,
            kind: "text",
            text: `${name}: Save showed no busy state within 300 ms`,
          });
        }
        if (early.savedText) {
          issues.push({
            path,
            kind: "text",
            text: `${name}: "Saved" appeared before the save finished`,
          });
        }
        let sawSaved = true;
        try {
          await page.waitForFunction(
            () => document.body.innerText.includes("Saved"),
            null,
            { timeout: 2000 },
          );
        } catch {
          sawSaved = false;
        }
        await page
          .waitForLoadState("load", { timeout: 2000 })
          .catch(() => undefined);
        const markerAfter = await saveMarker().catch(() => undefined);
        if (!sawSaved) {
          issues.push({
            path,
            kind: "text",
            text: `${name}: no "Saved" toast within 2 s after the response`,
          });
        }
        if (markerAfter !== "kept") {
          issues.push({
            path,
            kind: "text",
            text: `${name}: the page reloaded instead of updating in place`,
          });
        }
        if (requests !== 1) {
          issues.push({
            path,
            kind: "text",
            text: `${name}: Save sent ${requests} requests, want 1`,
          });
        }
        await page.unroute(routePattern, okHandler);

        // Error path: the card keeps the typed value and does not reload.
        await page.goto(`${base}${path}`, { waitUntil: "load" });
        await sleep(200);
        const errorCard = page.locator("[data-async]").nth(target.cardIndex);
        const errorButton = errorCard.locator("button").nth(target.buttonIndex);
        let control = errorCard
          .locator('input:not([type="checkbox"]):not([type="radio"]), textarea')
          .first();
        let controlTag = await control
          .evaluate((el) => el.tagName.toLowerCase())
          .catch(() => "");
        if (!controlTag) {
          control = errorCard.locator("select").first();
          controlTag = await control
            .evaluate((el) => el.tagName.toLowerCase())
            .catch(() => "");
        }
        if (controlTag) {
          await control
            .evaluate((el) => {
              if (el instanceof HTMLSelectElement) {
                el.value = el.options[0]?.value ?? "";
              } else if (
                el instanceof HTMLInputElement ||
                el instanceof HTMLTextAreaElement
              ) {
                el.value = "1";
              }
            })
            .catch(() => undefined);
        }
        const valueBefore = controlTag
          ? await control.inputValue().catch(() => "")
          : "";
        await setSaveMarker();
        const errorIssuesBefore = issues.length;
        const failHandler = async (route: import("playwright").Route) => {
          if (!isSaveRequest(route)) {
            await route.continue();
            return;
          }
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: { message: "save failed" } }),
          });
        };
        await page.route(routePattern, failHandler);
        await errorButton.click();
        let sawFail = true;
        try {
          await page.waitForFunction(
            () => {
              const box = document.querySelector("[data-fail]");
              return Boolean(
                box && (box.textContent || "").includes("save failed"),
              );
            },
            null,
            { timeout: 2000 },
          );
        } catch {
          sawFail = false;
        }
        const valueAfter = controlTag
          ? await control.inputValue().catch(() => "")
          : "";
        await page
          .waitForLoadState("load", { timeout: 1000 })
          .catch(() => undefined);
        const errorMarker = await saveMarker().catch(() => undefined);
        if (!sawFail) {
          issues.push({
            path,
            kind: "text",
            text: `${name}: the fail box did not show "save failed"`,
          });
        }
        if (controlTag && valueAfter !== valueBefore) {
          issues.push({
            path,
            kind: "text",
            text: `${name}: the input value changed after a failed save`,
          });
        }
        if (errorMarker !== "kept") {
          issues.push({
            path,
            kind: "text",
            text: `${name}: the page reloaded after a failed save`,
          });
        }
        // The deliberate 500 is logged by the browser. It is the asserted
        // condition here, not a product error.
        await sleep(100);
        for (let i = issues.length - 1; i >= errorIssuesBefore; i--) {
          const issue = issues[i]!;
          if (issue.kind === "console" && /\b500\b/.test(issue.text)) {
            issues.splice(i, 1);
          }
        }
        await page.unroute(routePattern, failHandler);

        // Double-click path: only one request may leave the page.
        await page.goto(`${base}${path}`, { waitUntil: "load" });
        await sleep(200);
        let doubleRequests = 0;
        const doubleHandler = async (route: import("playwright").Route) => {
          if (!isSaveRequest(route)) {
            await route.continue();
            return;
          }
          doubleRequests++;
          await sleep(500);
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: "{}",
          });
        };
        await page.route(routePattern, doubleHandler);
        await page.evaluate(
          ({ cardIndex, buttonIndex }) => {
            const scope = document.querySelectorAll("[data-async]")[cardIndex];
            const control = scope?.querySelectorAll("button")[buttonIndex];
            if (!control) return;
            control.click();
            control.click();
          },
          { cardIndex: target.cardIndex, buttonIndex: target.buttonIndex },
        );
        await sleep(900);
        if (doubleRequests !== 1) {
          issues.push({
            path,
            kind: "text",
            text: `${name}: double-click sent ${doubleRequests} requests, want 1`,
          });
        }
        await page.unroute(routePattern, doubleHandler);
      }
    };

    for (const path of SETTINGS_PAGES) {
      await checkSaveFeedback(path, "**/api/settings", "PUT");
    }
    await checkSaveFeedback(
      `/repos/${REPO}/settings`,
      "**/api/repos/**",
      "PATCH",
    );

    await checkRepoSettingsVision(page, base, issues);
  } finally {
    await browser.close();
  }

  const dedupe = (list: Issue[]): Issue[] => {
    const seen = new Set<string>();
    return list.filter((issue) => {
      const key = `${issue.path}\u0000${issue.kind}\u0000${issue.text}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const unexpected = dedupe(issues).filter(
    // A navigation that answers 404 is the asserted condition for the missing
    // page. The browser logs it as a console error. The status checks above
    // already catch a wrong status, so this line is noise here.
    (issue) =>
      !(
        issue.kind === "console" &&
        issue.text.includes("the server responded with a status of 404")
      ),
  );

  if (unexpected.length > 0) {
    const list = unexpected.map(
      (issue) => `  ${issue.path} [${issue.kind}] ${issue.text}`,
    );
    throw new Error(`dashboard issues:\n${list.join("\n")}`);
  }

  console.log("dashboard smoke ok");
} catch (error) {
  const output = await sample.stop();
  if (output) {
    console.error(`--- serve stdout ---\n${output.stdout}`);
    console.error(`--- serve stderr ---\n${output.stderr}`);
  }
  throw error;
} finally {
  await sample.close();
}
