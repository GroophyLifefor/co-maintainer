# Load test results

How many pull requests an hour `serve` takes before reviews wait, at three
GitHub rate budgets. Each run uses the product's own webhook handler and worker
loop, a fake GitHub and a fake model, so no model is reached and nothing costs
money.

## Where it breaks

| GitHub requests per hour | Last step with no wait | Breaking step | What broke |
| --- | --- | --- | --- |
| 5,000 | 500 PRs/hour | 600 PRs/hour | GitHub rate budget |
| 15,000 | 1,500 PRs/hour | 1,800 PRs/hour | GitHub rate budget |
| No limit | 1,800 PRs/hour | 2,100 PRs/hour | AI concurrency (32 jobs) |

Settings, the same for all three:

| | |
| --- | --- |
| Version | 0.7.59 |
| Machine | 16 threads, 22 GB RAM, Linux, Node.js 26 |
| Model | Fake, 60 seconds per review |
| Concurrent jobs | 32 (`LOAD_JOBS`, the default is 4) |
| Pull requests | One small file each, no findings |
| Arrivals | Spread evenly over one hour |
| Time | Compressed 6 times (`LOAD_SPEED`): an hour takes 10 minutes |

The wait is the time from the webhook to the start of the review. All rates,
waits and budget hours below are in uncompressed time. A step takes 10 to 15
minutes to run. It breaks when reviews can no longer start as they arrive. No
pass mark is set in advance.

"Limited by" names what first holds a review back. In a rate budget step, the
held reviews start when the next hour opens, and they go through the job slots.
So their waits also depend on the machine: run these steps on an otherwise idle
one.

## 1. 5,000 requests per hour (GitHub App on github.com)

| PRs/hour | Median wait | 95th percentile | Longest | Not started when the last one arrived | Requests in the busiest hour | Limited by |
| --- | --- | --- | --- | --- | --- | --- |
| 200 | 0.0 min | 0.0 min | 0.0 min | 1 | 1,592 | Nothing |
| 400 | 0.0 min | 0.0 min | 0.0 min | 1 | 3,180 | Nothing |
| 500 | 0.0 min | 0.0 min | 0.0 min | 1 | 3,977 | Nothing |
| **600** | 0.0 min | 1.3 min | 3.8 min | 38 | 4,497 | Rate budget |
| 800 | 0.0 min | 15.7 min | 17.8 min | 238 | 4,497 | Rate budget |

**Breaks at 600 pull requests an hour: the GitHub rate budget.** At minute 56
`serve` stopped starting reviews although job slots were free. It had made 4,497
of the 5,000 requests. It keeps a tenth of the hour back (500 requests) so that
running reviews can finish, so about 4,500 are usable. A review here took 8.0
requests, which puts the edge near 560 pull requests an hour. The held reviews
wait for the next budget hour. At 800 an hour 238 were waiting.

```sh
CM_FAKE_AI=1 LOAD_RATE=600 LOAD_SPEED=6 LOAD_AI_MS=60000 LOAD_JOBS=32 \
  LOAD_BUDGET=5000 npm run e2e:simulate -- --flow=load
```

## 2. 15,000 requests per hour (GitHub Enterprise Cloud App)

| PRs/hour | Median wait | 95th percentile | Longest | Not started when the last one arrived | Requests in the busiest hour | Limited by |
| --- | --- | --- | --- | --- | --- | --- |
| 600 | 0.0 min | 0.0 min | 0.0 min | 1 | 4,771 | Nothing |
| 1,200 | 0.0 min | 0.0 min | 0.0 min | 1 | 9,533 | Nothing |
| 1,500 | 0.0 min | 0.0 min | 0.0 min | 1 | 11,926 | Nothing |
| **1,800** | 0.0 min | 3.1 min | 3.9 min | 113 | 13,497 | Rate budget |
| 2,100 | 8.2 min | 13.0 min | 13.4 min | 414 | 13,480 | Rate budget and job slots |

**Breaks at 1,800 pull requests an hour: the GitHub rate budget.** At minute 56
`serve` had made 13,497 requests, all of the 15,000 except the tenth it keeps
back, and held the rest of the reviews for the next hour. The edge is near
1,690 pull requests an hour. At 2,100 the 32 job slots are full as well (91% of
the hour), so more budget alone would not carry that load.

```sh
CM_FAKE_AI=1 LOAD_RATE=1800 LOAD_SPEED=6 LOAD_AI_MS=60000 LOAD_JOBS=32 \
  LOAD_BUDGET=15000 npm run e2e:simulate -- --flow=load
```

## 3. No GitHub rate limit (GitHub Enterprise Server with limits off)

| PRs/hour | Median wait | 95th percentile | Longest | Not started when the last one arrived | All 32 slots full with reviews waiting | Limited by |
| --- | --- | --- | --- | --- | --- | --- |
| 1,200 | 0.0 min | 0.0 min | 0.0 min | 1 | 0% of the hour | Nothing |
| 1,600 | 0.0 min | 0.0 min | 0.0 min | 1 | 0% of the hour | Nothing |
| 1,800 | 0.0 min | 0.0 min | 0.0 min | 1 | 0% of the hour | Nothing |
| **2,100** | 3.3 min | 6.4 min | 8.8 min | 212 | 93% of the hour | Job slots |
| 2,400 | 13.6 min | 21.1 min | 21.9 min | 685 | 95% of the hour | Job slots |

