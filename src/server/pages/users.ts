/** Settings > Users: who can sign in to this server and who is an admin. */
import {
  adminHold,
  type ListedUser,
  type SignInMethods,
} from "../../../ee/rbac/users.ts";
import { escapeHtml, html, layout, text, when } from "./layout.ts";
import { dsHead, dsNotice, dsPage, dsTable, dsCard } from "./ds.ts";
import { icon } from "./ui.ts";
import { fld } from "./settings_ui.ts";

const HELD = {
  "last-admin": "At least one admin is needed.",
  "no-sign-in": "At least one admin who can sign in is needed.",
};

const SCRIPT = `
var dialog = document.getElementById("user-add");
var form = document.getElementById("user-add-form");
var result = document.getElementById("user-add-result");
document.querySelectorAll("[data-user-add]").forEach(function (button) {
  button.addEventListener("click", function () {
    form.reset();
    result.textContent = "";
    dialog.showModal();
  });
});
document.getElementById("user-add-cancel").addEventListener("click", function () {
  dialog.close();
});
form.addEventListener("submit", async function (event) {
  event.preventDefault();
  var submit = form.querySelector("[type=submit]");
  submit.disabled = true;
  result.textContent = "";
  try {
    await api("POST", "/api/users", { username: form.elements.username.value });
    location.reload();
  } catch (err) {
    submit.disabled = false;
    result.textContent = err.message;
  }
});
document.querySelectorAll(".menu[popover]").forEach(function (menu) {
  menu.addEventListener("toggle", function (event) {
    if (event.newState !== "open") return;
    var at = document.querySelector('[popovertarget="' + menu.id + '"]').getBoundingClientRect();
    var below = at.bottom + 4;
    if (below + menu.offsetHeight > window.innerHeight) below = at.top - menu.offsetHeight - 4;
    menu.style.top = Math.max(4, below) + "px";
    menu.style.left = Math.max(4, at.right - menu.offsetWidth) + "px";
  });
});
document.querySelectorAll("[data-user-action]").forEach(function (button) {
  button.addEventListener("click", async function () {
    var action = button.getAttribute("data-user-action");
    var path = "/api/users/" + button.getAttribute("data-user");
    var question = button.getAttribute("data-ask");
    if (question && !confirm(question)) return;
    button.disabled = true;
    try {
      if (action === "admin") await api("PATCH", path, { admin: true });
      else if (action === "member") await api("PATCH", path, { admin: false });
      else if (action === "unlink") await api("DELETE", path + "/github");
      else await api("DELETE", path);
      location.reload();
    } catch (err) {
      button.disabled = false;
      toast(err.message);
    }
  });
});
`;

function roles(user: ListedUser): string {
  if (user.isAdmin) return "Admin";
  const held = (["lead", "member"] as const).flatMap((role) => {
    const names = user.teams.filter((team) => team.role === role);
    return names.length
      ? [
          `${role === "lead" ? "Lead" : "Member"}: ${names.map((team) => team.name).join(", ")}`,
        ]
      : [];
  });
  return held.join(" · ") || "Member";
}

function menu(
  user: ListedUser,
  name: string,
  hold: keyof typeof HELD | undefined,
): string {
  const item = (
    action: string,
    label: string,
    opts: { disabled?: boolean; ask?: string } = {},
  ) =>
    `<button type="button" data-user-action="${action}" data-user="${user.id}"${
      opts.ask ? ` data-ask="${escapeHtml(opts.ask)}"` : ""
    }${opts.disabled ? " disabled" : ""}>${label}</button>`;
  const blocked = hold !== undefined;
  const id = `user-menu-${user.id}`;
  return `<button type="button" class="icon-btn" popovertarget="${id}" aria-label="Actions for ${escapeHtml(
    name,
  )}">${icon("ellipsis")}</button><div class="menu" popover id="${id}">${
    user.isAdmin
      ? item("member", "Remove admin", { disabled: blocked })
      : item("admin", "Make admin")
  }${item("unlink", "Unlink GitHub", { disabled: !user.linkedLogin })}${item(
    "remove",
    "Remove user",
    {
      disabled: blocked,
      ask: `Remove ${name}? They are signed out and cannot sign in again.`,
    },
  )}${hold ? `<p class="hint">${HELD[hold]}</p>` : ""}</div>`;
}

function table(users: ListedUser[], open: SignInMethods): string {
  return dsTable({
    id: "users-table",
    columns: [
      { label: "Name" },
      { label: "Sign-in" },
      { label: "GitHub" },
      { label: "Role / teams" },
      { label: "Last seen" },
      { label: "Actions", action: true },
    ],
    rows: users.map((user) => {
      const name = user.githubLogin ?? "admin";
      return {
        cells: [
          text(name),
          user.githubLogin ? "GitHub" : "Password",
          user.linkedLogin
            ? `@${text(user.linkedLogin)}`
            : `<span class="muted">not linked</span>`,
          text(roles(user)),
          `<span class="muted">${when(user.lastSeenAt)}</span>`,
          menu(user, name, adminHold(users, user, open)),
        ],
      };
    }),
  });
}

const ADD_DIALOG = `<dialog class="dlg ds" id="user-add" aria-labelledby="user-add-title"><form id="user-add-form" novalidate>
  <div class="dlg-head"><h2 id="user-add-title">Add user</h2></div>
  <div class="dlg-body">${fld({
    id: "user-add-name",
    label: "GitHub username",
    control: `<input class="inp" id="user-add-name" name="username" autocomplete="off" spellcheck="false" autofocus>`,
    hint: "They join as a Member.",
  })}<p id="user-add-result" role="alert" class="err"></p></div>
  <div class="dlg-foot"><button type="button" class="btn" id="user-add-cancel">Cancel</button><button type="submit" class="btn pri">Add user</button></div>
</form></dialog>`;

/** `users` is undefined when they could not be read. */
export function renderUsers(
  username: string,
  users: ListedUser[] | undefined,
  open: SignInMethods,
): Response {
  const content = users
    ? `${dsCard({ id: "users", body: table(users, open), flush: true })}${
        users.length <= 1
          ? `<p class="muted">Only you so far. Add a user.</p>`
          : ""
      }`
    : dsNotice("danger", {
        title: "Could not load users.",
        actions: `<a class="btn sm" href="/settings/users">Retry</a>`,
      });
  return html(
    layout({
      title: "Users · co-maintainer",
      username,
      active: "/settings/users",
      body: `${dsPage(
        `${dsHead({
          title: "Users",
          lead: "Who can sign in to this server, and who is an admin.",
          crumbs: [{ label: "Settings" }, { label: "Users" }],
          actions: users
            ? `<button type="button" class="btn pri" data-user-add>Add user</button>`
            : "",
        })}${content}`,
      )}${users ? `${ADD_DIALOG}<script>${SCRIPT}</script>` : ""}`,
    }),
    200,
    { "cache-control": "no-store" },
  );
}
