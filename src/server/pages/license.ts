/** Settings > License: the state of the license in plain words, this
 * installation's id, and the form that loads a file. A file that gives less
 * than the one in use is shown with what it takes away and loads only after a
 * second, deliberate click. */
import { escapeHtml, html, layout, text } from "./layout.ts";
import { dsBadge, dsDl, dsHead, dsNotice, dsPage, type DsTone } from "./ds.ts";
import { fld, settingsCard } from "./settings_ui.ts";
import type { LicenseView } from "../../../ee/license/view.ts";

const SCRIPT = `
var box = document.getElementById("license-form");
var field = document.getElementById("license-text");
var result = document.getElementById("license-result");
var confirmBox = document.getElementById("license-confirm");
var pending = "";
function show(message, tone) {
  result.textContent = message;
  result.className = tone === "error" ? "err" : "hint body";
}
async function send(confirm) {
  var body = { text: pending || field.value };
  if (confirm) body.confirm = true;
  try {
    await api("POST", "/api/license", body);
    location.reload();
  } catch (err) {
    if (err.code === "needs_confirmation") {
      pending = body.text;
      var list = document.getElementById("license-reductions");
      list.replaceChildren();
      (err.detail || []).forEach(function (line) {
        var li = document.createElement("li");
        li.textContent = line;
        list.appendChild(li);
      });
      confirmBox.hidden = false;
      show("", "");
      return;
    }
    confirmBox.hidden = true;
    pending = "";
    show(err.message, "error");
  }
}
box.addEventListener("submit", function (event) {
  event.preventDefault();
  pending = "";
  confirmBox.hidden = true;
  send(false);
});
document.getElementById("license-confirm-go").addEventListener("click", function () {
  send(true);
});
document.getElementById("license-confirm-cancel").addEventListener("click", function () {
  pending = "";
  confirmBox.hidden = true;
});
`;

const TONE: Record<LicenseView["tone"], DsTone> = {
  emerald: "ok",
  amber: "warn",
  red: "danger",
  sky: "info",
  neutral: "",
};

export function renderLicense(
  username: string,
  view: LicenseView,
  installId: string,
  rolesOff = false,
): Response {
  const status = settingsCard({
    id: "license-status",
    title: view.headline,
    async: false,
    badge: dsBadge(TONE[view.tone], view.label),
    body: `<p>${text(view.body)}</p>${view.notes
      .map((note) => `<p class="hint body">${text(note)}</p>`)
      .join("")}${dsDl([
      {
        k: "Installation id",
        v: `<code class="copy-val">${escapeHtml(installId)}</code>`,
      },
    ])}`,
  });
  const form = settingsCard({
    id: "license-load",
    title: "Load a license file",
    lead: `Paste the text of the file, or run <code>co-maintainer set --license=FILE</code> on the server. A file that does not verify is refused and the one in use stays.`,
    async: false,
    body: `<form id="license-form" class="fields one" novalidate>
      ${fld({
        id: "license-text",
        label: "License",
        control: `<textarea class="inp mono" id="license-text" name="text" rows="6" required spellcheck="false" autocomplete="off" placeholder="-----BEGIN CO-MAINTAINER LICENSE-----"></textarea>`,
      })}
      <p id="license-result" role="status" class="hint body"></p>
      <div><button type="submit" class="btn pri">Load license</button></div>
    </form>
    <div id="license-confirm" hidden>
      ${dsNotice("warn", {
        title: "This file gives less than the license in use",
        body: "It would change the following. Nothing has changed yet.",
      })}
      <ul id="license-reductions" class="facts hint body"></ul>
      <div class="actions start"><button type="button" class="btn pri" id="license-confirm-go">Load it anyway</button><button type="button" class="btn" id="license-confirm-cancel">Cancel</button></div>
    </div>`,
  });
  return html(
    layout({
      title: "License",
      username,
      active: "/settings/license",
      body: `${dsPage(
        `${dsHead({
          title: "License",
          lead: "What this installation is licensed for. Reviews run in every state.",
          crumbs: [{ label: "Settings" }, { label: "License" }],
        })}<div class="cards">${
          rolesOff
            ? dsNotice("warn", {
                title:
                  "Roles are off: the license has no rbac module. Users and teams are kept.",
              })
            : ""
        }${status}${form}</div>`,
      )}<script>${SCRIPT}</script>`,
    }),
  );
}
