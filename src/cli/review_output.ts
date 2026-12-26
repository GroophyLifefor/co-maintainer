import { answerFindings, type ReviewAnswer } from "../pr/answer.ts";
import {
  DEFAULT_REVIEW_BLOCKING,
  isBlocking,
  type ReviewBlocking,
} from "../review/blocking.ts";

export function reviewExitCode(
  answer: string | ReviewAnswer,
  mode: ReviewBlocking = DEFAULT_REVIEW_BLOCKING,
): number {
  const findings = answerFindings(
    typeof answer === "string" ? { text: answer } : answer,
  );
  const blocking = findings.some((f) =>
    isBlocking(mode, {
      severity: f.severity,
      blocked: f.blocking,
      text: f.heading,
    }),
  );
  return blocking ? 1 : 0;
}
