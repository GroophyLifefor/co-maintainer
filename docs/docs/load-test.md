# Load test results

Three numbers from the load test, each with the command that produced it.
Every run uses the version below, the product's own worker loop, a fake GitHub
and a fake model, so no model is reached and nothing costs money. They show
how much work `serve` itself does per pull request. They do not show how fast a
real model answers.

| | |
| --- | --- |
| Version | 0.7.46 (commit `d4eda35`) |
| Machine | 16 threads, 22 GB RAM, Linux, Node.js 26 |
| Where | One process, `app.db` on local disk |

## 1. Concurrency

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

## 2. 3000 pull requests in a day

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

## 3. Memory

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

## Limits of these numbers

- Time is compressed. A real day of 3000 pull requests was not run.
- The model is fake. Real model latency and rate limits of your provider are
  not included.
- The GitHub budget is the fake GitHub's, set to 5000 an hour. A real
  installation's limit depends on its plan and size.
- One machine, one run for each number. Expect a spread of a few tens of
  percent on timings.

A smaller version of this run (100 pull requests, 9 GitHub requests allowed per
pull request) also runs weekly in the project's CI.
