/** The internal component gallery served at `/__ui` when the server runs in
 * debug mode (`serve --debug` or `CM_DEBUG=1`). It renders the design system
 * builders of `ds.ts`, so they can be reviewed and captured as a visual
 * baseline, in the light and in the dark theme, without any real data. It is not part of
 * the product and is absent from a normal server.
 */
import { escapeHtml, html } from "./layout.ts";
import { client } from "./client.ts";
import { iconNames } from "./icons.ts";
import {
  dsBadge,
  dsCard,
  dsChoices,
  dsCode,
  dsDl,
  dsEmpty,
  dsHead,
  dsList,
  dsNotice,
  dsPage,
  dsSearch,
  dsSeg,
  dsSelect,
  dsSeverity,
  dsStat,
  dsStats,
  dsTable,
  dsTabs,
  dsTitleCell,
  type DsTone,
} from "./ds.ts";
import { toggle } from "./settings_ui.ts";
import { icon, iconSprite } from "./ui.ts";

/** A button that is a link to the gallery itself, so a click does something. */
function button(label: string, classes = "", mark?: string): string {
  return `<a class="btn${classes ? ` ${classes}` : ""}" href="/__ui">${
    mark ? icon(mark) : ""
  }${label}</a>`;
}

const HERE = "/__ui";

function headSection(): string {
  return dsHead({
    title: "Component gallery",
    crumbs: [{ label: "Repositories", href: HERE }, { label: "acme/widgets" }],
    lead: "Every design system component.",
    actions: `${button("Primary", "pri", "sparkles")}${button("Outline", "", "download")}${button("Ghost", "ghost")}${button("Danger", "danger")}`,
    actionsFull: true,
    tabs: dsTabs("acme/widgets", [
      { label: "Overview", href: HERE, on: true },
      { label: "Pull requests", href: HERE, count: 3 },
      { label: "Knowledge", href: HERE },
    ]),
  });
}

function statsSection(): string {
  return dsStats([
    dsStat({
      label: "Reviews",
      value: "128",
      sub: "+12 vs previous 30 days",
      icon: "git-pull-request",
    }),
    dsStat({
      label: "Cost",
      value: "$4.20",
      sub: "last 30 days",
      icon: "coins",
    }),
    dsStat({
      label: "Median time",
      value: "1m 30s",
      sub: "per review",
      icon: "timer",
    }),
    dsStat({
      label: "Findings",
      value: "42",
      sub: "P0 to P3",
      icon: "list-checks",
    }),
  ]);
}

function recentReviewsCard(): string {
  return dsCard({
    title: "Recent reviews",
    flush: true,
    body: dsTable({
      columns: [
        { label: "Pull request" },
        { label: "Author" },
        { label: "Status" },
        { label: "Cost", right: true },
      ],
      rows: [
        {
          cells: [
            dsTitleCell("Tidy the helper", HERE, "#12 · fix/helper"),
            "octocat",
            dsBadge("ok", "Reviewed"),
            `<span class="num">$0.14</span>`,
          ],
        },
        {
          cells: [
            dsTitleCell("Drop the cache", HERE, "#11 · chore/cache"),
            "hubot",
            dsBadge("warn", "Running", { icon: "loader" }),
            `<span class="num">$0.02</span>`,
          ],
        },
      ],
    }),
  });
}

function controlsCard(): string {
  return dsCard({
    title: "Controls",
    body: `${dsSeg("Range", [
      { label: "7d", href: HERE },
      { label: "30d", href: HERE, on: true },
      { label: "90d", href: HERE },
    ])}${dsSearch({ action: HERE, name: `g-q`, value: "", label: "Search" })}${dsSelect(
      {
        name: `g-kind`,
        label: "Kind",
        value: "all",
        options: [
          { value: "all", label: "All kinds" },
          { value: "review", label: "Reviews" },
        ],
      },
    )}${toggle({ id: `g-sw-1`, label: "Auto review", checked: true, desc: "Review pushes automatically." })}${dsChoices(
      {
        name: `g-event`,
        legend: "Review event",
        value: "comment",
        options: [
          { value: "comment", label: "Comment", hint: "Never blocks a merge." },
          { value: "auto", label: "Auto", hint: "The findings decide." },
        ],
      },
    )}`,
  });
}

function formFieldsCard(): string {
  return dsCard({
    title: "Form fields",
    body: `<div class="fields"><div class="field"><label for="g-f1">Repository</label><input class="inp" id="g-f1" value="acme/widgets"><p class="hint">Owner/name</p></div>
<div class="field"><label for="g-f2">Branch</label><input class="inp" id="g-f2" placeholder="main"></div>
<div class="field wide"><label for="g-f3">Review guide</label><textarea class="inp" id="g-f3" rows="3">Focus on correctness.</textarea></div></div>
${dsDl([
  { k: "Provider", v: "OpenRouter" },
  { k: "High model", v: "anthropic/claude-sonnet-4" },
  { k: "Low model", v: "deepseek/deepseek-chat" },
])}`,
  });
}

function noticesSection(): string {
  return `${dsNotice("ok", { title: "Up to date", body: "Built 12 min ago from 171 facts." })}
${dsNotice("warn", { title: "Setup is not finished", body: "Reviews cannot be posted until the GitHub App is connected.", actions: button("Continue", "sm", "arrow-right") })}
${dsNotice("danger", { title: "The model returned an empty answer", body: "Nothing was posted as a review. A note was left on the pull request." })}
${dsNotice("info", { title: "Token created", body: "Shown once. Run this on the developer machine." })}`;
}

function codeCard(): string {
  return dsCard({
    title: "Code",
    body: dsCode(
      "co-maintainer init acme/widgets --include-codebase --gh-concurrent=1 --ai-concurrent=3",
    ),
  });
}

function badgesCard(): string {
  const tones: DsTone[] = ["ok", "warn", "danger", ""];
  return dsCard({
    title: "Badges and severities",
    body: `<div class="actions start">${tones
      .map((tone) => dsBadge(tone, tone || "neutral"))
      .join("")}${["P0", "P1", "P2", "P3"]
      .map((level) => dsSeverity(level, level))
      .join("")}</div>`,
  });
}

function listCard(): string {
  return dsCard({
    title: "List",
    flush: true,
    body: dsList([
      { title: "Review posted", sub: "2 minutes ago" },
      { title: "Sync finished", sub: "1 hour ago" },
    ]),
  });
}

function emptyStateCard(): string {
  return dsCard({
    body: dsEmpty({
      title: "No reviews yet",
      lead: "Open a pull request or start one by number.",
      icon: "inbox",
      actions: button("Start review", "pri"),
    }),
  });
}

function iconsCard(): string {
  return dsCard({
    title: `Icons (${iconNames.length})`,
    body: `<div class="actions start">${iconNames
      .map((name) => dsBadge("", escapeHtml(name), { icon: name }))
      .join("")}</div>`,
    foot: "Updated just now",
  });
}

function panel(): string {
  return dsPage(
    [
      headSection(),
      statsSection(),
      recentReviewsCard(),
      controlsCard(),
      formFieldsCard(),
      noticesSection(),
      codeCard(),
      badgesCard(),
      listCard(),
      emptyStateCard(),
      iconsCard(),
    ].join("\n"),
  );
}

export function renderCatalog(): Response {
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Component gallery · co-maintainer</title>
<link rel="stylesheet" href="/styles.css">
<link rel="icon" href="/logo.png" type="image/png">
<script>${client}</script></head><body>
${iconSprite}
<div class="app"><main>${panel()}</main></div>
<div id="toasts"></div>
</body></html>`;
  return html(body);
}
