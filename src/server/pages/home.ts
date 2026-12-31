import { allows, allowsPage } from "../allows.ts";
import {
  escapeHtml,
  html,
  layout,
  layoutFocus,
  plural,
  skSlot,
  text,
  when,
} from "./layout.ts";
import type { SetupItem } from "../../services/setup_checklist.ts";
import { openFailuresHref } from "../../services/open_failures.ts";
import {
  dsBadge,
  dsCard,
  dsEmpty,
  dsHead,
  dsNotice,
  dsPage,
  dsSearch,
  dsSeg,
  dsTable,
  dsTitleCell,
} from "./ds.ts";
import { icon } from "./ui.ts";
import type { RepoState } from "../../services/repo_list.ts";

const STATE_BADGE: Record<RepoState, string> = {
  reviewing: dsBadge("ok", "Reviewing", { icon: "circle-check" }),
  paused: dsBadge("", "Paused", { icon: "circle-pause" }),
  "setting-up": dsBadge("", "Setting up", { icon: "loader", spin: true }),
  "setup-failed": dsBadge("danger", "Setup failed", { icon: "circle-alert" }),
};

export function renderLogin(opts: {
  next: string;
  error?: string;
  showPassword: boolean;
  showGithub: boolean;
  /** The server lost the `rbac` module, so GitHub lets in admins only. */
  adminsOnly?: boolean;
  /** `CM_LOGIN_HINT`, for a deployment that hands out its own password (the
   * Cloud image seeds one), so this page can point at it instead of the
   * generic "printed when serve started". Falls back to the default line. */
  hint?: string;
  status?: number;
}): Response {
  const err = opts.error
    ? `<div class="notice danger" role="alert">${icon("circle-alert")}<div class="txt"><b>${text(opts.error)}</b></div></div>`
    : "";
  const passwordForm = opts.showPassword
    ? `<form class="cards" id="login" method="post" action="/login" novalidate>
      <input type="hidden" name="next" value="${text(opts.next)}">
      <div class="field"><label for="password">Password</label>
        <input class="inp" id="password" type="password" name="password" autocomplete="current-password" spellcheck="false" aria-describedby="password-err" autofocus required>
        <p class="err" id="password-err" hidden>Enter the password.</p></div>
      <button class="btn pri" type="submit">Sign in</button>
    </form>
    <script>
      document.getElementById("login").addEventListener("submit", function (event) {
        var field = document.getElementById("password");
        if (field.value) return;
        event.preventDefault();
        field.setAttribute("aria-invalid", "true");
        document.getElementById("password-err").hidden = false;
        field.focus();
      });
    </script>`
    : "";
  const githubButton = opts.showGithub
    ? `<a class="btn" href="/auth/github?next=${encodeURIComponent(
        opts.next,
      )}">${icon("github")}Continue with GitHub</a>`
    : "";
  const divider =
    opts.showPassword && opts.showGithub ? `<p class="or">or</p>` : "";
  const lead = opts.showPassword
    ? opts.hint?.trim() ||
      "Enter the dashboard password. Ask whoever runs this server if you do not have it."
    : "Sign in with your GitHub account.";
  const note = `${
    opts.showGithub
      ? opts.adminsOnly
        ? "Only admins can sign in this way. "
        : "Only the one GitHub account this server allows can sign in this way. "
      : ""
  }Locked out? Run <code>co-maintainer login-link</code> on the server to get back in.`;
  return html(
    layoutFocus({
      title: "Sign in · co-maintainer",
      body: `${err}<div class="card"><div><h1>Sign in</h1><p class="muted">${text(lead)}</p></div>
    ${passwordForm}${divider}${githubButton}
    <p class="hint">${note}</p></div>`,
    }),
    opts.status ?? 200,
  );
}

/** Headers every sign-in link page carries: the address must not leak to
 * another site, and no cache may keep the page. */
