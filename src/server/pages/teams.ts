/** Settings > Teams: which repositories a team's leads can change, and who is
 * in the team. An admin (`manage`) changes all of it. A Team lead gets the
 * teams they lead and only their people: no repositories, no roles. */
import { ownerOf, type Team } from "../../../ee/rbac/teams.ts";
import { escapeHtml, html, layout, text } from "./layout.ts";
import {
  dsCard,
  dsHead,
  dsNotice,
  dsPage,
  dsTable,
  dsTitleCell,
} from "./ds.ts";
import { fld } from "./settings_ui.ts";

const EMPTY =
  "No teams yet. Without a team nobody but an admin can change a repository.";

/** What the Add dialogs offer: the repositories on the server and the listed
 * users. */
export type TeamChoices = {
  repos: string[];
  users: { id: number; login: string | null }[];
};

const SCRIPT = `
document.querySelectorAll("[data-open]").forEach(function (button) {
  button.addEventListener("click", function () {
    var dialog = document.getElementById(button.getAttribute("data-open"));
    var form = dialog.querySelector("form");
    form.reset();
    form.querySelector("[role=alert]").textContent = "";
    showKind(form);
    dialog.showModal();
  });
});
document.querySelectorAll("[data-close]").forEach(function (button) {
  button.addEventListener("click", function () {
    button.closest("dialog").close();
  });
});
function showKind(form) {
  var picked = form.querySelector("[name=kind]:checked");
  if (!picked) return;
  form.querySelectorAll("[data-kind]").forEach(function (field) {
    field.hidden = field.getAttribute("data-kind") !== picked.value;
  });
  var list = form.querySelector('[data-kind="' + picked.value + '"] select');
  form.querySelector("[type=submit]").disabled = !list || list.options.length === 0;
}
document.querySelectorAll("form[data-team-form]").forEach(function (form) {
  form.addEventListener("change", function () {
    showKind(form);
  });
  form.addEventListener("submit", async function (event) {
    event.preventDefault();
    var submit = form.querySelector("[type=submit]");
    var result = form.querySelector("[role=alert]");
    var kind = form.getAttribute("data-team-form");
    var path = form.getAttribute("data-path");
    var body;
    if (kind === "team") body = { name: form.elements.name.value };
    else if (kind === "person") body = { user: Number(form.elements.user.value), role: form.elements.role.value };
    else body = { kind: form.elements.kind.value, value: form.elements[form.elements.kind.value].value };
    submit.disabled = true;
    result.textContent = "";
    try {
      var made = await api("POST", path, body);
      if (kind === "team") location.href = "/settings/teams/" + made.id;
      else location.reload();
    } catch (err) {
      submit.disabled = false;
      result.textContent = err.message;
    }
  });
});
document.querySelectorAll("select[data-role-of]").forEach(function (select) {
  var before = select.value;
  select.addEventListener("change", async function () {
    select.disabled = true;
    try {
      await api("PATCH", select.getAttribute("data-role-of"), { role: select.value });
      before = select.value;
    } catch (err) {
      select.value = before;
      toast(err.message);
    }
    select.disabled = false;
  });
});
document.querySelectorAll("[data-remove]").forEach(function (button) {
  button.addEventListener("click", async function () {
    var question = button.getAttribute("data-ask");
    if (question && !confirm(question)) return;
    var body = button.hasAttribute("data-kind")
      ? { kind: button.getAttribute("data-kind"), value: button.getAttribute("data-value") }
      : undefined;
    button.disabled = true;
    try {
      await api("DELETE", button.getAttribute("data-remove"), body);
      var next = button.getAttribute("data-next");
      if (next) location.href = next;
      else location.reload();
    } catch (err) {
      button.disabled = false;
      toast(err.message);
    }
  });
});
`;

const ROLE_LABELS = { lead: "Lead", member: "Member" } as const;

const personName = (login: string | null) => login ?? "admin";

function dialog(opts: {
  id: string;
  title: string;
  form: string;
  path: string;
  body: string;
  submit: string;
  disabled?: boolean;
}): string {
  return `<dialog class="dlg ds" id="${opts.id}" aria-labelledby="${opts.id}-title"><form data-team-form="${opts.form}" data-path="${opts.path}" novalidate>
  <div class="dlg-head"><h2 id="${opts.id}-title">${opts.title}</h2></div>
  <div class="dlg-body">${opts.body}<p role="alert" class="err"></p></div>
  <div class="dlg-foot"><button type="button" class="btn" data-close>Cancel</button><button type="submit" class="btn pri"${opts.disabled ? " disabled" : ""}>${opts.submit}</button></div>
</form></dialog>`;
}

