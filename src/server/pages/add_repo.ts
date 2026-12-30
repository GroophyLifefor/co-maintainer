import { html, layout, skSlot, text } from "./layout.ts";
import { dsCard, dsHead, dsNotice, dsPage } from "./ds.ts";
import { icon } from "./ui.ts";
import { readConfig } from "../../config.ts";
import { TEMPLATE_INFO } from "../../services/review_policy.ts";
import { scriptJson } from "./script_json.ts";

export type RepoChoice = {
  fullName: string;
  account: string;
  alreadyActive: boolean;
};

type Picker = {
  repos: RepoChoice[];
  error?: string;
  errorLink?: string;
};

type PolicyChoices = {
  choices: { name: string; label: string; description: string }[];
  initial: string;
};

// An error that names a place gets a button to it.
function errorNotice(picker: Picker): string {
  return picker.error
    ? dsNotice("danger", {
        title: picker.error,
        actions: picker.errorLink
          ? `<a class="btn" href="${text(picker.errorLink)}">Open Settings</a>`
          : "",
      })
    : "";
}

function repoOptions(all: RepoChoice[]): string {
  const groups = new Map<string, RepoChoice[]>();
  for (const repo of all) {
    const list = groups.get(repo.account) ?? [];
    list.push(repo);
    groups.set(repo.account, list);
  }
  return [...groups.entries()]
    .map(
      ([account, repos]) =>
        `<optgroup label="${text(account)}">${repos
          .map(
            (repo) =>
              `<option value="${text(repo.fullName)}"${
                repo.alreadyActive ? " disabled" : ""
              }>${text(repo.fullName)}${repo.alreadyActive ? " (already added)" : ""}</option>`,
          )
          .join("")}</optgroup>`,
    )
    .join("");
}

// What a repository added now would follow if nobody chooses: the server
// default when there is one, otherwise the simple switches, which behave
// exactly like "everyone".
function policyChoices(): PolicyChoices {
  const serverDefault = readConfig().reviewPolicy;
  const choices = [
    ...TEMPLATE_INFO,
    ...(typeof serverDefault === "object"
      ? [
          {
            name: "__server",
            label: "Server default (custom rules)",
            description: "The custom rules set for the whole server.",
          },
        ]
      : []),
  ];
  const initial =
    typeof serverDefault === "string"
      ? serverDefault
      : typeof serverDefault === "object"
        ? "__server"
        : "everyone";
  return { choices, initial };
}

function repoForm(options: string, canAdd: boolean): string {
  const select = `<select class="inp" id="repo" aria-describedby="repo-err"${canAdd ? "" : " disabled"}>
          <option value="">Choose a repository</option>
          ${options}
        </select>`;
  return `<div class="fields one"><div class="field">
        <label for="repo">Repository</label>
        <div class="row">${select}<button type="button" class="btn" id="preview"${canAdd ? "" : " disabled"}>Show the plan</button></div>
        <p class="err" id="repo-err" hidden>Choose a repository first.</p>
        <p class="hint">Not listed? <a href="/settings/github">Install the GitHub App on it</a> and reload this page to see it.</p>
      </div>
      <details class="plain" id="cli-equivalent"><summary>${icon("chevron-right")}CLI equivalent</summary><code>co-maintainer init owner/repo</code></details></div>`;
}

