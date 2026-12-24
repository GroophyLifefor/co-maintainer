/** A model answer that cannot be trusted: not JSON after the retry, or cut off
 * at the token limit. Every surface treats it as a failed review, never as a
 * review that found nothing. */
import { CliError, EXIT_RUNTIME } from "../cli/error.ts";

export type AnswerFailure = "invalid_json" | "cut_off";

export const ANSWER_FAILURE_CAUSE: Record<AnswerFailure, string> = {
  invalid_json: "model answer was not valid JSON",
  cut_off: "model answer was cut off at the token limit",
};

/** What the pull request and its check run say. */
export const UNREADABLE_ANSWER_SUMMARY =
  "The model answer could not be read, so nothing was approved. Re-run the review.";

/** Ends a CLI, remote or push review whose answer failed, with exit code 3. */
export function assertReadableAnswer(outcome: {
  failure?: AnswerFailure;
}): void {
  if (!outcome.failure) return;
  throw new CliError(
    `model_answer_${outcome.failure}`,
    ANSWER_FAILURE_CAUSE[outcome.failure],
    "Nothing was approved. Re-run the review.",
    EXIT_RUNTIME,
  );
}