function select(
  id: string,
  name: string,
  options: { value: string; label: string }[],
): string {
  return `<select class="inp" id="${id}" name="${name}">${options
    .map(
      (option) =>
        `<option value="${escapeHtml(option.value)}">${text(option.label)}</option>`,
    )
    .join("")}</select>`;
}

function page(
  username: string,
  title: string,
  content: string,
  status = 200,
): Response {
  return html(
    layout({
      title: `${title} · co-maintainer`,
      username,
      active: "/settings/teams",
      body: content,
    }),
    status,
    { "cache-control": "no-store" },
  );
}

/** "acme/* (all), 1 more": the first row and how many follow it. */
function repoSummary(repos: Team["repos"]): string {
  const first = repos[0];
  if (!first) return `<span class="muted">none</span>`;
  const name =
    first.kind === "org" ? `${first.value}/* (all)` : String(first.value);
  return text(
    repos.length > 1 ? `${name}, ${repos.length - 1} more` : String(name),
  );
}

/** `teams` is undefined when they could not be read. A Team lead's list
 * leaves the repositories out: they may not see all of them. */
export function renderTeams(
  username: string,
  teams: Team[] | undefined,
  manage: boolean,
): Response {
  const head = dsHead({
    title: "Teams",
    lead: manage
      ? "Which repositories a team lead can change."
      : "The teams you lead.",
    crumbs: [{ label: "Settings" }, { label: "Teams" }],
    actions:
      teams && manage
        ? `<button type="button" class="btn pri" data-open="team-new">New team</button>`
        : "",
  });
  if (!teams) {
    return page(
      username,
      "Teams",
      dsPage(
        `${head}${dsNotice("danger", {
          title: "Could not load teams.",
          actions: `<a class="btn sm" href="/settings/teams">Retry</a>`,
        })}`,
      ),
    );
  }
  const list = teams.length
    ? dsCard({
        id: "teams",
        flush: true,
        body: dsTable({
          id: "teams-table",
          columns: [
            { label: "Team" },
            ...(manage ? [{ label: "Repositories" }] : []),
            { label: "People" },
            { label: "Leads" },
          ],
          rows: teams.map((team) => {
            const leads = team.people
              .filter((person) => person.role === "lead")
              .map((person) => personName(person.login));
            return {
              href: `/settings/teams/${team.id}`,
              cells: [
                dsTitleCell(text(team.name), `/settings/teams/${team.id}`),
                ...(manage ? [repoSummary(team.repos)] : []),
                String(team.people.length),
                leads.length
                  ? text(leads.join(", "))
                  : `<span class="muted">none</span>`,
              ],
            };
          }),
        }),
      })
    : `<p class="muted">${EMPTY}</p>`;
  const add = !manage
    ? ""
    : dialog({
        id: "team-new",
        title: "New team",
        form: "team",
        path: "/api/teams",
        submit: "Create team",
        body: fld({
          id: "team-name",
          label: "Name",
          control: `<input class="inp" id="team-name" name="name" maxlength="64" autocomplete="off" autofocus>`,
        }),
      });
  return page(
    username,
    "Teams",
    `${dsPage(`${head}${list}`)}${add}<script>${SCRIPT}</script>`,
  );
}

function reposCard(team: Team, onServer: string[]): string {
  const api = `/api/teams/${team.id}/repos`;
  const rows = team.repos.map((row) => {
    const label =
      row.kind === "org"
        ? `All repositories in ${row.value} (${
            onServer.filter(
              (repo) => ownerOf(repo).toLowerCase() === row.value.toLowerCase(),
            ).length
          })`
        : row.value;
    return {
      cells: [
        text(label),
        `<div class="row-acts"><button type="button" class="btn sm" data-remove="${api}" data-kind="${row.kind}" data-value="${escapeHtml(
          row.value,
        )}" aria-label="Remove ${escapeHtml(label)}">Remove</button></div>`,
      ],
    };
  });
  return dsCard({
    id: "team-repos",
    title: "Repositories",
    actions: `<button type="button" class="btn sm" data-open="repo-add">Add</button>`,
    flush: rows.length > 0,
    body: rows.length
      ? dsTable({
          columns: [
            { label: "Repository" },
            { label: "Actions", action: true },
          ],
          rows,
        })
      : `<p class="muted">No repositories yet.</p>`,
  });
}

