import {
  empty,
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
import { alert, badge, icon, segmented } from "./ui.ts";
import type { RepoState } from "../../services/repo_list.ts";

const STATE_BADGE: Record<RepoState, string> = {
  reviewing: badge("emerald", "Reviewing", { icon: "circle-check" }),
  paused: badge("neutral", "Paused", { icon: "circle-pause" }),
  "setting-up": badge("sky", "Setting up", { icon: "loader" }),
  "setup-failed": badge("red", "Setup failed", { icon: "circle-alert" }),
};

export function renderLogin(opts: {
  next: string;
  error?: string;
  showPassword: boolean;
  showGithub: boolean;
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
      ? "Only the one GitHub account this server allows can sign in this way. "
      : ""
  }Locked out? Run <code>co-maintainer login-link</code> on the server.`;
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

export function renderHome(
  username: string,
  rows: {
    fullName: string;
    state: RepoState;
    autoOn: boolean;
    fromCli?: boolean;
    knowledge: string;
    knowledgeAt?: string;
    reviews: string;
    failed: number;
    cost: string;
  }[],
  checklist: SetupItem[],
  /** `rows` is already filtered, `total` and `reviewing` count every
   * repository so the lead and the tabs do not shrink with the filter. */
  filter: { q: string; status: string; total: number; reviewing: number },
  /** Repositories GitHub put back in the App's installation, still off. */
  returned: string[] = [],
): Response {
  const lead =
    filter.total === 0
      ? "No repositories yet. Add one to start."
      : `${plural(filter.total, "repository", "repositories")} · ${filter.reviewing} reviewing pull requests automatically`;
  const remaining = checklist.filter((item) => !item.done);
  // One compact banner pointing at /setup, where the steps live. It is
  // hidden entirely once everything is done, so a finished install is not
  // told to "finish" anything.
  const setupCard =
    remaining.length === 0
      ? ""
      : `<div id="finish-setup">${alert("amber", {
          title: "Setup is not finished",
          body: `${checklist.length - remaining.length}/${checklist.length} done · ${text(
            remaining[0]!.detail,
          )}`,
          icon: "list-checks",
          action: `<a class="btn out sm" href="/setup">Continue${icon("arrow-right", "arr")}</a>`,
        })}</div>`;
  // A repository back in the installation stays off until someone resumes
  // it, so the owner is told here, where the list no longer shows it.
  const returnedCards = returned
    .map(
      (name) =>
        `<div class="returned">${alert("amber", {
          title: name,
          body: "This repository is back in the installation. Reviews stay off until you resume them.",
          icon: "refresh-cw",
          action: `<button class="btn out sm" type="button" data-resume="${text(name)}">Resume reviews</button>`,
        })}</div>`,
    )
    .join("");
  const returnedScript = returned.length
    ? `<script>
document.querySelectorAll("[data-resume]").forEach(function (button) {
  button.addEventListener("click", function () {
    var repo = button.getAttribute("data-resume");
    postAndGo("/api/repos/" + repo + "/resume", {}, "/repos/" + repo + "/knowledge", button);
  });
});
</script>`
    : "";
  // Tabs keep the search and the search keeps the tab, so both filters
  // combine without JS.
  const tabHref = (status: string) => {
    const params = new URLSearchParams();
    if (status !== "all") params.set("status", status);
    if (filter.q) params.set("q", filter.q);
    const query = params.toString();
    return query ? `/?${query}` : "/";
  };
  const current =
    filter.status === "reviewing" || filter.status === "paused"
      ? filter.status
      : "all";
  const filters = `<div class="filters">
    <form class="sbox" method="get" action="/" role="search">${icon("search")}<input class="inp" type="search" name="q" value="${text(
      filter.q,
    )}" placeholder="Search repositories" aria-label="Search repositories">${
      current === "all"
        ? ""
        : `<input type="hidden" name="status" value="${current}">`
    }</form>
    ${segmented([
      { label: "All", href: tabHref("all"), on: current === "all" },
      {
        label: "Reviewing",
        icon: "circle-check",
        href: tabHref("reviewing"),
        on: current === "reviewing",
      },
      {
        label: "Paused",
        icon: "circle-pause",
        href: tabHref("paused"),
        on: current === "paused",
      },
    ])}
  </div>`;
  const body =
    filter.total === 0
      ? empty(
          "No repositories",
          "Add a repository to generate knowledge and review pull requests.",
          `<a class="btn primary sm" href="/repos/new">${icon("plus")}Add repository</a>`,
        )
      : rows.length === 0
        ? `${filters}${empty("No repositories match", "Try another search or tab.")}`
        : `${filters}<div class="card" data-async>
    ${skSlot("table")}
    <div class="bd flush">
      <table>
        <thead><tr>
          <th>Repository</th><th>Status</th><th>Knowledge</th>
          <th class="num">Reviews (30d)</th><th class="num">Cost (30d)</th><th></th>
        </tr></thead>
        <tbody>
          ${rows
            .map(
              (row) =>
                `<tr>
            <td><a class="strong" href="/repos/${text(row.fullName)}">${text(row.fullName)}</a><span class="sub">${
              row.fromCli
                ? "Added from CLI"
                : row.autoOn
                  ? "Automatic review on"
                  : "Automatic review off"
            }</span></td>
            <td>${STATE_BADGE[row.state]}</td>
            <td>${text(row.knowledge)}${
              row.knowledgeAt
                ? `<div class="dim" style="font-size:13px">${when(row.knowledgeAt)}</div>`
                : ""
            }</td>
            <td class="num">${text(row.reviews)}${
              row.failed > 0
                ? `<a class="sub fail-link" href="${escapeHtml(
                    openFailuresHref(row.fullName),
                  )}">${plural(row.failed, "open failure")}</a>`
                : ""
            }</td>
            <td class="num">${text(row.cost)}</td>
            <td class="num"><a class="btn out sm" href="/repos/${text(row.fullName)}">Open${icon(
              "arrow-right",
              "arr",
            )}</a></td>
          </tr>`,
            )
            .join("")}
        </tbody>
      </table>
    </div>
    <div class="ft"><span>Showing ${rows.length} of ${plural(filter.total, "repository", "repositories")}</span></div>
  </div>`;
  return html(
    layout({
      title: "Repositories · co-maintainer",
      username,
      active: "/",
      body: `<div class="wrap">
  <div class="pagehead">
    <div><h1>Repositories</h1><p class="lead">${text(lead)}</p></div>
    <div class="actions">${
      rows.length === 0 ? `<a class="btn" href="/setup">Get started</a>` : ""
    }<a class="btn primary" href="/repos/new">${icon("plus")}Add repository</a></div>
  </div>
  ${setupCard}
  ${returnedCards}
  ${body}
</div>${returnedScript}`,
    }),
  );
}
