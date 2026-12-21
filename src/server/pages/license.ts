/** Settings > License: the state of the license in plain words, this
 * installation's id, and the form that loads a file. A file that gives less
 * than the one in use is shown with what it takes away and loads only after a
 * second, deliberate click. */
import { escapeHtml, html, layout, text } from "./layout.ts";
import { alert, badge, card, dl, pageHeader } from "./ui.ts";
import type { LicenseView } from "../../../ee/license/view.ts";

const SCRIPT = `
var box = document.getElementById("license-form");
var field = document.getElementById("license-text");
var result = document.getElementById("license-result");
var confirmBox = document.getElementById("license-confirm");
var pending = "";
function show(message, tone) {
  result.textContent = message;
  result.setAttribute("data-tone", tone);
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

export function renderLicense(
  username: string,
  view: LicenseView,
  installId: string,
): Response {
  const status = card(
    `<div class="sec"><h2>${text(view.headline)} ${badge(view.tone, view.label)}</h2>
    <p>${text(view.body)}</p>
    ${view.notes.map((note) => `<p class="muted">${text(note)}</p>`).join("")}
    ${dl([
      {
        k: "Installation id",
        v: `<code>${escapeHtml(installId)}</code>`,
      },
    ])}</div>`,
  );
  const form = card(
    `<form id="license-form" class="sec">
      <h2>Load a license file</h2>
      <p class="muted">Paste the text of the file, or run <code>co-maintainer set --license=FILE</code> on the server. A file that does not verify is refused and the one in use stays.</p>
      <textarea class="inp" id="license-text" name="text" rows="4" required spellcheck="false" autocomplete="off" aria-label="License file text"></textarea>
      <p id="license-result" role="status" class="muted"></p>
      <button type="submit" class="btn pri">Load license</button>
    </form>
    <div id="license-confirm" class="sec" hidden>
      ${alert("amber", {
        title: "This file gives less than the license in use",
        body: "It would change the following. Nothing has changed yet.",
      })}
      <ul id="license-reductions"></ul>
      <button type="button" class="btn pri" id="license-confirm-go">Load it anyway</button>
      <button type="button" class="btn out" id="license-confirm-cancel">Cancel</button>
    </div>`,
  );
  return html(
    layout({
      title: "License",
      username,
      active: "/settings/license",
      body: `<div class="wrap">${pageHeader({
        title: "License",
        lead: "What this installation is licensed for. Reviews run in every state.",
      })}${status}${form}</div><script>${SCRIPT}</script>`,
    }),
  );
}
