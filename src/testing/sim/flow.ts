/** What a flow is, and how one runs.
 *
 * A flow is one file under `flows/`: a name, the fake AI's script, the steps
 * that drive the product, and the checks and scores that judge what it did.
 * Each flow runs in its own world (sandbox, simulated GitHub, trace), so no
 * flow sees another's files. The checks and scores in `checks/common.ts` are
 * added to every flow.
 *
 * Product modules are imported inside a step (`await import(...)`), never at
 * the top of a flow file: the world sets the env first, and a module must not
 * read it before then. */
import type { Options } from "../../types.ts";
import { watchAi } from "./ai_watch.ts";
import {
  INHERITED_CHECKS,
  commonChecks,
  secretsIn,
  commonScores,
  type CheckResult,
  type Score,
} from "./checks/common.ts";
import { type AiRule, FakeAi } from "./fake_ai.ts";
import { Faults } from "./faults.ts";
import { installFetch } from "./fetch.ts";
import { ghStandIn } from "./gh_stand_in.ts";
import type { SimGithub } from "./github.ts";
import type { StepResult } from "./report.ts";
import { SAMPLE_REPO } from "./sample_repo.ts";
import { SimServer } from "./server.ts";
import {
  type AiCall,
  type Completion,
  dumpDatabase,
  type GitCommand,
  type GithubCall,
  readFiles,
  readGitTrace,
  readSandbox,
  Trace,
} from "./trace.ts";
import { AI_HOSTS, createWorld, type SimRepo, type World } from "./world.ts";

export type { CheckResult, Score };

export type Step = {
  name: string;
  /** Drives the product. What it returns is shown on the step's line. */
  run(sim: Sim): Promise<string | void> | string | void;
  /** The step is meant to fail: it passes when `run` throws. The error is
   * kept in `sim.errors` either way. */
  expectError?: boolean;
  /** How long the step may run before it fails as timed out. Defaults to
   * `STEP_TIMEOUT_MS`. */
  timeoutMs?: number;
};

/** A step that runs longer than this fails, naming the flow and the step,
 * instead of holding CI until its job limit. */
export const STEP_TIMEOUT_MS = 120_000;

/** The same limit when a real model answers. One `init` or `sync` step makes
 * dozens of calls, and a slow model with retries needs minutes for them. */
export const LIVE_STEP_TIMEOUT_MS = 1_800_000;

export type Flow = {
  name: string;
  /** One sentence for `--help` and the report. */
  description: string;
  /** The fake AI's answers. Without `--ai` a call no rule answers fails the
   * "every AI call scripted" check. With `--ai` the real model answers. */
  ai?: AiRule[];
  steps: Step[];
  /** Deterministic: a failing check fails the run. */
  checks?(sim: Sim): CheckResult[] | Promise<CheckResult[]>;
  /** Only reported. Scores may call a judge model. They run before the
   * checks, so a judge call that leaves the simulation still fails the run. */
  scores?(sim: Sim): Score[] | Promise<Score[]>;
  /** Inherited checks this flow turns off, each with the reason the report
   * shows, e.g. `{ "cost recorded for every AI call": "..." }`. */
  skipInherited?: Record<string, string>;
  /** Left out of a run without `--flow`: a slow flow that only measures.
   * `--flow=<name>` still runs it, and its own test keeps it in `npm test`. */
  onlyWhenNamed?: boolean;
};

/** Returns the flow unchanged. It only lets the editor check the shape. */
export function defineFlow(flow: Flow): Flow {
  return flow;
}

/** A check result in one call. */
export function check(name: string, ok: boolean, detail = ""): CheckResult {
  return { name, ok, detail };
}

/** A check that holds only for the fake AI's scripted answers: exact findings,
 * counts, states, exit codes that follow from what was found, the text the
 * model wrote. With the fake AI it is a plain check. With a live model it is
 * skipped and says why, so a real answer never fails it. `why` names what
 * the check relies on, e.g. "the findings are the model's". A check that
 * holds for any answer, such as what the product sent or wrote, stays a
 * plain `check`. A check that holds for both kinds is split in two. */
export function scriptedCheck(
  sim: Pick<Sim, "mode">,
  name: string,
  ok: boolean,
  detail: string,
  why: string,
): CheckResult {
  const result = check(name, ok, detail);
  return sim.mode === "live"
    ? { ...result, ok: true, skipped: `live AI: ${why}` }
    : result;
}

