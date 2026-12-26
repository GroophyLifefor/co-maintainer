import { allows } from "../allows.ts";
/** How a finding reads wherever the dashboard lists one: its severity, its
 * state, and its links to GitHub. The PR page and the Findings lists share
 * these, so a finding looks the same in both. */
import { SEVERITY_LEGEND } from "../../pr/review_copy.ts";
import { escapeHtml, text } from "./layout.ts";
/** A finding's title without its leading `[P1 · blocking]` bracket, for a
 * row that already shows severity and blocking as badges. A title without
 * the bracket comes back as it is. */
export function displayTitle(title: string): string {
  return title.replace(/^\s*\[P\d[^\]]*\]\s*/, "") || title;
}

/** A finding's title as HTML, with its `inline code` as code. Nothing else of
 * Markdown is read: an underscore or asterisk in a title is part of a name. */
export function titleHtml(title: string): string {
  return text(displayTitle(title)).replace(
    /`([^`\n]+)`/g,
    '<code class="copy-val">$1</code>',
  );
}

export function severityName(level: string): string {
  return SEVERITY_LEGEND.find((entry) => entry.level === level)?.name ?? level;
}

/** The class of a severity mark (`.sev`): P0 and P1 are red, P2 amber, P3 plain. */
export function severityMark(level: string): string {
  return (
    ({ P0: "p0", P1: "p1", P2: "p2" } as Record<string, string>)[level] ?? ""
  );
}

/** Open or closed, as the finding stands in its round. */
export function isOpenFinding(state: string | null | undefined): boolean {
  return state !== "closed";
}

const CLOSE_REASON: Record<string, string> = {
  fixed: "Fixed",
  file_reverted: "File reverted",
  withdrawn: "Withdrawn, the bot agreed it was wrong",
};

/** A badge for every finding, so a closed one says so on its own line, with
 * why it closed when that is known. */
export function stateBadge(
  state: string | null | undefined,
  closeReason: string | null | undefined,
): string {
  if (isOpenFinding(state)) return `<span class="badge">Open</span>`;
  const why = closeReason ? CLOSE_REASON[closeReason] : undefined;
  return `<span class="badge">Closed</span>${
    why ? ` <span class="hint">${text(why)}</span>` : ""
  }`;
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** `path:line` as a link to that line on GitHub at the round's commit, or
 * plain text when the round has no commit. */
export function locationLink(
  fullName: string,
  sha: string | null | undefined,
  finding: {
    path: string | null;
    line_from: number | null;
    line_to: number | null;
  },
): string {
  if (!finding.path) return "";
  const label = `${finding.path}${finding.line_from ? `:${finding.line_from}` : ""}`;
  if (!sha) return `<code>${text(label)}</code>`;
  const from = finding.line_from;
  const to = finding.line_to;
  const anchor = from ? `#L${from}${to && to > from ? `-L${to}` : ""}` : "";
  const href = `https://github.com/${fullName}/blob/${encodeURIComponent(
    sha,
  )}/${encodePath(finding.path)}${anchor}`;
  return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"><code>${text(
    label,
  )}</code></a>`;
}

/** The review thread the finding was posted in, or `""` when it was never
 * posted as a line comment. */
export function threadLink(
  fullName: string,
  prNumber: number | null,
  finding: {
    posted_comment_id: string | null;
    thread_comment_id: string | null;
  },
): string {
  const id = finding.posted_comment_id || finding.thread_comment_id || "";
  if (!prNumber || !/^\d+$/.test(id)) return "";
  return `<a href="https://github.com/${escapeHtml(
    fullName,
  )}/pull/${prNumber}#discussion_r${id}" target="_blank" rel="noopener noreferrer">Thread on GitHub</a>`;
}

/** The anchor of one finding on the PR page. */
export function findingAnchor(id: string): string {
  return `finding-${id}`;
}

/** Close for an open finding, Reopen for one closed by hand. A finding the
 * bot closed (fixed, file reverted) has no button, nor does one the user's
 * role may not change. The button is wired by `findingActionsScript`. */
export function findingActionButton(
  id: string,
  state: string | null | undefined,
  closeReason: string | null | undefined,
  repo: string,
): string {
  if (!allows("review.run", repo)) return "";
  if (isOpenFinding(state)) {
    return `<button type="button" class="btn sm" data-finding="${escapeHtml(id)}" data-finding-action="close">Close</button>`;
  }
  if (closeReason === "dismissed" || closeReason === "withdrawn") {
    return `<button type="button" class="btn sm" data-finding="${escapeHtml(id)}" data-finding-action="reopen">Reopen</button>`;
  }
  return "";
}

/** Close a finding as accepted risk or will not fix, or open it again. The
 * reason goes to the audit log. Shared by the Findings lists and the PR page. */
export const FINDING_ACTIONS_SCRIPT = `
document.querySelectorAll("[data-finding-action]").forEach(function(button) {
  button.addEventListener("click", async function(event) {
    event.stopPropagation();
    var action = button.getAttribute("data-finding-action");
    var reason = "";
    if (action === "close") {
      reason = window.prompt("Why is this finding closed? For example: accepted risk, will not fix.", "");
      // Cancel leaves the finding open.
      if (reason === null) return;
    }
    button.disabled = true;
    try {
      var response = await fetch("/api/findings/" + encodeURIComponent(button.getAttribute("data-finding")), {
        method: "POST",
        headers: { "content-type": "application/json", "x-requested-with": "co-maintainer" },
        body: JSON.stringify({ action: action, reason: reason })
      });
      if (!response.ok) {
        var body = await response.json().catch(function() { return {}; });
        toast((body.error && body.error.message) || "Not saved.");
        button.disabled = false;
        return;
      }
      location.reload();
    } catch (_) {
      button.disabled = false;
    }
  });
});`;
