/** Settings > Account: the signed in user's linked GitHub account and their own
 * MCP token. */
import type { GithubLink } from "../../../ee/rbac/github_link.ts";
import { escapeHtml, html, layout, text } from "./layout.ts";
import { dsHead, dsNotice, dsPage } from "./ds.ts";
import { settingsCard } from "./settings_ui.ts";
import { MCP_OFF } from "../api/mcp_token.ts";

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

/** The token itself is only in the answer to New token, so it is put on the
 * page by this script and is gone with the next load. */
const MCP_SCRIPT = `
function mcpSecret(token) {
  var box = document.getElementById("mcp-token-secret");
  var notice = document.createElement("div");
  notice.className = "notice ok";
  notice.setAttribute("role", "status");
  var txt = document.createElement("div");
  txt.className = "txt";
  var title = document.createElement("b");
  title.textContent = "Copy this token now. It is not shown again.";
  var wrap = document.createElement("div");
  wrap.className = "code-wrap";
  var pre = document.createElement("pre");
  pre.className = "code-block";
  var code = document.createElement("code");
  code.textContent = token;
  pre.appendChild(code);
  var copy = document.createElement("button");
  copy.type = "button";
  copy.className = "btn sm copy";
  copy.setAttribute("data-copy", "");
  copy.textContent = "Copy";
  wrap.appendChild(pre);
  wrap.appendChild(copy);
  txt.appendChild(title);
  txt.appendChild(wrap);
  notice.appendChild(txt);
  box.replaceChildren(notice);
}
var newMcp = document.getElementById("mcp-token-new");
var revokeMcp = document.getElementById("mcp-token-revoke");
function mcpState(words) {
  document.getElementById("mcp-token-state").textContent = words;
  revokeMcp.hidden = words === "none";
}
newMcp.addEventListener("click", function () {
  run(newMcp, newMcp.closest("[data-async]"), async function () {
    var made = await api("POST", "/api/account/mcp-token");
    mcpSecret(made.token);
    mcpState("created " + new Date().toISOString().slice(0, 10));
  });
});
revokeMcp.addEventListener("click", function () {
  run(revokeMcp, revokeMcp.closest("[data-async]"), async function () {
    await api("DELETE", "/api/account/mcp-token");
    document.getElementById("mcp-token-secret").replaceChildren();
    mcpState("none");
  });
});
`;

export type McpTokenState = {
  /** When the user made their token. Undefined without one. */
  createdAt?: string;
  /** **co-maintainer MCP access** is off on this server. */
  off: boolean;
};

function mcpCard({ createdAt, off }: McpTokenState): string {
  const state = createdAt
    ? `created <time datetime="${escapeHtml(createdAt)}">${text(createdAt.slice(0, 10))}</time>`
    : "none";
  return settingsCard({
    id: "account-mcp",
    title: "MCP",
    lead: `Your coding agent reads the reviews of the repositories you see. See <a href="https://co-maintainer.com/docs/mcp.html" target="_blank" rel="noopener">co-maintainer MCP</a>.`,
    body: `<p>MCP token: <b id="mcp-token-state">${state}</b></p>${
      off ? `<p class="hint body">${escapeHtml(MCP_OFF)}</p>` : ""
    }<div id="mcp-token-secret"></div><div class="actions start"><button type="button" class="btn pri" id="mcp-token-new"${
      off ? " disabled" : ""
    }>New token</button><button type="button" class="btn" id="mcp-token-revoke"${
      createdAt ? "" : " hidden"
    }>Revoke</button></div>`,
  });
}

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
  opts: { canLink: boolean; error?: LinkError; mcp: McpTokenState },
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
        }<div class="cards">${card(link, opts.canLink)}${mcpCard(opts.mcp)}</div>`,
      )}<script>${SCRIPT}${MCP_SCRIPT}</script>`,
    }),
    200,
    { "cache-control": "no-store" },
  );
}
