/** Commit watch on the dashboard: the setup card on the Pushes tab that says
 * whether pushes are watched and how to turn it on, the short status line the
 * overview keeps, and the list of each push review. */
import { html, layout, plural, text, when } from "./layout.ts";
import { icon } from "./ui.ts";
import {
  dsBadge,
  dsCard,
  dsCode,
  dsEmpty,
  dsList,
  dsPage,
  dsRepoHead,
  dsTable,
} from "./ds.ts";
import { formatCost } from "./cost.ts";
import { seesCost } from "../../util/repo_scope.ts";
import type { repoPushes } from "../../services/dashboard.ts";
import type { WatchStatus } from "../../services/watch_status.ts";
import type { PushSource } from "../../store/watch.ts";

function short(sha: string | null): string {
  return (sha ?? "").slice(0, 7);
}

function viaLabel(via: PushSource[]): string {
  if (via.includes("app") && via.includes("ci")) return "App and CI";
  if (via.includes("app")) return "App";
  if (via.includes("ci")) return "CI";
  return "unknown";
}

/** The workflow a CI user copies, with this server's address filled in. */
export function commitWatchWorkflow(serverUrl: string, branch: string): string {
  return `name: co-maintainer commit watch
on:
  push:
    branches: [${branch}]

permissions:
  contents: read

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: GroophyLifefor/co-maintainer@v0
        with:
          remote-host: ${serverUrl || "https://your-server"}
          remote-token: \${{ secrets.CO_MAINTAINER_REMOTE_TOKEN }}`;
}

function statusBadge(status: WatchStatus): string {
  const app = status.app === "on";
  if (app && status.ci)
    return dsBadge("ok", "Watching via App and CI", { icon: "circle-check" });
  if (app)
    return dsBadge("ok", "Watching via GitHub App", { icon: "circle-check" });
  if (status.ci)
    return dsBadge("ok", "Watching via CI", { icon: "circle-check" });
  return dsBadge("", "Off");
}

function statusLine(status: WatchStatus): string {
  const last = status.lastPush;
  const watching = status.app === "on" || status.ci;
  if (!watching) {
    return `<p>Turn it on one of the two ways below. Nothing is reviewed until then.</p>`;
  }
  if (!last) return `<p>Waiting for the first push…</p>`;
  return `<p>Last push <code>${text(short(last.head_sha))}</code> via ${text(
    viaLabel(last.via),
  )}, ${when(last.created_at)}.</p>`;
}

function appRow(status: WatchStatus): {
  title: string;
  sub: string;
  end: string;
} {
  const state =
    status.app === "on"
      ? "The Push event is on."
      : status.app === "off"
        ? "The App is installed here, the Push event is off."
        : status.app === "not-installed"
          ? "The App is not installed on this repository."
          : "The events of the App could not be read.";
  return {
    title: "<b>GitHub App</b>",
    sub: `${text(state)} In the App's settings open the permissions and events page and tick <b>Push</b> under Subscribe to events. It applies to every repository the App is installed on.`,
    end: `<a class="btn sm" href="https://github.com/settings/apps" target="_blank" rel="noopener">${icon(
      "external-link",
    )}App settings</a>`,
  };
}

/** The setup card at the top of the Pushes tab. */
export function commitWatchCard(
  status: WatchStatus,
  serverUrl: string,
  branch: string,
): string {
  return dsCard({
    id: "commit-watch",
    title: "Commit watch",
    lead: `Review pushes to ${branch}.`,
    actions: statusBadge(status),
    body: `${statusLine(status)}${dsList([
      appRow(status),
      {
        title: "<b>CI</b>",
        sub: `Add this workflow and a <code>CO_MAINTAINER_REMOTE_TOKEN</code> secret with a remote review token from <a href="/settings/remote">Settings</a>.`,
      },
    ])}${dsCode(commitWatchWorkflow(serverUrl, branch), "data-commit-watch-yaml")}`,
  });
}

/** The overview's one line: whether pushes are watched, the last push, and
 * a link to the setup on the Pushes tab. */
export function commitWatchStatus(
  fullName: string,
  status: WatchStatus,
): string {
  const watching = status.app === "on" || status.ci;
  const last = status.lastPush;
  const detail = !watching
    ? "Pushes to the default branch are not reviewed."
    : last
      ? `Last push <code>${text(short(last.head_sha))}</code> via ${text(
          viaLabel(last.via),
        )}, ${when(last.created_at)}.`
      : "Waiting for the first push.";
  return dsCard({
    id: "commit-watch-status",
    title: "Commit watch",
    lead: undefined,
    actions: `${statusBadge(status)}<a class="btn sm" href="/repos/${text(fullName)}/pushes">${
      watching ? "Pushes" : "Set up on Pushes"
    }</a>`,
    body: `<p>${detail}</p>`,
  });
}

export function renderRepoPushes(
  username: string,
  fullName: string,
  data: ReturnType<typeof repoPushes>,
  status: WatchStatus,
  /** The commit watch setup card, from `commitWatchCard`. */
  setup = "",
): Response {
  const watched =
    status.app === "on" && status.ci
      ? "via the GitHub App and CI"
      : status.app === "on"
        ? "via the GitHub App"
        : status.ci
          ? "via CI"
          : "not watched";
  const rows =
    data.items.length === 0
      ? dsEmpty({
          title: "No pushes reviewed yet",
          lead: "Turn on commit watch one of the two ways above. Only pushes after that are reviewed.",
          icon: "git-commit",
        })
      : dsTable({
          id: "pushes",
          columns: [
            { label: "Push" },
            { label: "Via" },
            { label: "Status" },
            { label: "P0", right: true },
            { label: "P1", right: true },
            { label: "P2", right: true },
            { label: "P3", right: true },
            { label: "Issues opened", right: true },
            ...(seesCost(fullName) ? [{ label: "Cost", right: true }] : []),
            { label: "When" },
          ],
          rows: data.items.map((review) => ({
            cells: [
              `<span class="t"><span><code>${text(short(review.base_sha))}..${text(short(review.head_sha))}</code></span></span>`,
              text(viaLabel(review.via)),
              text(review.status),
              String(review.p0),
              String(review.p1),
              String(review.p2),
              String(review.p3),
              String(review.issuesOpened),
              ...(seesCost(fullName) ? [formatCost(review)] : []),
              `<span class="nowrap muted">${when(review.created_at)}</span>`,
            ],
          })),
        });
  return html(
    layout({
      title: `${fullName} · Pushes · co-maintainer`,
      username,
      active: "/",
      body: dsPage(
        `${dsRepoHead({
          fullName,
          tab: "pushes",
          lead: `Commit watch reviews of pushes to the default branch. This repository is ${watched}. ${plural(data.openIssues, "open issue")}.`,
        })}${setup}${dsCard({
          title: "Reviewed pushes",
          body: rows,
          flush: data.items.length > 0,
        })}`,
      ),
    }),
  );
}