/** What the runner was told on the command line. */
export type RunSettings = {
  mode: "fake" | "live";
  provider: Options["ai"];
  /** The real key with `--ai`. Without it each world makes one up. */
  aiKey?: string;
  lowModel: string;
  highModel: string;
  judge?: { provider: Options["ai"]; key: string; model: string };
  /** The run's start on the `performance.now()` clock. */
  origin: number;
};

/** Everything a step, a check or a score can reach. */
export type Sim = {
  flow: string;
  mode: "fake" | "live";
  world: World;
  github: SimGithub;
  trace: Trace;
  /** The fake AI. `sim.ai.use(...)` adds rules in the middle of a flow. */
  ai: FakeAi;
  /** `sim.faults.add({ target: "github", kind: "500", path: "/check-runs" })`
   * makes the next matching call fail. */
  faults: Faults;
  /** The `serve` side: config, app.db, webhooks, jobs, remote tokens. */
  server: SimServer;
  /** Product options with the world's credentials: PAT auth and the run's
   * AI provider and models. `patch` overrides any of them. */
  options(patch?: Partial<Options>): Options;
  /** Creates a repository GitHub knows, the sample one by default. */
  repo(fullName: string, files?: Record<string, string>): SimRepo;
  /** Runs the CLI in this process, as `co-maintainer <args>`, the way a
   * terminal runs it: stdout and stderr hold what a user would see, log lines
   * and the run summary included. `cwd` and `env` apply to this run only.
   * Returns the run's record, also kept in `cliRuns`. */
  cli(args: string[], options?: CliOptions): Promise<CliRun>;
  /** Every `cli()` run so far, in order. */
  cliRuns: CliRun[];
  paths: {
    reposDir: string;
    appDb: string;
    cacheDb: string;
    clonesDir: string;
  };
  /** What each step threw, by step name. */
  errors: Map<string, unknown>;
  /** The flow's own values, kept from one step to the next. */
  state: Record<string, unknown>;
  /** Set when every `--judge-*` flag was given. */
  judge?: { options: Options; model: string };
};

export type CliOptions = {
  /** The directory the CLI runs in, as `process.cwd()`. */
  cwd?: string;
  /** Environment variables for this run. `undefined` removes one. */
  env?: Record<string, string | undefined>;
};

/** One `sim.cli()` run, and what it did. */
export type CliRun = {
  /** The arguments, each secret replaced by its name. */
  args: string[];
  /** The step it ran in. */
  step: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  /** What `run` threw, after the CLI reported it. */
  error?: unknown;
  /** When it started and ended, in ms since the run started. */
  startMs: number;
  endMs: number;
  /** What happened during this run, from the trace. */
  github(): GithubCall[];
  ai(): AiCall[];
  completions(): Completion[];
  logs(): Trace["logs"];
  /** The git commands it ran, the product's clones and fetches included. */
  git(): GitCommand[];
};

export type FlowResult = {
  name: string;
  description: string;
  passed: boolean;
  startMs: number;
  durationMs: number;
  steps: StepResult[];
  checks: CheckResult[];
  scores: Score[];
  /** Everything the report keeps about this flow. */
  trace: Record<string, unknown>;
};

export type Printer = {
  step(step: StepResult): void;
  check(check: CheckResult): void;
  score(score: Score): void;
};

/** Captures what the product prints. `console.log` writes through
 * `process.stdout.write`, so patching the two streams catches both. */
