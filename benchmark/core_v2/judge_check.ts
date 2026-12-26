// A judge that is also one of the review's models grades its own findings,
// and a model tends to prefer its own output, so the score comes out higher
// than another judge would give. The runners stop such a run before the first
// model call unless it is asked for (`--allow-same-judge`), and the result says
// it was same-model judged.

export const ALLOW_SAME_JUDGE_FLAG = "--allow-same-judge";

/** The models a review uses. A runner that does not review with our models
 * (ocr reads its own provider setup) passes none. */
export type ReviewModels = { low?: string; high?: string };

export type JudgeCheck = {
  judgeModel: string;
  /** One value when every repo uses the same model, a list when they differ,
   * null when the runner does not review with our models. */
  lowModel: string | string[] | null;
  highModel: string | string[] | null;
  judgeSameAsReviewer: boolean;
  /** The review roles the judge model also has, `low` and/or `high`. */
  sameRoles: ("low" | "high")[];
};

function collapse(values: (string | undefined)[]): string | string[] | null {
  const distinct = [
    ...new Set(values.filter((value): value is string => !!value)),
  ].sort();
  if (distinct.length === 0) return null;
  return distinct.length === 1 ? distinct[0] : distinct;
}

/** Compares the judge with every model the run reviews with. Throws, before
 * anything is paid for, when the judge is one of them and `allowSameJudge` is
 * off; otherwise returns what the result file records. */
export function checkJudge(
  judgeModel: string,
  models: ReviewModels[],
  allowSameJudge: boolean,
): JudgeCheck {
  const judge = judgeModel.trim();
  const sameRoles: ("low" | "high")[] = [];
  if (models.some((m) => m.low?.trim() === judge)) sameRoles.push("low");
  if (models.some((m) => m.high?.trim() === judge)) sameRoles.push("high");
  if (sameRoles.length > 0 && !allowSameJudge) {
    const roles = sameRoles.join(" and ");
    const flags = sameRoles.map((role) => `--${role}-model`).join(" and ");
    throw new Error(
      `The judge model ${judge} is also the review's ${roles} model (--judge-model and ${flags}), so it would grade its own findings. ` +
        `Pass another --judge-model, or ${ALLOW_SAME_JUDGE_FLAG} to run it anyway and mark the result as same-model judged.`,
    );
  }
  return {
    judgeModel: judge,
    lowModel: collapse(models.map((m) => m.low)),
    highModel: collapse(models.map((m) => m.high)),
    judgeSameAsReviewer: sameRoles.length > 0,
    sameRoles,
  };
}

/** The first line of a printed summary for a same-model judged run, or
 * undefined when the judge is a separate model. */
export function sameJudgeLine(check: JudgeCheck): string | undefined {
  if (!check.judgeSameAsReviewer) return undefined;
  return `SAME-MODEL JUDGED: the judge ${check.judgeModel} is also the review's ${check.sameRoles.join(
    " and ",
  )} model (${ALLOW_SAME_JUDGE_FLAG}), so these scores may be inflated`;
}
