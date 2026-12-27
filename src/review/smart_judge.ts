/** The question a `smart` round asks a small model when no rule in
 * `smart_scope.ts` settles it: do the changes since the last review stay
 * where they are, or can they affect the rest of the pull request? */
import { UNTRUSTED_DATA_NOTE } from "../ai/untrusted.ts";
import type { AiProvider, AiRequest, AiResponse, Json } from "../types.ts";
import { breakMentions } from "../util/mentions.ts";

export type JudgeInput = {
  title: string;
  body: string;
  /** The files of the comparison since the last review, with their patches. */
  changes: Json[];
  /** The files of the whole pull request. */
  pull: Json[];
  /** One line per finding of the last review that is still open. */
  openFindings: string[];
};

export type Verdict = {
  read: "whole" | "changes";
  /** Completes "because ...". */
  reason: string;
};

const PATCH_LIMIT = 8_000;
const PATCHES_LIMIT = 40_000;
const FILE_LIST_LIMIT = 200;
const FINDINGS_LIMIT = 3_000;
const REASON_LIMIT = 200;

const SYSTEM = `You decide how much of a pull request a code review reads again after a new push. Earlier rounds already reviewed the pull request up to the last reviewed commit. Reading only the new changes is the cheap, normal answer. Reading the whole pull request again costs several times more and is worth it only when the new changes can make code that was already reviewed wrong, or show that it was not looked at properly.

Answer "whole" when the new changes do one of these. They change a signature, a data format, a stored value or a shared helper that other files of the pull request use. They change how a security, permission or money decision is made. They replace the approach the pull request takes. They are so broad that the earlier review no longer describes the pull request.

Answer "changes" when their effect stays where they are, for example typos, wording, comments, documentation, formatting, tests, generated files, or a small fix inside one function that keeps what its callers get.

Think about what the author of the pull request would expect to be read again.

${UNTRUSTED_DATA_NOTE}

Answer with one JSON object and nothing else: {"read": "whole" or "changes", "reason": "..."}. The reason is one short clause in plain English that completes the sentence "The review read this much because", names what the new changes do, and has no ending period.`;

function line(file: Json): string {
  return `${String(file.filename)} (${String(file.status ?? "modified")}, ${Number(file.changes) || 0} changed lines)`;
}

/** The first `FILE_LIST_LIMIT` files, rendered, and a count of the rest. */
function capped(files: Json[], render: (file: Json) => string): string[] {
  const shown = files.slice(0, FILE_LIST_LIMIT).map(render);
  if (files.length > shown.length) {
    shown.push(`and ${files.length - shown.length} more files`);
  }
  return shown;
}

function findingsText(findings: string[]): string {
  let text = "";
  for (const finding of findings) {
    if (text.length >= FINDINGS_LIMIT) break;
    text += `${finding.slice(0, FINDINGS_LIMIT)}\n`;
  }
  return text.slice(0, FINDINGS_LIMIT).trimEnd() || "none";
}

export function judgeRequest(input: JudgeInput): AiRequest {
  let budget = PATCHES_LIMIT;
  const patches = capped(input.changes, (file) => {
    const patch = String(file.patch ?? "");
    const shown = patch.slice(0, Math.max(0, Math.min(PATCH_LIMIT, budget)));
    budget -= shown.length;
    const cut = shown.length < patch.length || !patch ? "\n[not shown]" : "";
    return `### ${line(file)}\n${shown}${cut}`;
  });
  return {
    job: "smart-scope",
    system: SYSTEM,
    prompt: [
      `Pull request: ${input.title}`,
      input.body.slice(0, 2_000),
      `## Files of the whole pull request\n${capped(input.pull, line).join("\n")}`,
      `## Findings of the last review that are still open\n${findingsText(input.openFindings)}`,
      `## Changes since the last review\n${patches.join("\n\n")}`,
    ].join("\n\n"),
    maxTokens: 2_000,
  };
}

/** The reason goes into a review on GitHub, so it stays one plain line that
 * mentions nobody and links nowhere. */
function plainReason(text: string): string {
  return breakMentions(
    text
      .replace(/[a-z]+:\/\/\S+/gi, "")
      .replace(/[<>[\]|*_#`]/g, "")
      .replace(/\s+/g, " ")
      .trim(),
  )
    .slice(0, REASON_LIMIT)
    .replace(/[\s.]+$/, "");
}

export function parseVerdict(text: string): Verdict | undefined {
  const object = text.match(/\{[\s\S]*\}/)?.[0];
  if (!object) return undefined;
  try {
    const answer = JSON.parse(object) as { read?: unknown; reason?: unknown };
    if (answer.read !== "whole" && answer.read !== "changes") return undefined;
    const reason = plainReason(String(answer.reason ?? ""));
    return reason ? { read: answer.read, reason } : undefined;
  } catch {
    return undefined;
  }
}

/** Asks the model. No verdict when it fails or answers something else: the
 * caller then reads the whole pull request. The response is returned for its
 * cost, which is spent either way. */
export async function askJudge(
  provider: () => AiProvider,
  input: JudgeInput,
): Promise<{
  verdict?: Verdict;
  response?: AiResponse;
  error?: unknown;
}> {
  try {
    const response = await provider().complete(judgeRequest(input));
    return { verdict: parseVerdict(response.text), response };
  } catch (error) {
    return { error };
  }
}
