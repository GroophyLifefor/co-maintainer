/** What a review answer says, for everything that stores or decides on it. A
 * JSON answer arrives as objects and its text is only for display. Only an
 * answer without them is read back from the Markdown. */
import {
  parsePreviousVerdicts,
  type PreviousVerdict,
} from "../review/carry_over.ts";
import { type ParsedFinding, parseFindings } from "./findings.ts";
import { unreadableNote } from "./findings_json.ts";

export type ReviewAnswer = {
  text: string;
  structured?: {
    findings: ParsedFinding[];
    verdicts: PreviousVerdict[];
    unreadable?: number;
  };
};

export function answerUnreadable(answer: ReviewAnswer): number {
  return answer.structured?.unreadable ?? 0;
}

/** Logs what was read from an answer: the findings kept, how many of them are
 * about a whole file, and how many could not be read. */
export function logParsed(
  log: (level: "info" | "warn", message: string) => void,
  kept: ParsedFinding[],
  unreadable: number,
): void {
  const fileLevel = kept.filter((finding) => finding.from <= 0).length;
  log(
    "info",
    `parsed ${kept.length} new finding(s) from the AI response · ${fileLevel} file-level · ${unreadable} unreadable`,
  );
  if (unreadable) log("warn", unreadableNote(unreadable));
}

export function answerFindings(answer: ReviewAnswer): ParsedFinding[] {
  return answer.structured?.findings ?? parseFindings(answer.text);
}

export function answerVerdicts(answer: ReviewAnswer): PreviousVerdict[] {
  return answer.structured?.verdicts ?? parsePreviousVerdicts(answer.text);
}
