/** Settings > Account: the GitHub account the signed in user linked. */
import type { GithubLink } from "../../../ee/rbac/github_link.ts";
import { escapeHtml, html, layout, text } from "./layout.ts";
import { dsHead, dsNotice, dsPage } from "./ds.ts";
import { settingsCard } from "./settings_ui.ts";

/** Why linking did not happen, by the code the callback redirects with. */
export const LINK_ERRORS = {
  taken: "This GitHub account is already linked to another user.",
  unconfirmed: "GitHub did not confirm the account. Try again.",
};

export type LinkError = keyof typeof LINK_ERRORS;

const EXPIRED = "Your GitHub link expired. Link again.";

const NOT_SET_UP =
  "This server has no GitHub App client ID and secret yet, so accounts cannot be linked.";

const SCRIPT = `
var unlink = document.getElementById("github-unlink");
if (unlink) unlink.addEventListener("click", async function () {
  unlink.disabled = true;
  try {
    await api("DELETE", "/api/account/github");
    location.assign("/settings/account");
  } catch (err) {
    unlink.disabled = false;
    document.getElementById("github-result").textContent = err.message;
  }
});
`;

function card(link: GithubLink, canLink: boolean): string {
  const linkButton = (label: string, tone = "") =>
    canLink
      ? `<a class="btn${tone}" href="/auth/github/link">${label}</a>`
      : "";
  if (link.state === "linked") {
    return settingsCard({
      id: "account-github",
      title: "Linked account",
      async: false,
      body: `<p>GitHub: <b>@${text(link.login)}</b></p><div class="actions start">${linkButton(
        "Change",
      )}<button type="button" class="btn" id="github-unlink">Unlink</button></div><p id="github-result" role="status" class="err"></p>`,
    });
  }
  return settingsCard({
    id: "account-github",
    title: "Link your GitHub account",
    async: false,
    body: `<p>You see the repositories that account can access.</p><p>Until you link one, you see no repositories.</p>${
      canLink
        ? `<div class="actions start">${linkButton("Link GitHub account", " pri")}</div>`
        : `<p class="hint body">${escapeHtml(NOT_SET_UP)}</p>`
    }`,
  });
}

export function renderAccount(
  username: string,
  link: GithubLink,
  opts: { canLink: boolean; error?: LinkError },
): Response {
  const message = opts.error
    ? LINK_ERRORS[opts.error]
    : link.state === "expired"
      ? EXPIRED
      : undefined;
  return html(
    layout({
      title: "Account",
      username,
      active: "/settings/account",
      body: `${dsPage(
        `${dsHead({
          title: "Account",
          lead: "Your own settings on this server.",
          crumbs: [{ label: "Settings" }, { label: "Account" }],
        })}${
          message
            ? dsNotice(opts.error ? "danger" : "warn", { title: message })
            : ""
        }<div class="cards">${card(link, opts.canLink)}</div>`,
      )}<script>${SCRIPT}</script>`,
    }),
    200,
    { "cache-control": "no-store" },
  );
}
