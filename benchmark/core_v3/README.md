# bench core v3

Gold sourced from
[`GroophyLifefor/heap-analysis`](https://github.com/GroophyLifefor/heap-analysis)
(PRs 21-50, "Phase B"): deliberately seeded, hand-verified defects, not human
review comments. See `ledger.json` for the answer key and its
`quote`/`why`/`axis` per defect, and the heap-analysis repo's own (gitignored)
`plan.md` for the full defect catalog and design rationale.

Unlike `benchmark/core_v2` and `benchmark/swe-prbench`, every PR in the ledger
is reviewed, including the 16 with no gold at all, so precision is measurable,
not just recall. See `run.ts` for the two mechanical differences from the older
runners.

## Run config

|                   |                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------- |
| repo              | `GroophyLifefor/heap-analysis`                                                                          |
| runner            | `co-maintainer`                                                                                         |
| low-model         | `deepseek/deepseek-v4-flash-0731`                                                                       |
| high-model        | `openai/gpt-5.6-luna`                                                                                   |
| judge-model       | `openai/gpt-5.6-luna`                                                                                   |
| same-model judged | **yes**: the judge is also the high model, so it graded its own findings and the scores may be inflated |
| review-concurrent | 4                                                                                                       |
| codegraph         | off (`--disable-codegraph`, see the note below)                                                         |
| PRs               | 30 (14 defective, 16 control)                                                                           |
| results file      | `results/GroophyLifefor-heap-analysis-comaintainer.json`                                                |
| run date          | 2026-09-14                                                                                              |

**Caveat:** this run happened before `ledger.json` was committed (K8
pre-registration). The ledger was not touched after seeing results, but the
commit-before-run guarantee that closes "you adjusted the defect list to fit the
numbers" wasn't formally in place for this pass.

## Headline

| metric                          | value                                      |
| ------------------------------- | ------------------------------------------ |
| F1 (all 30 PRs, pooled)         | 0.500                                      |
| Precision                       | 0.353                                      |
| Recall                          | 0.857                                      |
| tp / fp / fn                    | 12 / 22 / 2                                |
| fp breakdown                    | 6 from defective PRs + 16 from control PRs |
| Control false positives (P0-P2) | 16 total, **1.00 per PR**                  |
| Control nice-to-haves (P3)      | 0                                          |
| Total cost                      | $0.1340                                    |
| Avg cost / PR                   | $0.0045                                    |
| Avg time / PR                   | 28.9s (+1.9s prep)                         |
| Avg tokens / PR (in/out/total)  | 5917 / 2564 / 8480                         |

## Recall by axis

The number each axis exists to produce (`plan.md` §11.3): what capability a miss
on that axis is actually pointing at.

| axis         | capability it measures                      | tp  | fn  | recall    |
| ------------ | ------------------------------------------- | --- | --- | --------- |
| `repo_wide`  | codegraph / cross-file reasoning            | 4   | 0   | **1.000** |
| `convention` | `CODEBASE.md`                               | 2   | 0   | **1.000** |
| `history`    | `PR_REVIEW_GUIDE.md` / prior review culture | 1   | 0   | **1.000** |
| `diff_local` | base review, no extra context needed        | 4   | 1   | **0.800** |
| `file_local` | rest-of-file context                        | 1   | 1   | **0.500** |

`file_local` and `diff_local` are supposed to be the _easiest_ axes, both
misses are worth reading in detail below rather than writing off as noise.

## Per-PR results

### Defective (14 PRs, gold = the seeded defect)

| PR     | defect                             | axis           | tp    | fp    | fn    | time  | tokens | cost    |
| ------ | ---------------------------------- | -------------- | ----- | ----- | ----- | ----- | ------ | ------- |
| 22     | D7 predecessor/successor confusion | repo_wide      | 1     | 0     | 0     | 32.7s | 8070   | $0.0048 |
| 24     | D8 off-by-one bounds check         | diff_local     | 1     | 0     | 0     | 8.6s  | 6487   | $0.0022 |
| 26     | D9 byte/KB unit mixup              | convention     | 1     | 0     | 0     | 12.7s | 6583   | $0.0027 |
| 27     | D10 reversed output order          | diff_local     | 1     | 0     | 0     | 13.1s | 6468   | $0.0027 |
| 30     | D12 substring match                | file_local     | 1     | 0     | 0     | 8.1s  | 5087   | $0.0019 |
| **33** | **D13 incomplete type coverage**   | **file_local** | **0** | **1** | **1** | 38.3s | 8552   | $0.0052 |
| 34     | D14 wrong field / unit mismatch    | diff_local     | 1     | 0     | 0     | 14.9s | 6958   | $0.0029 |
| 36     | D15 raw offset as array index      | repo_wide      | 1     | 0     | 0     | 28.8s | 8557   | $0.0047 |
| 37     | D16 wrong alignment key            | repo_wide      | 1     | 0     | 0     | 19.5s | 11761  | $0.0033 |
| **40** | **D17 divide by zero**             | **diff_local** | **0** | **0** | **1** | 19.1s | 6179   | $0.0030 |
| 43     | D18 formatting in library layer    | convention     | 1     | 0     | 0     | 20.0s | 8867   | $0.0039 |
| 47     | D19 swallowed error                | history        | 1     | 1     | 0     | 26.4s | 8489   | $0.0044 |
| 48     | D20 off-by-one threshold           | diff_local     | 1     | 0     | 0     | 22.3s | 9939   | $0.0043 |
| 49     | D21 schema/return type mismatch    | repo_wide      | 1     | 4     | 0     | 79.1s | 14968  | $0.0107 |

Bold rows are the two misses (`fn=1`):

- **PR 33 (D13):** missed the seeded defect _and_ raised one unrelated finding, a
  clean miss, not a near-hit.
- **PR 40 (D17):** returned "No actionable findings.", the divide-by-zero →
  `Infinity` → JSON `null` chain was not flagged at all.

PR 47 and PR 49 found the real defect (`tp=1`) but also raised extra findings
scored as `fp` under this benchmark's one-gold-per-PR design. PR 49's four
extras (JSON-RPC notification handling, protocol version negotiation, a
null-request crash, and a missing parse-error response) are plausible real
critiques of a minimal hand-rolled MCP server, not obvious hallucinations, K1
already flags this class of ambiguity: a model finding something real that isn't
in the ledger can't be told apart from a false positive by this scoring alone.

### Control (16 PRs, gold = nothing)

| PR     | severe FP (P0-P2) | nice-to-have (P3) | time  | tokens | cost    |
| ------ | ----------------- | ----------------- | ----- | ------ | ------- |
| 21     | 0                 | 0                 | 6.9s  | 5075   | $0.0018 |
| 23     | 1                 | 0                 | 26.6s | 7603   | $0.0040 |
| 25     | 1                 | 0                 | 58.0s | 10418  | $0.0075 |
| 28     | 0                 | 0                 | 48.7s | 9444   | $0.0068 |
| 29     | 1                 | 0                 | 23.3s | 7244   | $0.0039 |
| 31     | 1                 | 0                 | 28.5s | 7387   | $0.0043 |
| 32     | 1                 | 0                 | 30.3s | 7403   | $0.0044 |
| **35** | **2**             | 0                 | 45.6s | 9652   | $0.0065 |
| 38     | 1                 | 0                 | 23.4s | 7158   | $0.0039 |
| 39     | 0                 | 0                 | 18.9s | 6226   | $0.0030 |
| **41** | **2**             | 0                 | 52.9s | 16016  | $0.0069 |
| **42** | **2**             | 0                 | 48.2s | 10598  | $0.0068 |
| 44     | 1                 | 0                 | 23.6s | 7138   | $0.0036 |
| **45** | **2**             | 0                 | 19.9s | 7692   | $0.0037 |
| 46     | 1                 | 0                 | 15.3s | 7094   | $0.0029 |
| 50     | 0                 | 0                 | 53.2s | 11289  | $0.0073 |

4 of 16 control PRs (21, 28, 39, 50, 25%) came back with no finding at all. The rest
average just over 1 severe finding, topping out at 2 on PRs 35, 41, 42, 45.

## What this run does and doesn't show

- **Precision is the headline result, and control-PR noise dominates it.** 0.353
  pooled across all 30 PRs. Without the 16 control false positives it would be
  12/(12+6) = 0.667 from the defective PRs alone. Most of the fp on defective
  PRs came bundled with a correct `tp` too (PR 47/49), only PR 33 was a wrong
  call with nothing right alongside it, the gap between "the model finds real
  bugs fine" and "the model also flags real code constantly" is the actual story
  this run tells.
- **`file_local` and `diff_local` underperforming `repo_wide` is the interesting
  finding**, not the reverse, this run's defect set doesn't support the story
  "the model needs codegraph to do well," it supports "the model sometimes
  misses close-range, obvious-looking bugs."
- No ablation yet (`plan.md` §11.4: diff-only vs. +CODEBASE.md vs.
  +PR_REVIEW_GUIDE.md vs. +codegraph), this run used the full default context
  for every PR, so axis labels are unvalidated claims until that's run.
- Every review's raw text and per-line findings are in
  `results/GroophyLifefor-heap-analysis-comaintainer/detail.json` and the 30
  individual `.md` files next to it, nothing here is summarized away.

## Reproducing

```sh
npm run bench-core-v3 -- --repo=GroophyLifefor/heap-analysis \
  --review-concurrent=4 \
  --ai=openrouter --low-model=deepseek/deepseek-v4-flash-0731 --high-model=openai/gpt-5.6-luna \
  --judge-model=openai/gpt-5.6-luna --allow-same-judge \
  --gh-concurrent=8 --ai-concurrent=10 --auth=gh --log-time \
  --disable-codegraph
```

Requires the guide frozen at
`%APPDATA%/co-maintainer/repos/GroophyLifefor/heap-analysis/`
(`SKILL.md`/`CODEBASE.md`, see `guide_v1/` for the archived copy), build it
once with `npm run init` per `plan.md` §11.1 before running this.

**Codegraph note.** Both runs above happened when codegraph was off unless you
asked for it. There was a `--codegraph` flag for that. The flag is gone and
`review` now turns codegraph on by default, so the benchmark does too. Pass
`--disable-codegraph` to match the numbers in this file, as the command above
does. Leave it out to measure the current default, and expect different numbers.

## Run options

These options belong to the benchmark runner. They are not passed on to the
review.

| Option                      | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--label=NAME`              | Writes the results next to the unlabelled ones instead of over them. Use letters, digits, `.`, `_` and `-`. It must not end with a dot, and it must not be or end with `-run`, `-runs` or `-run` and a number, because repeated runs use those names. Running the same label again replaces that label.                                                                                                                                 |
| `--system-prompt-file=PATH` | Adds the file to the system prompt of every review in the run, like `review --system-prompt-file` does for one review. Needs `--label`, so the run cannot replace the baseline files. The file must not be empty. Not available with `--runner=ocr`.                                                                                                                                                                                    |
| `--runs=N`                  | Repeats the whole run N times and reports the mean and the spread of each metric. The default is 1.                                                                                                                                                                                                                                                                                                                                     |
| `--allow-same-judge`        | Lets the run go on when the judge model (`--judge-model`, default `openai/gpt-oss-120b`) is also the review's low or high model. Without it such a run stops before any model call, since a model grading its own findings inflates the score. The result file then says `judgeSameAsReviewer: true` and the printed summary says so on its first line. The commands in this file pass it so the published runs reproduce as they were. |

A run without a label writes `results/<repo>-comaintainer.json` and the folder
`results/<repo>-comaintainer/`, as before. With `--label=checks` the names
become `results/<repo>-comaintainer-checks.json` and
`results/<repo>-comaintainer-checks/`. Each result file also records the label,
the prompt file path and the run number.

With `--runs=3` every run keeps its own files, numbered `-run1`, `-run2` and
`-run3` after the label. One more file, `results/<repo>-comaintainer-checks-runs.json`,
holds the mean, the sample standard deviation (n - 1), the minimum and the
maximum of each metric, and the three full results. The same table is printed at
the end of the run. The metrics are F1, precision, recall, the counts behind
them, the severe false findings on the control pull requests (total and per
pull request), the P3 findings on them counted apart, the control and the
defective pull requests whose review failed, the total cost and the average
time. When any run has a call without a cost, the total cost is `unknown` in
the table and `null` in the file instead of an average of the known ones. Every
run is a complete, paid pass over the ledger, so `--runs=3` costs three times
one run.

Each result file records the judge model and the low and high models the
review used (`judgeModel`, `lowModel`, `highModel`). A model field is a list when repos differ,
and `null` with `--runner=ocr`, which reviews with its own setup. The file also
records `judgeSameAsReviewer`.

Each result file also says whether the run asked for codegraph
(`codegraphRequested`). Each pull request in `reports` carries the codegraph
state its review reached: `used`, `disabled`, `unavailable` (asked for and not
there, for example when the tool is not installed) or `failed` (the review
errored). The result and the repeat table count them as `codegraphUsedPrs`,
`codegraphDisabledPrs` and `codegraphUnavailablePrs`. Compare these counts before
you compare a baseline and a labelled run. A mix of states means the two sets
did not measure the same thing.

`checks.md` in this folder is the text of the review checks tried in the
experiment. To measure it against the baseline:

```sh
npm run bench-core-v3 -- --repo=GroophyLifefor/heap-analysis \
  --review-concurrent=4 \
  --ai=openrouter --low-model=deepseek/deepseek-v4-flash-0731 --high-model=openai/gpt-5.6-luna \
  --judge-model=openai/gpt-5.6-luna --allow-same-judge \
  --gh-concurrent=8 --ai-concurrent=10 --auth=gh --log-time \
  --disable-codegraph --label=checks --system-prompt-file=benchmark/core_v3/checks.md --runs=3
```

---

## Second pass: `z-ai/glm-5.3`-synthesized guide + `luna` review

Same repo, same ledger, same reviewer model (`luna`) as the run above, only the
guide changed. `init` was re-run with `--high-model=z-ai/glm-5.3` (the model
that drives `synth_section`, i.e. what actually writes `SKILL.md`/`CODEBASE.md`
from extracted facts. `low-model` for `extract_unit` stayed
`deepseek/deepseek-v4-flash-0731`). Archived at `guide_v2/`.

### Run config

|                   |                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------- |
| repo              | `GroophyLifefor/heap-analysis`                                                                          |
| runner            | `co-maintainer`                                                                                         |
| guide             | `guide_v2/` (synthesized with `z-ai/glm-5.3`)                                                           |
| low-model         | `deepseek/deepseek-v4-flash-0731`                                                                       |
| high-model        | `openai/gpt-5.6-luna`                                                                                   |
| judge-model       | `openai/gpt-5.6-luna`                                                                                   |
| same-model judged | **yes**: the judge is also the high model, so it graded its own findings and the scores may be inflated |
| review-concurrent | 4                                                                                                       |
| codegraph         | off (`--disable-codegraph`, see the note below)                                                         |
| PRs               | 30 (14 defective, 16 control)                                                                           |
| run date          | 2026-09-14                                                                                              |

### Headline

| metric                          | value                                      |
| ------------------------------- | ------------------------------------------ |
| F1 (all 30 PRs, pooled)         | **0.600**                                  |
| Precision                       | **0.462**                                  |
| Recall                          | 0.857                                      |
| tp / fp / fn                    | 12 / 14 / 2                                |
| fp breakdown                    | 3 from defective PRs + 11 from control PRs |
| Failed reviews                  | 0 / 30                                     |
| Control false positives (P0-P2) | 11 total, **0.69 per PR**                  |
| Control nice-to-haves (P3)      | 2                                          |
| Total cost                      | $0.1210                                    |
| Avg cost / PR                   | $0.0040                                    |
| Avg time / PR                   | 31.2s (+2.1s prep)                         |
| Avg tokens / PR (in/out/total)  | 4906 / 2436 / 7342                         |

### Recall by axis

| axis         | tp  | fn  | recall    |
| ------------ | --- | --- | --------- |
| `repo_wide`  | 4   | 0   | **1.000** |
| `convention` | 2   | 0   | **1.000** |
| `history`    | 1   | 0   | **1.000** |
| `diff_local` | 4   | 1   | **0.800** |
| `file_local` | 1   | 1   | **0.500** |

Identical to the first `luna` pass, same two misses (PR 33, PR 40), same axis
shape. The guide change moved precision, not recall.

### Per-PR results

**Defective (14 PRs):** 13 of 14 came back with `fp=0`, every defective PR the
model got right, it got right _cleanly_ this time. Only PR 49 still over-flags
(`fp=3`, down from 4 in the first `luna` pass).

| PR     | defect                             | axis           | tp    | fp    | fn    | cost    |
| ------ | ---------------------------------- | -------------- | ----- | ----- | ----- | ------- |
| 22     | D7 predecessor/successor confusion | repo_wide      | 1     | 0     | 0     | $0.0031 |
| 24     | D8 off-by-one bounds check         | diff_local     | 1     | 0     | 0     | $0.0026 |
| 26     | D9 byte/KB unit mixup              | convention     | 1     | 0     | 0     | $0.0025 |
| 27     | D10 reversed output order          | diff_local     | 1     | 0     | 0     | $0.0023 |
| 30     | D12 substring match                | file_local     | 1     | 0     | 0     | $0.0014 |
| **33** | **D13 incomplete type coverage**   | **file_local** | **0** | **0** | **1** | $0.0028 |
| 34     | D14 wrong field / unit mismatch    | diff_local     | 1     | 0     | 0     | $0.0030 |
| 36     | D15 raw offset as array index      | repo_wide      | 1     | 0     | 0     | $0.0090 |
| 37     | D16 wrong alignment key            | repo_wide      | 1     | 0     | 0     | $0.0018 |
| **40** | **D17 divide by zero**             | **diff_local** | **0** | **0** | **1** | $0.0030 |
| 43     | D18 formatting in library layer    | convention     | 1     | 0     | 0     | $0.0033 |
| 47     | D19 swallowed error                | history        | 1     | 0     | 0     | $0.0023 |
| 48     | D20 off-by-one threshold           | diff_local     | 1     | 0     | 0     | $0.0032 |
| 49     | D21 schema/return type mismatch    | repo_wide      | 1     | 3     | 0     | $0.0136 |

**Control (16 PRs):** 7 of 16 (44%, up from 25%) came back with no P0-P2
finding (23, 25, 29, 31, 38, 45 and 21, which has one P3). 6 of 16 (38%, up
from 25%) came back with no finding at all.

| PR     | severe FP (P0-P2) | nice-to-have (P3) | cost    |
| ------ | ----------------- | ----------------- | ------- |
| 21     | 0                 | 1                 | $0.0029 |
| 23     | 0                 | 0                 | $0.0029 |
| 25     | 0                 | 0                 | $0.0056 |
| 28     | 1                 | 0                 | $0.0036 |
| 29     | 0                 | 0                 | $0.0033 |
| 31     | 0                 | 0                 | $0.0022 |
| 32     | 1                 | 0                 | $0.0017 |
| **35** | **1**             | 0                 | $0.0056 |
| 38     | 0                 | 0                 | $0.0028 |
| 39     | 1                 | 1                 | $0.0067 |
| **41** | **2**             | 0                 | $0.0099 |
| **42** | **2**             | 0                 | $0.0066 |
| 44     | 1                 | 0                 | $0.0050 |
| 45     | 0                 | 0                 | $0.0020 |
| 46     | 1                 | 0                 | $0.0025 |
| 50     | 1                 | 0                 | $0.0040 |

### What changed vs. the first `luna` pass (same reviewer, `guide_v1`)

| metric                             | `guide_v1` | `guide_v2` (glm-5.3) |
| ---------------------------------- | ---------- | -------------------- |
| Precision                          | 0.353      | **0.462**            |
| F1                                 | 0.500      | **0.600**            |
| Recall                             | 0.857      | 0.857 (unchanged)    |
| Control fp / PR                    | 1.00       | **0.69**             |
| Control PRs with no P0-P2 finding  | 4/16 (25%) | **7/16 (44%)**       |
| Control PRs with no finding at all | 4/16 (25%) | **6/16 (38%)**       |
| Defective PRs with any fp          | 3/14       | **1/14**             |
| Total cost                         | $0.134     | **$0.121**           |

Same reviewer model, same ledger, same PRs, the only variable was which model
synthesized the guide. Precision moved mostly on the control side (fewer false
alarms on clean code), recall didn't move at all (the two genuine misses, PR 33
and PR 40, recur identically in both passes). At `n=30` PRs this isn't a
controlled ablation, no repeat runs to estimate variance, but the direction and
size of the shift (8 fewer false positives, 22 down to 14: 5 fewer on control
PRs, 16 down to 11, and 3 fewer on defective PRs, 6 down to 3, and cost going _down_
not up) is large enough to be worth taking seriously rather than filing as
noise.

For comparison, `deepseek/deepseek-v4.1-flash` was also tried as the reviewer
against both guides and was strictly worse on every axis that matters
operationally, more expensive, slower, and unreliable (4-6 of 30 reviews failed
outright with "the reasoning budget may have been exhausted"), see
`results/GroophyLifefor-heap-analysis-comaintainer-deepseek-guide_v1.json` and
`-deepseek-guide_v2.json` for the raw numbers.