export const LOGIN_LINK_HEADERS = {
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

/** The confirm page of a sign-in link. A GET never spends the link, so a
 * chat or mail previewer that opens it cannot burn it. The token is in the
 * fragment: the page copies it into the form and drops it from the address
 * bar, and only the button press sends it. */
export function renderLoginLink(error?: string, status = 200): Response {
  const err = error
    ? `<div class="notice danger" role="alert">${icon("circle-alert")}<div class="txt"><b>${text(error)}</b></div></div>`
    : "";
  return html(
    layoutFocus({
      title: "Sign in · co-maintainer",
      body: `${err}<div class="card"><div><h1>Sign in with a link</h1>
    <p class="muted">This link was made on the server with <code>co-maintainer login-link</code>. It works once, for 5 minutes.</p></div>
    <form id="login-link" method="post" action="/login/link">
      <input type="hidden" name="token" value="">
      <button class="btn pri" type="submit" disabled>Sign in</button>
    </form>
    <p class="hint">If it does not work, it was used, is older than 5 minutes, or was replaced by a newer one. Run <code>co-maintainer login-link</code> again.</p></div>
  <p class="hint body"><a href="/login">Go to the sign-in page</a></p>
  <script>
    (function () {
      var token = location.hash.slice(1);
      var form = document.getElementById("login-link");
      if (/^[0-9a-f]{64}$/.test(token)) {
        form.elements.token.value = token;
        form.querySelector("button").disabled = false;
      }
      history.replaceState(null, "", location.pathname);
    })();
  </script>`,
    }),
    status,
    LOGIN_LINK_HEADERS,
  );
}

/** What a browser gets while the user's repository list is read from GitHub:
 * the page asks for itself again, which answers once the list is read, and
 * then reloads. Without JavaScript it reloads after two seconds. */
export function renderAccessCheck(): Response {
  return html(
    layoutFocus({
      title: "Repositories · co-maintainer",
      body: `<div class="card"><div><h1>Repositories</h1>
    <p class="muted" role="status">Checking your GitHub access...</p></div>
    <div aria-hidden="true"><div class="sk-row"></div><div class="sk-row"></div><div class="sk-row"></div></div></div>
  <noscript><meta http-equiv="refresh" content="2"></noscript>
  <script>fetch(location.href).finally(function () { location.reload(); });</script>`,
    }),
    200,
    { "cache-control": "no-store" },
  );
}

/** The Repositories list of a user who is not an admin: the repositories
 * GitHub lets them see, with their role on each. */
export function renderMemberHome(
  username: string,
  rows: {
    fullName: string;
    reviews: string;
    failed: number;
    role: "Lead" | "Member";
  }[],
  filter: { q: string; total: number },
): Response {
  const table = dsTable({
    id: "repos",
    columns: [
      { label: "Repository" },
      { label: "Reviews (30d)", right: true },
      { label: "Open failures", right: true },
      { label: "Your role" },
    ],
    rows: rows.map((row) => ({
      href: `/repos/${row.fullName}`,
      cells: [
        dsTitleCell(text(row.fullName), `/repos/${row.fullName}`),
        text(row.reviews),
        row.failed > 0
          ? `<a class="danger-text" href="${escapeHtml(openFailuresHref(row.fullName))}">${row.failed}</a>`
          : "0",
        row.role,
      ],
    })),
  });
  const search = `<div class="filters">${dsSearch({
    action: "/",
    name: "q",
    value: filter.q,
    label: "Search repositories",
    keep: {},
  })}</div>`;
  const body =
    filter.total === 0
      ? dsCard({
          body: dsEmpty({
            title: "No repositories",
            lead: "No repositories. Ask an admin, or check your access on GitHub.",
            icon: "layout-grid",
          }),
        })
      : rows.length === 0
        ? `${search}${dsCard({
            body: dsEmpty({
              title: "No repositories match",
              lead: "Try another search.",
              icon: "search-x",
            }),
          })}`
        : `${search}<section class="card" data-async>
    ${skSlot("table")}
    <div class="card-body flush">${table}</div>
    <div class="card-foot"><span>Showing ${rows.length} of ${plural(filter.total, "repository", "repositories")}</span></div>
  </section>`;
  return html(
    layout({
      title: "Repositories · co-maintainer",
      username,
      active: "/",
      body: dsPage(
        `${dsHead({
          title: "Repositories",
          lead: plural(filter.total, "repository", "repositories"),
        })}${body}`,
      ),
    }),
  );
}

type HomeRow = {
  fullName: string;
  state: RepoState;
  autoOn: boolean;
  fromCli?: boolean;
  knowledge: string;
  knowledgeAt?: string;
  reviews: string;
  failed: number;
  cost: string;
};

/** `rows` is already filtered, `total` and `reviewing` count every
 * repository so the lead and the tabs do not shrink with the filter. */
type HomeFilter = {
  q: string;
  status: string;
  total: number;
  reviewing: number;
};

function leadLine(filter: HomeFilter): string {
  return filter.total === 0
    ? "No repositories yet. Add one to start."
    : `${plural(filter.total, "repository", "repositories")} · ${filter.reviewing} reviewing pull requests automatically`;
}

// One compact banner pointing at /setup, where the steps live. It is
// hidden entirely once everything is done, so a finished install is not
// told to "finish" anything.
function setupBanner(checklist: SetupItem[]): string {
  const remaining = checklist.filter((item) => !item.done);
  return remaining.length === 0
    ? ""
    : `<div id="finish-setup">${dsNotice("warn", {
        title: "Setup is not finished",
        body: `${checklist.length - remaining.length}/${checklist.length} done · ${text(
          remaining[0]!.detail,
        )}`,
        icon: "list-checks",
        actions: allowsPage("/setup")
          ? `<a class="btn" href="/setup">Continue</a>`
          : undefined,
      })}</div>`;
}

// A repository back in the installation stays off until someone resumes
// it, so the owner is told here, where the list no longer shows it.
function returnedCards(returned: string[]): string {
  return returned
    .map(
      (name) =>
        `<div class="returned">${dsNotice("warn", {
          title: name,
          body: "This repository is back in the installation. Reviews stay off until you resume them.",
          icon: "refresh-cw",
          actions: allows("repos.manage")
            ? `<button class="btn" type="button" data-resume="${text(name)}">Resume reviews</button>`
            : undefined,
        })}</div>`,
    )
    .join("");
}

function returnedScript(returned: string[]): string {
  return returned.length
    ? `<script>
document.querySelectorAll("[data-resume]").forEach(function (button) {
  button.addEventListener("click", function () {
    var repo = button.getAttribute("data-resume");
    postAndGo("/api/repos/" + repo + "/resume", {}, "/repos/" + repo + "/knowledge", button);
  });
});
</script>`
    : "";
}

// Tabs keep the search and the search keeps the tab, so both filters
// combine without JS.
function tabHref(status: string, q: string): string {
  const params = new URLSearchParams();
  if (status !== "all") params.set("status", status);
  if (q) params.set("q", q);
  const query = params.toString();
  return query ? `/?${query}` : "/";
}

function listFilters(filter: HomeFilter): string {
  const current =
    filter.status === "reviewing" || filter.status === "paused"
      ? filter.status
      : "all";
  return `<div class="filters">
    ${dsSearch({
      action: "/",
      name: "q",
      value: filter.q,
      label: "Search repositories",
      keep: current === "all" ? {} : { status: current },
    })}
    <div class="push">${dsSeg("Show", [
      { label: "All", href: tabHref("all", filter.q), on: current === "all" },
      {
        label: "Reviewing",
        href: tabHref("reviewing", filter.q),
        on: current === "reviewing",
      },
      {
        label: "Paused",
        href: tabHref("paused", filter.q),
        on: current === "paused",
      },
    ])}</div>
  </div>`;
}

function subLine(row: HomeRow): string {
  return row.fromCli
    ? "Added from CLI"
    : row.autoOn
      ? "Automatic review on"
      : "Automatic review off";
}

function repoTable(rows: HomeRow[]): string {
  return dsTable({
    id: "repos",
    columns: [
      { label: "Repository" },
      { label: "Status" },
      { label: "Knowledge" },
      { label: "Reviews (30d)", right: true },
      { label: "Cost (30d)", right: true },
    ],
    rows: rows.map((row) => ({
      href: `/repos/${row.fullName}`,
      cells: [
        dsTitleCell(
          text(row.fullName),
          `/repos/${row.fullName}`,
          text(subLine(row)),
        ),
        STATE_BADGE[row.state],
        row.knowledgeAt
          ? `<span class="t"><span>${
              row.knowledge === "Needs update"
                ? `<span class="nowrap">${dsBadge("warn", row.knowledge)}</span>`
                : text(row.knowledge)
            }</span><span class="sub">${when(row.knowledgeAt)}</span></span>`
          : `<span class="muted">${text(row.knowledge)}</span>`,
        `<span class="t plain"><span>${text(row.reviews)}</span>${
          row.failed > 0
            ? `<span class="sub"><a class="nowrap danger-text" href="${escapeHtml(
                openFailuresHref(row.fullName),
              )}">${plural(row.failed, "open failure")}</a></span>`
            : ""
        }</span>`,
        text(row.cost),
      ],
    })),
  });
}

/** The card under the head: nothing added, nothing matching, or the table. */
function repoList(
  shown: number,
  total: number,
  parts: { filters: string; table: string; add: boolean },
): string {
  const { filters, table, add } = parts;
  return total === 0
    ? dsCard({
        body: dsEmpty({
          title: "No repositories",
          lead: "Add a repository to generate knowledge and review pull requests.",
          icon: "layout-grid",
          actions: add
            ? `<a class="btn pri sm" href="/repos/new">${icon("plus")}Add repository</a>`
            : undefined,
        }),
      })
    : shown === 0
      ? `${filters}${dsCard({
          body: dsEmpty({
            title: "No repositories match",
            lead: "Try another search or tab.",
            icon: "search-x",
          }),
        })}`
      : `${filters}<section class="card" data-async>
    ${skSlot("table")}
    <div class="card-body flush">${table}</div>
    <div class="card-foot"><span>Showing ${shown} of ${plural(total, "repository", "repositories")}</span></div>
  </section>`;
}

function homePage(
  username: string,
  parts: {
    lead: string;
    shown: number;
    add: boolean;
    cards: string;
    script: string;
  },
): Response {
  const { lead, shown, add, cards, script } = parts;
  return html(
    layout({
      title: "Repositories · co-maintainer",
      username,
      active: "/",
      body: `${dsPage(
        `${dsHead({
          title: "Repositories",
          lead,
          actions: `${
            shown === 0 && allowsPage("/setup")
              ? `<a class="btn" href="/setup">Get started</a>`
              : ""
          }${add ? `<a class="btn pri" href="/repos/new">${icon("plus")}Add repository</a>` : ""}`,
        })}${cards}`,
      )}${script}`,
    }),
  );
}

export function renderHome(
  username: string,
  rows: HomeRow[],
  checklist: SetupItem[],
  filter: HomeFilter,
  /** Repositories GitHub put back in the App's installation, still off. */
  returned: string[] = [],
): Response {
  const lead = leadLine(filter);
  const setupCard = setupBanner(checklist);
  const add = allows("repos.manage");
  const back = returnedCards(returned);
  const script = returnedScript(returned);
  const body = repoList(rows.length, filter.total, {
    filters: listFilters(filter),
    table: repoTable(rows),
    add,
  });
  return homePage(username, {
    lead,
    shown: rows.length,
    add,
    cards: `${setupCard}${back}${body}`,
    script,
  });
}