// punctuation: code, a script the page runs in the browser
function planScript(policy: PolicyChoices): string {
  return `<script>
var plan = null;
var POLICY = ${scriptJson(policy)};
function el(tag, cls, content) {
  var node = document.createElement(tag);
  if (cls) node.className = cls;
  if (content !== undefined) node.textContent = content;
  return node;
}
function stat(label, value) {
  var box = el("div", "stat");
  box.appendChild(el("span", "k", label));
  box.appendChild(el("span", "s", value));
  return box;
}
function showPlan(data) {
  plan = data;
  var box = document.getElementById("plan");
  box.hidden = false;
  box.replaceChildren();
  var sum = data.summary;
  var head = el("div", "card-head");
  var headText = document.createElement("div");
  var heading = el("h2", "", "Plan for " + data.repo);
  heading.tabIndex = -1;
  headText.appendChild(heading);
  headText.appendChild(el("p", "", "co-maintainer reads the history once, learns the review guide from it, then reviews new pull requests."));
  head.appendChild(headText);
  box.appendChild(head);
  var body = el("div", "card-body");
  var stats = el("div", "grid-3");
  stats.appendChild(stat("Time", sum.recommended.time));
  stats.appendChild(stat("GitHub", sum.recommended.github));
  stats.appendChild(stat("Setup cost", sum.recommended.cost));
  body.appendChild(stats);
  var dl = el("dl", "dl");
  function row(term, node) {
    dl.appendChild(el("dt", "", term));
    var dd = document.createElement("dd");
    dd.appendChild(node);
    dl.appendChild(dd);
  }
  function plain(value) { return document.createTextNode(value); }
  function code(value) { return el("code", "", value); }
  row("Recommended", plain(sum.recommended.label));
  row("Command", code(data.command));
  if (sum.faster) {
    row("Faster", plain(sum.faster.label + " · " + sum.faster.time + ", " + sum.faster.github + ", " + sum.faster.cost + (sum.faster.fits ? ", fits in 30 minutes" : "")));
    row("Faster command", code(sum.faster.command));
  }
  row("Reviews after that", plain(sum.review));
  row("Basis", plain(sum.basis));
  body.appendChild(dl);
  if (data.reasons && data.reasons.length) {
    var ul = el("ul", "facts muted");
    data.reasons.forEach(function(reason) { ul.appendChild(el("li", "", reason)); });
    body.appendChild(ul);
  }
  var choose = el("fieldset", "fieldset wide");
  choose.appendChild(el("legend", "", "Who gets a review"));
  var choices = el("div", "choices");
  POLICY.choices.forEach(function(item) {
    var id = "policy-" + item.name;
    var label = el("label", "choice");
    label.setAttribute("for", id);
    var radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "policy";
    radio.id = id;
    radio.value = item.name;
    radio.checked = item.name === POLICY.initial;
    label.appendChild(radio);
    label.appendChild(el("b", "", item.label));
    label.appendChild(el("span", "", item.description));
    choices.appendChild(label);
  });
  choose.appendChild(choices);
  body.appendChild(choose);
  body.appendChild(el("p", "hint", "You can change this later in the repository settings."));
  var actions = el("div", "actions start");
  var confirm = el("button", "btn pri", "Add and start init");
  confirm.type = "button";
  confirm.id = "confirm";
  var cancel = el("button", "btn", "Cancel");
  cancel.type = "button";
  cancel.addEventListener("click", function() {
    plan = null;
    box.hidden = true;
    box.replaceChildren();
  });
  actions.appendChild(confirm);
  actions.appendChild(cancel);
  body.appendChild(actions);
  box.appendChild(body);
  confirm.addEventListener("click", function() {
    var repo = document.getElementById("repo").value.trim();
    if (!repo || !plan) return;
    var picked = document.querySelector('input[name="policy"]:checked');
    var request = { repo: repo, patch: plan.patch };
    // The server default is followed, not copied, so it is only sent when
    // this repository is meant to differ from it.
    if (picked && picked.value !== POLICY.initial) request.reviewPolicy = picked.value;
    postAndGo("/api/repos", request, "/activity", confirm);
  });
}
document.getElementById("preview").addEventListener("click", function() {
  var btn = this;
  var err = document.getElementById("repo-err");
  var field = document.getElementById("repo");
  var repo = field.value.trim();
  if (!repo) {
    err.hidden = false;
    field.setAttribute("aria-invalid", "true");
    field.focus();
    return;
  }
  err.hidden = true;
  field.removeAttribute("aria-invalid");
  run(btn, btn.closest("[data-async]"), async function() {
    var data = await api("POST", "/api/repos/preview", { repo: repo });
    showPlan(data);
  });
});
</script>`;
}

function addRepoPage(notice: string, form: string): string {
  return `${dsPage(`${dsHead({
    title: "Add repository",
    crumbs: [{ label: "Repositories", href: "/" }, { label: "Add repository" }],
    lead: "Pick a repository this App can access. Nothing is read or written until you confirm the plan.",
  })}${notice}<div data-async>${skSlot()}${dsCard({
    title: "Repository",
    lead: "The list comes from the GitHub App installations. A repository that is missing here needs the App installed on it.",
    body: form,
  })}</div>
  <section class="card" id="plan" aria-live="polite" hidden></section>`)}
`;
}

export function renderAddRepo(username: string, picker: Picker): Response {
  const notice = errorNotice(picker);
  const options = repoOptions(picker.repos);
  const canAdd = picker.repos.some((repo) => !repo.alreadyActive);
  const policy = policyChoices();
  const form = repoForm(options, canAdd);
  return html(
    layout({
      title: "Add repository · co-maintainer",
      username,
      active: "/",
      body: addRepoPage(notice, form) + planScript(policy),
    }),
  );
}
