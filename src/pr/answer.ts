/** What a review answer says, for everything that stores or decides on it. A
 * JSON answer arrives as objects and its text is only for display. Only an
 * answer without them is read back from the Markdown. */
import {
  parsePreviousVerdicts,
  type PreviousVerdict,
} from "../review/carry_over.ts";
import { type ParsedFinding, parseFindings } from "./findings.ts";

export type ReviewAnswer = {
  text: string;
  structured?: {
    findings: ParsedFinding[];
    verdicts: PreviousVerdict[];
  };
};

export function answerFindings(answer: ReviewAnswer): ParsedFinding[] {
  return answer.structured?.findings ?? parseFindings(answer.text);
}

export function answerVerdicts(answer: ReviewAnswer): PreviousVerdict[] {
  return answer.structured?.verdicts ?? parsePreviousVerdicts(answer.text);
}
