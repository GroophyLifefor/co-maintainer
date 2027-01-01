import { allows } from "../allows.ts";
import {
  capped,
  escapeHtml,
  html,
  layout,
  markdown,
  plural,
  skSlot,
  text,
  when,
} from "./layout.ts";
import { COMPARE_FILE_CAP, MAX_COMMITS_COUNTED } from "../../services/drift.ts";
import type { repoKnowledge } from "../../services/dashboard.ts";
import {
  dsCard,
  dsEmpty,
  dsNotice,
  dsPage,
  dsRepoHead,
  dsTable,
  dsTitleCell,
} from "./ds.ts";
import { icon } from "./ui.ts";
import { scriptJson } from "./script_json.ts";

function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

type Data = Awaited<ReturnType<typeof repoKnowledge>>;
type Doc = Data["docs"][number];

function renderBuildNotice(data: Data, sync: boolean): string {
  const drift = data.drift;
  return data.repo.knowledge_built_at
    ? dsNotice("info", {
        titleHtml: `Built ${when(data.repo.knowledge_built_at)}`,
        body: drift
          ? `Since then: <b>${plural(drift.prs_since, "new pull request")}</b>, <b>${plural(drift.prs_updated, "changed pull request")}</b>, <b>${plural(
              capped(drift.commits_since, MAX_COMMITS_COUNTED),
              "new commit",
            )}</b> and <b>${plural(
              capped(drift.files_changed, COMPARE_FILE_CAP),
              "changed file",
            )}</b>. Checked ${when(drift.as_of)}.`
          : undefined,
        icon: "book-open",
        actions: sync
          ? `<button type="button" class="btn" id="update">${icon("refresh-cw")}Sync knowledge</button>`
          : undefined,
      })
    : dsNotice("warn", {
        title: "Knowledge has not been built yet",
        body: "Use Sync to build it.",
        icon: "book-open",
        actions: sync
          ? `<button type="button" class="btn pri" id="update">${icon("refresh-cw")}Sync knowledge</button>`
          : undefined,
      });
}

function renderDocViewer(name: string, viewing: Doc | undefined): string {
  return viewing
    ? dsCard({
        title: viewing.title,
        actions: `<button class="btn sm" type="button" data-copy-doc="${text(
          viewing.id,
        )}" aria-label="Copy">${icon("copy")}Copy</button><a class="btn sm" data-doc-download="${text(
          viewing.id,
        )}" href="/repos/${text(name)}/knowledge?view=${encodeURIComponent(
          viewing.id,
        )}&amp;download=1" download>${icon("download")}Download</a><a class="btn sm" href="/repos/${text(name)}/knowledge">Close</a>`,
        body: `<textarea hidden data-doc-source="${text(
          viewing.id,
        )}">${escapeHtml(viewing.text)}</textarea><div class="finding"><div class="body">${markdown(viewing.text)}</div></div>`,
        id: "doc-viewer",
      })
    : "";
}

function renderDocTable(docs: Data["docs"]): string {
  return docs.length === 0
    ? dsEmpty({
        title: "No documents",
        lead: "Init this repository to generate the review guide.",
        icon: "book-open",
      })
    : dsTable({
        id: "docs",
        columns: [
          { label: "Document" },
          { label: "What it covers" },
          { label: "Size", right: true },
          { label: "Actions", action: true },
        ],
        rows: docs.map((doc) => ({
          cells: [
            dsTitleCell(text(doc.title)),
            `<span class="muted">${text(doc.covers)}</span>`,
            `<span class="num">${text(sizeLabel(doc.bytes))}</span>`,
            `<div class="row-acts"><a class="btn sm" href="?view=${text(doc.id)}">View</a></div>`,
          ],
        })),
      });
}

function renderClearCard(name: string): string {
  return allows("repo.clear", name)
    ? `<div data-async>${skSlot()}${dsCard({
        title: "Clear",
        lead: "Delete the guides and the saved settings for this repository. The next Sync builds them from scratch.",
        danger: true,
        body: `<div class="field"><label class="check"><input type="checkbox" id="clear-cache"><span class="txt"><b>Also delete the cached evidence</b><span>Pull request listings, costs, clones and worktrees. Without it the next build still reuses the files and pull requests it already paid for.</span></span></label></div>
        <div class="actions start"><button type="button" class="btn danger" id="clear">Clear knowledge</button></div>`,
      })}</div>`
    : "";
}

function renderPage(
  username: string,
  name: string,
  parts: {
    notice: string;
    viewer: string;
    table: string;
    hasDocs: boolean;
    clearCard: string;
  },
): Response {
  const { notice, viewer, table, hasDocs, clearCard } = parts;
  return html(
    layout({
      title: `Knowledge · ${name}`,
      username,
      active: "/",
      // punctuation: code, a script the page runs in the browser
      body: `${dsPage(
        `${dsRepoHead({
          fullName: name,
          tab: "knowledge",
          lead: "What co-maintainer learned about this repository, and checks every pull request against.",
        })}<div data-async>${skSlot()}${notice}</div>${dsCard({
          title: "Documents",
          lead: "What co-maintainer learned about this repository, and checks every pull request against. They are rebuilt by Sync.",
          body: table,
          flush: hasDocs,
        })}${viewer}${clearCard}`,
      )}
<script>
// A control the role may not use is not on the page.
var update = document.getElementById("update");
if (update) update.addEventListener("click", function() {
  postAndGo("/api/repos/" + ${scriptJson(name)} + "/remake", {}, "/activity", this);
});
var clear = document.getElementById("clear");
if (clear) clear.addEventListener("click", function() {
  if (!confirm("Delete the guides and saved settings for this repository?")) return;
  var includeCache = document.getElementById("clear-cache").checked;
  var btn = this;
  run(btn, btn.closest("[data-async]"), async function() {
    var done = await clearKnowledge(${scriptJson(`/api/repos/${name}/knowledge`)}, includeCache);
    if (done !== false) location.reload();
  });
});
</script>`,
    }),
  );
}

export function renderKnowledge(
  username: string,
  data: Data,
  viewId?: string,
): Response {
  const name = data.repo.full_name;
  const sync = allows("repo.sync", name);
  const viewing = data.docs.find((doc) => doc.id === viewId);
  return renderPage(username, name, {
    notice: renderBuildNotice(data, sync),
    viewer: renderDocViewer(name, viewing),
    table: renderDocTable(data.docs),
    hasDocs: data.docs.length > 0,
    clearCard: renderClearCard(name),
  });
}