**Breaks at 2,100 pull requests an hour: AI concurrency.** All 32 job slots
were taken with reviews waiting for 93% of the hour. A slot is held for the
60 seconds of model time plus the product's own work, so 32 slots finish a
little under 32 reviews a minute: the run at 2,400 finished about 1,740 an
hour. The database logged no lock error and memory stayed under 280 MB in
every step, so neither was the limit. Raise `maxConcurrentJobs` to move this
point. These runs did not look for the next one.

```sh
CM_FAKE_AI=1 LOAD_RATE=2100 LOAD_SPEED=6 LOAD_AI_MS=60000 LOAD_JOBS=32 \
  npm run e2e:simulate -- --flow=load
```

To run another step, change `LOAD_RATE`. The result is the line that starts
with `load step: review wait`.

## Estimating your own limit

The lower of these two is where reviews start to wait:

- Budget: 90% of your hourly requests, divided by the requests a review takes.
- Concurrency: concurrent jobs times 60, divided by the minutes a review takes.

With the default 4 jobs and a model that takes 5 minutes, that is 48 reviews an
hour, far below any of the budgets above. That is arithmetic, not a measurement.

## Limits of these numbers

- The model is fake. Real model latency varies, and your provider has its own
  rate limits.
- Pull requests are small. A larger one takes more GitHub requests.
- GitHub's secondary limits, such as those on how fast content is created, are
  not simulated.
- Only one hour of arrivals was run. A load above the breaking step that lasts
  longer keeps adding to the queue.
- Time is compressed, which makes the product's own work count 6 times larger
  in the waits.
- One machine, and the tables hold one run per step.
- A rate budget step repeats on an idle machine. Run again on 0.7.61: 600 an
  hour at 5,000 gave the same 1.3 min 95th percentile, 800 an hour gave
  15.8 min (15.7 in the table) and 1,800 an hour at 15,000 gave 3.2 min (3.1 in
  the table).
- It does not repeat on a busy machine. A run of 800 an hour on a shared
  machine gave a 95th percentile of 20.2 min, with the same 238 reviews waiting
  and the same 4,497 requests. A run of 1,800 an hour beside another load run
  gave 6.2 min, and the job slots, not the budget, held its reviews back.
- A step limited by job slots depends on the machine throughout: six runs of
  2,100 an hour with no limit gave a 95th percentile from 6.3 to 18.6 min, the
  highest on the busiest machine. All six broke on job slots.

## Earlier measurements (0.7.46)

These three are bursts, not a load raised over an hour.

| | |
| --- | --- |
| Version | 0.7.46 (commit `d4eda35`) |
| Machine | 16 threads, 22 GB RAM, Linux, Node.js 26 |
| Where | One process, `app.db` on local disk |

### Concurrency

100 pull requests arrive at once. Each review waits 1000 ms on the fake model.
`LOAD_JOBS` sets how many jobs run at the same time (the default is 4).

| Concurrent jobs | Wall time | Reviews per hour | Failed |
| --- | --- | --- | --- |
| 4 | 31.3 s | 11,508 | 0 |
| 16 | 11.5 s | 31,356 | 0 |

Raising the limit from 4 to 16 gave 2.7 times the throughput. It is not 4
times because the process's own work, about 80 ms per pull request, starts to
count once the model wait is short.

```sh
CM_FAKE_AI=1 LOAD_PRS=100 LOAD_AI_MS=1000 LOAD_JOBS=16 \
  npm run e2e:simulate -- --flow=load
```

### 3000 pull requests in a day

3000 webhooks, sent in bursts of 100, with the installation held to 5000
GitHub requests an hour. The model wait is 20 ms, so this measures `serve`,
not the model. Time is compressed: the run took 346 s.

| Measure | Result |
| --- | --- |
| Reviews | 3000 of 3000, one each, 0 failed |
| GitHub requests | 24,007 (8.0 per pull request) |
| Hours of budget used | 6, busiest hour 4,496 of 5,000 |
| Slowest answer to a webhook | 1,528 ms (GitHub waits 10 s) |
| Database lock errors | 0 |

```sh
CM_FAKE_AI=1 LOAD_PRS=3000 LOAD_AI_MS=20 LOAD_JOBS=4 \
  LOAD_BUDGET=5000 LOAD_BURST=100 npm run e2e:simulate -- --flow=load
```

With a real model the limit is concurrency. If a review takes 5 minutes, 4
concurrent jobs finish 48 reviews an hour and 16 finish 192. That is
arithmetic, not a measurement. Raise `maxConcurrentJobs` to match your load.

### Memory

The same 3000 pull request run, read from the process's resident memory.

| Point | Memory |
| --- | --- |
| Start | 138 MB |
| Highest | 378 MB |
| End | 341 MB |

The 100 pull request runs above stay near 195 MB. The figure includes up to
3000 queued jobs and the test rig's own records of every fake GitHub request,
so a real `serve` should use less. It is one compressed run and not a leak test
over a real day.

A smaller version of the 3000 pull request run (100 pull requests, 9 GitHub requests allowed per
pull request) also runs weekly in the project's CI.