function peopleCard(team: Team, manage: boolean): string {
  const api = `/api/teams/${team.id}/people`;
  const rows = team.people.map((person) => {
    const name = personName(person.login);
    const option = (value: "lead" | "member", label: string) =>
      `<option value="${value}"${person.role === value ? " selected" : ""}>${label}</option>`;
    const role = manage
      ? `<select class="inp" data-role-of="${api}/${person.user}" aria-label="Role of ${escapeHtml(name)}">${option("lead", "Lead")}${option("member", "Member")}</select>`
      : ROLE_LABELS[person.role];
    const remove =
      manage || person.role === "member"
        ? `<div class="row-acts"><button type="button" class="btn sm" data-remove="${api}/${person.user}" aria-label="Remove ${escapeHtml(name)}">Remove</button></div>`
        : "";
    return { cells: [text(name), role, remove] };
  });
  return dsCard({
    id: "team-people",
    title: "People",
    actions: `<button type="button" class="btn sm" data-open="person-add">Add</button>`,
    flush: rows.length > 0,
    body: rows.length
      ? dsTable({
          columns: [
            { label: "Name" },
            { label: "Role" },
            { label: "Actions", action: true },
          ],
          rows,
        })
      : `<p class="muted">No people yet.</p>`,
  });
}

function repoDialog(team: Team, onServer: string[]): string {
  const held = new Set(
    team.repos.map((row) => `${row.kind}:${row.value.toLowerCase()}`),
  );
  const free = (kind: "one" | "org", values: string[]) =>
    values
      .filter((value) => !held.has(`${kind}:${value.toLowerCase()}`))
      .map((value) => ({ value, label: value }));
  const repos = free("one", onServer);
  const orgs = free("org", [...new Set(onServer.map(ownerOf))]);
  const choice = (value: string, label: string, checked: boolean) =>
    `<label class="choice"><input type="radio" name="kind" value="${value}"${checked ? " checked" : ""}><b>${label}</b></label>`;
  const picker = (
    kind: "one" | "org",
    label: string,
    options: { value: string; label: string }[],
  ) =>
    `<div data-kind="${kind}"${kind === "org" ? " hidden" : ""}>${fld({
      id: `repo-add-${kind}`,
      label,
      control: select(`repo-add-${kind}`, kind, options),
      hint: options.length ? "" : "Nothing on this server is left to add.",
    })}</div>`;
  return dialog({
    id: "repo-add",
    title: "Add repositories",
    form: "repo",
    path: `/api/teams/${team.id}/repos`,
    submit: "Add",
    disabled: repos.length === 0,
    body: `<fieldset class="fieldset"><legend>What to add</legend><div class="choices">${choice("one", "One repository", true)}${choice("org", "All repositories in an organization", false)}</div></fieldset>${picker("one", "Repository", repos)}${picker("org", "Organization", orgs)}`,
  });
}

/** A Team lead cannot open Users, so their dialog names it without a link and
 * adds a Member without asking for a role. */
function personDialog(
  team: Team,
  users: TeamChoices["users"],
  manage: boolean,
): string {
  const held = new Set(team.people.map((person) => person.user));
  const free = users
    .filter((user) => !held.has(user.id))
    .map((user) => ({
      value: String(user.id),
      label: personName(user.login),
    }));
  return dialog({
    id: "person-add",
    title: "Add a person",
    form: "person",
    path: `/api/teams/${team.id}/people`,
    submit: "Add",
    disabled: free.length === 0,
    body: `${fld({
      id: "person-add-user",
      label: "User",
      control: select("person-add-user", "user", free),
      hint: personHint(free.length > 0, manage),
    })}${
      manage
        ? fld({
            id: "person-add-role",
            label: "Role",
            control: select("person-add-role", "role", [
              { value: "member", label: ROLE_LABELS.member },
              { value: "lead", label: ROLE_LABELS.lead },
            ]),
          })
        : `<input type="hidden" name="role" value="member">`
    }`,
  });
}

function personHint(anyFree: boolean, manage: boolean): string {
  if (!manage) {
    return anyFree
      ? "You add a Member. People come from the Users list, which admins manage."
      : "Every user is in the team. An admin adds more users.";
  }
  return anyFree
    ? `People come from <a href="/settings/users">Users</a>.`
    : `Every user is in the team. Add more in <a href="/settings/users">Users</a>.`;
}

export function renderTeam(
  username: string,
  team: Team,
  choices: TeamChoices,
  manage: boolean,
): Response {
  const head = dsHead({
    title: team.name,
    lead: manage
      ? "Leads of this team can change these repositories."
      : "Add and remove the members of this team.",
    crumbs: [
      { label: "Settings" },
      { label: "Teams", href: "/settings/teams" },
      { label: team.name },
    ],
    actions: manage
      ? `<button type="button" class="btn danger" data-remove="/api/teams/${team.id}" data-next="/settings/teams" data-ask="${escapeHtml(
          `Delete the team ${team.name}? Users and repositories stay. Its leads lose their rights on them.`,
        )}">Delete team</button>`
      : "",
  });
  return page(
    username,
    team.name,
    `${dsPage(`${head}${manage ? reposCard(team, choices.repos) : ""}${peopleCard(team, manage)}`)}${manage ? repoDialog(team, choices.repos) : ""}${personDialog(team, choices.users, manage)}<script>${SCRIPT}</script>`,
  );
}