async function captured<T>(
  fn: () => Promise<T>,
): Promise<{ stdout: string; stderr: string; result?: T; error?: unknown }> {
  const out: string[] = [];
  const err: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  const sink =
    (into: string[]) =>
    (chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
      into.push(
        typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
      );
      const done = rest.find((item) => typeof item === "function");
      if (typeof done === "function") done();
      return true;
    };
  process.stdout.write = sink(out) as typeof process.stdout.write;
  process.stderr.write = sink(err) as typeof process.stderr.write;
  try {
    const result = await fn();
    return { stdout: out.join(""), stderr: err.join(""), result };
  } catch (error) {
    return { stdout: out.join(""), stderr: err.join(""), error };
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
}

function baseOptions(settings: RunSettings, world: World): Options {
  return {
    command: "init",
    repo: "",
    debug: false,
    logTime: false,
    improveMatrix: 1,
    ghConcurrent: 4,
    aiConcurrent: 3,
    auth: "pat",
    githubPat: world.secrets.pat,
    // The fake AI answers OpenRouter's protocol through the caught fetch.
    ai: settings.provider,
    aiToken: world.secrets.aiKey,
    lowModel: settings.lowModel,
    highModel: settings.highModel,
    synthesisVersion: 17,
    includeCodebase: true,
    includePullRequests: false,
    includePullRequestChanges: false,
    includeCommitHistory: false,
    includeHowRepoWorks: false,
    onlyRequestChangedPr: false,
    maxPrMonths: 12,
  };
}

/** The timer the runner itself uses, never shortened. */
const realSetTimeout = globalThis.setTimeout;

/** The trace log line a GitHub rate limit wait leaves, followed by the
 * milliseconds the product asked to wait. */
export const RATE_LIMIT_WAIT_LOG = "GitHub rate limit wait";

/** After an AI rate-limit fault the product backs off for seconds before it
 * tries again. This makes the next wait of a second or more it starts fire
 * at once, once per fault, and logs the skip. Every other timer is left
 * alone, so a timeout racing real work keeps its length. */
function installFastWaits(faults: Faults, trace: Trace): () => void {
  const fast = ((callback: () => void, ms?: number, ...args: unknown[]) => {
    if (faults.waitsToSkip > 0 && Number(ms) >= 1000) {
      faults.waitsToSkip--;
      trace.log("simulate", `skipped a ${ms} ms wait after a rate-limit fault`);
      return realSetTimeout(callback, 0, ...args);
    }
    return realSetTimeout(callback, ms, ...args);
  }) as typeof setTimeout;
  Object.assign(fast, realSetTimeout);
  globalThis.setTimeout = fast;
  return () => {
    globalThis.setTimeout = realSetTimeout;
  };
}

/** Product state kept in modules, not in the sandbox, that would reach the
 * next flow in this process. Each item here has a clear function the product
 * already exports. What is left is named in CONTRIBUTING.md: it is keyed by
 * something new in every world (installation id, job id, sandbox path) or
 * clears itself. */
async function resetProductState(): Promise<void> {
  (await import("../../remote/server/byok_keys.ts")).clearByokKeysForTest();
  (await import("../../services/watch_status.ts")).clearWatchStatusCache();
  // A flow that crashed a job leaves it frozen. The next flow's runner
  // starts empty, as a new process would.
  (await import("../../services/jobs.ts")).resetJobRunnerForTest();
  // `--json` turns prompts off for the process. The next flow starts as a
  // fresh CLI would.
  (await import("../../cli/args.ts")).setCliInteractive(true);
}

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

type FinishStep = (
  name: string,
  from: number,
  ok: boolean,
  detail: string,
) => void;

/** The product modules the runner itself uses. They load after the world has
 * set the env. */
type Product = {
  withLogSink: (typeof import("../../util/log.ts"))["withLogSink"];
  reposDir: (typeof import("../../config.ts"))["reposDir"];
  cacheDbPath: (typeof import("../../config.ts"))["cacheDbPath"];
  appDbPath: (typeof import("../../store/app_db.ts"))["appDbPath"];
};

/** One flow's world while it runs. */
type Sandbox = {
  world: World;
  trace: Trace;
  /** The run's start on the wall clock, which git's trace events use. */
  epoch: number;
  /** What `cleanUp` takes back, in the order it was installed. */
  undo: (() => void | Promise<void>)[];
};

type Prepared = { sim: Sim; product: Product };

/** `sim.cli` of one world. `keep` adds the run's record to `sim.cliRuns`. */
function simCli(
  { world, trace, epoch }: Sandbox,
  withLogSink: Product["withLogSink"],
  keep: (record: CliRun) => void,
): Sim["cli"] {
  return async (args, options = {}) => {
    const { run, reportCliError } = await import("../../cli/main.ts");
    const argv = process.argv;
    const exitCode = process.exitCode;
    const cwd = process.cwd();
    const env = Object.fromEntries(
      Object.keys(options.env ?? {}).map((key) => [key, process.env[key]]),
    );
    const step = trace.step;
    const startMs = trace.now();
    process.argv = [argv[0]!, "co-maintainer", ...args];
    process.exitCode = 0;
    for (const [key, value] of Object.entries(options.env ?? {})) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (options.cwd) process.chdir(options.cwd);
    try {
      // No log sink here: the product prints its log lines the way it
      // does in a terminal, so stderr holds what a user would see.
      const output = await captured(() =>
        withLogSink(
          undefined as unknown as Parameters<typeof withLogSink>[0],
          async () => {
            try {
              await run(args);
            } catch (error) {
              reportCliError(error);
              throw error;
            }
          },
        ),
      );
      const exit = Number(process.exitCode ?? 0);
      // The same log lines join the trace, under this step.
      for (const line of `${output.stdout}\n${output.stderr}`.split("\n")) {
        const parsed = /^\[([\w-]+)\] (.*)$/.exec(line);
        if (parsed) trace.log(parsed[1]!, parsed[2]!);
      }
      // What the CLI printed is searched for secrets like any other place.
      // The arguments keep only the names of the secrets they carried.
      let shown = args;
      for (const secret of world.secretValues()) {
        shown = shown.map((arg) =>
          arg.replaceAll(secret.value, `[${secret.name}]`),
        );
      }
      const endMs = trace.now();
      trace.cli.push({
        step,
        startMs,
        args: shown,
        stdout: output.stdout,
        stderr: output.stderr,
        exitCode: exit,
      });
      const during = <T extends { startMs: number }>(list: T[]) =>
        list.filter((item) => item.startMs >= startMs && item.startMs <= endMs);
      // Read now: the trace file goes with the sandbox when the flow ends.
      const gitCommands = during(readGitTrace(world.gitTracePath, epoch));
      const record: CliRun = {
        args: shown,
        step,
        stdout: output.stdout,
        stderr: output.stderr,
        exitCode: exit,
        ...(output.error === undefined ? {} : { error: output.error }),
        startMs,
        endMs,
        github: () => during(trace.github),
        ai: () => during(trace.ai),
        completions: () => during(trace.completions),
        logs: () => during(trace.logs),
        git: () => gitCommands,
      };
      keep(record);
      return record;
    } finally {
      process.chdir(cwd);
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      process.argv = argv;
      process.exitCode = exitCode;
    }
  };
}

/** A world and its trace, with nothing installed in this process yet. */
function createSandbox(settings: RunSettings, trace: Trace): Sandbox {
  const world = createWorld({ aiKey: settings.aiKey });
  trace.onAiDrop = (call) => {
    for (const name of secretsIn(JSON.stringify(call), world.secretValues())) {
      trace.aiDroppedLeaks.add(name);
    }
  };
  const epoch = Date.now() - trace.now();
  return { world, trace, epoch, undo: [] };
}

/** Puts the simulation in place of GitHub, the AI and the waits. Each part
 * adds its own undo, so `cleanUp` works after a part that throws. */
async function installSimulation(
  { world, trace, undo }: Sandbox,
  mode: RunSettings["mode"],
  fakeAi: FakeAi,
  faults: Faults,
): Promise<void> {
  undo.push(
    installFetch({
      world,
      trace,
      ai: mode,
      fakeAi,
      faults,
    }),
  );
  undo.push(installFastWaits(faults, trace));
  // Product modules load only now, after the world has set the env.
  const { setGhRunner } = await import("../../github/gh.ts");
  setGhRunner(ghStandIn({ github: world.github, trace, faults }));
  undo.push(() => setGhRunner(undefined));
  // A temporary GitHub fault is retried twice. The waits are real seconds,
  // so the sim retries at once.
  const { setTransientDelaysForTest, setRateLimitSleepForTest } =
    await import("../../github/client.ts");
  setTransientDelaysForTest([0, 0]);
  undo.push(() => setTransientDelaysForTest());
  // A GitHub rate limit waits seconds to an hour. The sim logs the wait the
  // product asked for, so a flow can check it, and goes on at once.
  setRateLimitSleepForTest(async (ms) => {
    trace.log("simulate", `${RATE_LIMIT_WAIT_LOG} ${Math.round(ms)} ms`);
  });
  undo.push(() => setRateLimitSleepForTest());
  undo.push(await watchAi(trace));
  undo.push(resetProductState);
}

/** Prepares the world a flow's steps and checks reach through `sim`. */
async function prepareSandbox(
  flow: Flow,
  settings: RunSettings,
  sandbox: Sandbox,
): Promise<Prepared> {
  const { world, trace, undo } = sandbox;
  if (settings.judge?.key) {
    world.addSecret("judge key", settings.judge.key, AI_HOSTS);
  }
  const fakeAi = new FakeAi();
  fakeAi.use(...(flow.ai ?? []));
  const faults = new Faults();
  await installSimulation(sandbox, settings.mode, fakeAi, faults);
  const server = new SimServer(world, trace, {
    ai: settings.provider,
    token: world.secrets.aiKey,
    lowModel: settings.lowModel,
    highModel: settings.highModel,
  });
  const { reposDir, cacheDbPath } = await import("../../config.ts");
  const { appDbPath } = await import("../../store/app_db.ts");
  const { withLogSink } = await import("../../util/log.ts");
  const sim: Sim = {
    flow: flow.name,
    mode: settings.mode,
    world,
    github: world.github,
    trace,
    ai: fakeAi,
    faults,
    server,
    options: (patch = {}) => ({ ...baseOptions(settings, world), ...patch }),
    repo: (fullName, files = SAMPLE_REPO) => world.createRepo(fullName, files),
    cli: simCli(sandbox, withLogSink, (record) => sim.cliRuns.push(record)),
    cliRuns: [],
    paths: {
      reposDir: reposDir(),
      appDb: appDbPath(),
      cacheDb: cacheDbPath(),
      clonesDir: process.env.CM_CLONES_DIR ?? "",
    },
    errors: new Map(),
    state: {},
    judge: settings.judge
      ? {
          options: {
            ...baseOptions(settings, world),
            ai: settings.judge.provider,
            aiToken: settings.judge.key,
          },
          model: settings.judge.model,
        }
      : undefined,
  };
  undo.push(() => server.stop());
  return { sim, product: { withLogSink, reposDir, cacheDbPath, appDbPath } };
}

/** Runs one step and records it with `finishStep`. False when it did not end
 * the way it was meant to. */
async function runStep(
  step: Step,
  settings: RunSettings,
  { sim, product }: Prepared,
  finishStep: FinishStep,
): Promise<boolean> {
  const { trace } = sim;
  const { withLogSink } = product;
  const at = performance.now();
  trace.step = step.name;
  let error: unknown;
  let detail = "";
  let timedOut = false;
  const limit =
    step.timeoutMs ??
    (settings.mode === "live" ? LIVE_STEP_TIMEOUT_MS : STEP_TIMEOUT_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = withLogSink(
      (phase, text) => trace.log(phase, text),
      async () => step.run(sim),
    );
    const timeout = new Promise<never>((_, reject) => {
      timer = realSetTimeout(() => {
        timedOut = true;
        reject(
          new Error(
            `timed out after ${limit / 1000}s in flow ${sim.flow}, step ${step.name}`,
          ),
        );
      }, limit);
    });
    const result = await Promise.race([work, timeout]);
    detail = typeof result === "string" ? result : "";
  } catch (caught) {
    error = caught;
    sim.errors.set(step.name, caught);
  } finally {
    clearTimeout(timer);
  }
  const ok =
    !timedOut && (step.expectError ? error !== undefined : error === undefined);
  if (error !== undefined) {
    detail = detail || message(error);
  } else if (step.expectError) {
    detail = detail || "no error, one was expected";
  }
  finishStep(step.name, at, ok, detail);
  return ok;
}

/** The flow's own scores and the common ones, recorded as one step. */
async function runScores(
  flow: Flow,
  settings: RunSettings,
  sim: Sim,
  finishStep: FinishStep,
): Promise<Score[]> {
  const { trace } = sim;
  const at = performance.now();
  let scores: Score[];
  trace.step = "scores";
  try {
    scores = [...((await flow.scores?.(sim)) ?? [])];
  } catch (error) {
    // A score never fails the run, a judge that could not answer included.
    scores = [
      {
        name: "flow scores",
        value: null,
        detail: "",
        fakeAi: settings.mode === "fake",
        skipped: `failed: ${message(error)}`,
      },
    ];
  }
  scores.push(...commonScores(trace, settings.mode));
  finishStep("scores", at, true, `${scores.length} scores`);
  return scores;
}

/** The flow's own checks. One that throws is a failed check. */
async function runFlowChecks(flow: Flow, sim: Sim): Promise<CheckResult[]> {
  sim.trace.step = "checks";
  try {
    return [...((await flow.checks?.(sim)) ?? [])];
  } catch (error) {
    return [check("flow checks ran", false, message(error))];
  }
}

/** Adds the inherited checks after the flow's own `checks`. */
function addInheritedChecks(
  checks: CheckResult[],
  flow: Flow,
  { sim, product }: Prepared,
): void {
  const { trace, mode, world, faults, ai: fakeAi } = sim;
  const { appDbPath, cacheDbPath } = product;
  const inherited = commonChecks({
    trace,
    mode,
    github: world.github,
    secrets: world.secretValues(),
    files: readSandbox(world.root),
    appDbPath: appDbPath(),
    cacheDbPath: cacheDbPath(),
    unusedFaults: faults.unused(),
    unusedRules: fakeAi.unused().map((rule) => rule.name ?? ""),
  }).map((result) => {
    const reason = flow.skipInherited?.[result.name];
    return reason ? { ...result, ok: true, skipped: reason } : result;
  });
  // A flow check may not take an inherited check's name: it would hide the
  // inherited one. `skipInherited` with a reason is the way to turn one off.
  const taken = checks
    .map((result) => result.name)
    .filter((name) => (INHERITED_CHECKS as readonly string[]).includes(name));
  if (taken.length) {
    checks.push(
      check(
        "flow checks have their own names",
        false,
        `${taken.join(", ")} is an inherited check. Rename it, or turn the inherited one off with skipInherited and a reason.`,
      ),
    );
  }
  checks.push(...inherited);
}

/** Everything the report keeps about a flow, read before the sandbox goes. */
function traceRecord(
  { sim, product }: Prepared,
  epoch: number,
): Record<string, unknown> {
  const { trace, world, faults, ai: fakeAi } = sim;
  const { reposDir, appDbPath, cacheDbPath } = product;
  return {
    github: trace.github,
    githubWrites: world.github.writes,
    ai: trace.ai,
    completions: trace.completions,
    remote: trace.remote,
    webhooks: trace.webhooks,
    jobs: trace.jobs,
    cli: trace.cli,
    credentials: trace.credentials,
    faults: {
      fired: faults.fired.map((fired) => ({
        ...fired,
        fault: { ...fired.fault, path: String(fired.fault.path ?? "") },
      })),
      unused: faults.unused().map((fault) => ({
        ...fault,
        path: String(fault.path ?? ""),
      })),
    },
    unusedAiRules: fakeAi.unused().map((rule) => rule.name ?? ""),
    leaks: trace.leaks,
    logs: trace.logs,
    git: readGitTrace(world.gitTracePath, epoch),
    files: readFiles(reposDir()),
    databases: {
      app: dumpDatabase(appDbPath()),
      cache: dumpDatabase(cacheDbPath()),
    },
  };
}

/** Takes back what the flow installed, last first, and removes its sandbox
 * unless it is kept. */
async function cleanUp(
  { world, undo }: Sandbox,
  keepSandbox: boolean,
): Promise<void> {
  for (const step of undo.reverse()) {
    try {
      await step();
    } catch {
      // The rest still has to be undone.
    }
  }
  if (!keepSandbox) world.dispose();
}

/** Runs one flow in a fresh world and prints each line as it happens. */
export async function runFlow(
  flow: Flow,
  settings: RunSettings,
  print: Printer,
  keepSandbox = false,
): Promise<FlowResult> {
  const flowStarted = performance.now();
  const steps: StepResult[] = [];
  const trace = new Trace(settings.origin);
  const finishStep = (
    name: string,
    from: number,
    ok: boolean,
    detail: string,
  ) => {
    const step = {
      name: `${flow.name}: ${name}`,
      ok,
      startMs: Math.round(from - settings.origin),
      ms: performance.now() - from,
      detail,
    };
    steps.push(step);
    print.step(step);
  };

  const at = performance.now();
  // Everything installed from here on is undone in `finally`, in reverse,
  // even when a later line of the setup throws.
  const sandbox = createSandbox(settings, trace);
  try {
    const prepared = await prepareSandbox(flow, settings, sandbox);
    const { sim } = prepared;
    finishStep("sandbox ready", at, true, sim.world.root);
    for (const step of flow.steps) {
      // Later steps build on this one, so after an unexpected failure they
      // would only fail for the same reason.
      if (!(await runStep(step, settings, prepared, finishStep))) break;
    }
    const scores = await runScores(flow, settings, sim, finishStep);
    const checks = await runFlowChecks(flow, sim);
    addInheritedChecks(checks, flow, prepared);
    for (const result of checks) print.check(result);
    for (const score of scores) print.score(score);
    return {
      name: flow.name,
      description: flow.description,
      passed:
        steps.every((step) => step.ok) &&
        checks.every((result) => result.ok || result.skipped !== undefined),
      startMs: Math.round(flowStarted - settings.origin),
      durationMs: Math.round(performance.now() - flowStarted),
      steps,
      checks,
      scores,
      trace: traceRecord(prepared, sandbox.epoch),
    };
  } finally {
    await cleanUp(sandbox, keepSandbox);
  }
}
