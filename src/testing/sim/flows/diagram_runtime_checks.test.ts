/** The diagram runtime flow's check list, pinned: every check's name, result,
 * detail and skip reason, in order. The runs are made up: one set where every
 * check passes, one where every step left a wrong value, and one where the
 * runs made no request and left nothing. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { deflateRawSync } from "node:zlib";
import type { CheckResult, Sim } from "../flow.ts";
import flow from "./diagram_runtime.ts";

const ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";
const SERVER = "https://uml.example.com";
const TOKEN = `ghp_${"Qm7".repeat(12)}`;

const DEFAULT = "local review, default runtime";
const PLANTUML = "local review, --diagram-runtime=plantuml";
const LINKED = "local review, --diagram-runtime=plantuml-server";
const STORED = "local review, runtime from set --repo";
const REFUSALS = [
  [
    "usage error, --remote with a diagram flag",
    "--diagram-runtime cannot be used with --remote",
  ],
  [
    "usage error, unknown runtime",
    "--diagram-runtime must be one of: mermaid, plantuml",
  ],
  [
    "usage error, server that is not http",
    "--plantuml-server must be an http or https URL",
  ],
  [
    "usage error, unknown format",
    "--plantuml-output-format must be one of: svg, png",
  ],
] as const;

const source = (line: string) => `@startuml\n${line}\n@enduml`;
const LOCAL_SOURCE = source(
  "Caller -> average : an empty list\naverage --> Caller : NaN",
);
const fence = (text: string) => `\`\`\`plantuml\n${text}\n\`\`\``;

/** A PlantUML link that carries `text`. */
function link(text: string, format = "png"): string {
  const bytes = deflateRawSync(text);
  let code = "";
  for (let at = 0; at < bytes.length; at += 3) {
    const [a, b = 0, c = 0] = bytes.subarray(at, at + 3);
    for (const v of [
      a! >> 2,
      ((a! & 3) << 4) | (b >> 4),
      ((b & 15) << 2) | (c >> 6),
      c & 63,
    ]) {
      code += ALPHABET[v];
    }
  }
  return `![PlantUML diagram](${SERVER}/${format}/${code})`;
}

const MERMAID_SYSTEM = [
  "Mermaid selection and minimal syntax:",
  "flowchart = decisions, branches, pipelines, and fallback paths.",
  "If a diagram is useful, call read-mermaid-syntaxes before writing any Mermaid.",
].join("\n");
const PLANTUML_SYSTEM = "PlantUML selection and minimal syntax:";

const call = (
  job: string,
  system: string,
  user: string,
  tools: string[],
  answer: string,
  step = "",
) => ({
  step,
  job,
  url: "https://ai.test",
  request: {
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    tools: tools.map((name) => ({ function: { name } })),
  },
  response: { choices: [{ message: { content: answer } }] },
});

const answer = (...bodies: string[]) =>
  JSON.stringify({ findings: bodies.map((body) => ({ body })) });

type Run = {
  exitCode?: number;
  stderr?: string;
  bodies?: string[];
  chat?: { system: string; user: string; tools: string[]; answer: string };
  githubWrites?: number;
};

type World = {
  runs: Record<string, Run>;
  stored: Record<string, unknown>;
  config: Record<string, unknown>;
  ai: ReturnType<typeof call>[];
  writes: { step: string; method: string; path: string; body: unknown }[];
  urls: string[];
  logs: string[];
};

const APP_SERVER = "App review with plantuml-server";
const APP_FALLBACK = "App review with a bad stored value";

function passing(): World {
  const drawn = answer(`Empty.\n\n${fence(LOCAL_SOURCE)}`);
  const plantuml = {
    system: PLANTUML_SYSTEM,
    user: "Write @startuml and @enduml",
    tools: ["search-non-code"],
    answer: drawn,
  };
  const fenced = { bodies: [fence(LOCAL_SOURCE)], chat: plantuml };
  const appSource = source("Caller -> divide : a / 0\n[redacted]");
  return {
    runs: {
      [DEFAULT]: {
        bodies: ["Plain."],
        chat: {
          system: MERMAID_SYSTEM,
          user: "include a Mermaid fenced code block",
          tools: ["read-mermaid-syntaxes", "search-non-code"],
          answer: answer("Plain."),
        },
      },
      [PLANTUML]: fenced,
      [LINKED]: { bodies: [link(LOCAL_SOURCE)], chat: plantuml },
      [STORED]: fenced,
      ...Object.fromEntries(
        REFUSALS.map(([label, stderr]) => [label, { exitCode: 2, stderr }]),
      ),
    },
    stored: { diagramRuntime: "plantuml-server", plantumlServer: SERVER },
    config: { "sim/sample": { diagramRuntime: "plantuml" } },
    ai: [
      call(
        "review_pull_request",
        PLANTUML_SYSTEM,
        "review",
        [],
        answer(TOKEN, fence(source("a -> b"))),
        APP_SERVER,
      ),
      call(
        "review_pull_request",
        MERMAID_SYSTEM,
        "review",
        ["read-mermaid-syntaxes"],
        answer("Plain."),
        APP_FALLBACK,
      ),
    ],
    writes: [
      {
        step: APP_SERVER,
        method: "POST",
        path: "/repos/sim/diagrams/pulls/1/reviews",
        body: { body: link(appSource, "svg") },
      },
      {
        step: APP_FALLBACK,
        method: "POST",
        path: "/repos/sim/diagrams/pulls/2/reviews",
        body: { body: "Plain." },
      },
    ],
    urls: ["https://api.github.test"],
    logs: ["repos[sim/diagrams].diagramRuntime is d2, uses mermaid"],
  };
}

function failing(): World {
  const wrong = {
    system: "nothing",
    user: "PlantUML mermaid",
    tools: ["other"],
    answer: answer(fence(source("lost -> one")), "![PlantUML"),
  };
  const appWrong = fence(source(TOKEN));
  return {
    runs: {
      [DEFAULT]: { bodies: ["a plantuml block"], chat: wrong },
      [PLANTUML]: { bodies: ["![PlantUML diagram]"], chat: wrong },
      [LINKED]: {
        bodies: [
          "```plantuml",
          link(source("never -> written")),
          link(LOCAL_SOURCE, "svg"),
        ],
        chat: { ...wrong, system: "another" },
      },
      [STORED]: { bodies: [], chat: { ...wrong, system: "third" } },
      ...Object.fromEntries(
        REFUSALS.map(([label]) => [
          label,
          { exitCode: 1, stderr: "boom", chat: wrong, githubWrites: 1 },
        ]),
      ),
    },
    stored: { diagramRuntime: "mermaid" },
    config: {},
    ai: [
      call("review_pull_request", "Mermaid", "x", ["other"], "no", APP_SERVER),
      call(
        "review_pull_request",
        "PlantUML",
        "x",
        ["other"],
        "no",
        APP_FALLBACK,
      ),
    ],
    writes: [
      {
        step: APP_SERVER,
        method: "POST",
        path: "/repos/sim/diagrams/pulls/1/comments",
        body: { body: `${link(source(TOKEN), "png")} ${appWrong}` },
      },
      {
        step: APP_FALLBACK,
        method: "POST",
        path: "/repos/sim/diagrams/issues/2/comments",
        body: { body: link(LOCAL_SOURCE) },
      },
    ],
    urls: [`${SERVER}/svg/x`],
    logs: [],
  };
}

function bare(): World {
  return {
    runs: Object.fromEntries(
      [DEFAULT, PLANTUML, LINKED, STORED, ...REFUSALS.map(([l]) => l)].map(
        (label) => [label, {}],
      ),
    ),
    stored: {},
    config: {},
    ai: [],
    writes: [],
    urls: [],
    logs: [],
  };
}

const dir = mkdtempSync(join(tmpdir(), "diagram-checks-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let databases = 0;

function made(world: World, mode: "fake" | "live"): Sim {
  const appDb = join(dir, `${databases++}.db`);
  const database = new DatabaseSync(appDb);
  try {
    database.exec("CREATE TABLE job_logs (message TEXT)");
    for (const line of world.logs) {
      database.prepare("INSERT INTO job_logs VALUES (?)").run(line);
    }
  } finally {
    database.close();
  }
  const runs = new Map(
    Object.entries(world.runs).map(([label, run]) => [
      label,
      {
        cli: {
          exitCode: run.exitCode ?? 0,
          stdout: "",
          stderr: run.stderr ?? "",
        },
        json: { findings: (run.bodies ?? []).map((body) => ({ body })) },
        ai: run.chat
          ? [
              call(
                "review_local",
                run.chat.system,
                run.chat.user,
                run.chat.tools,
                run.chat.answer,
              ),
            ]
          : [],
        githubWrites: run.githubWrites ?? 0,
      },
    ]),
  );
  return {
    mode,
    state: { local: { runs, checkouts: new Map() }, stored: world.stored },
    paths: { appDb },
    world: { readConfig: () => ({ repos: world.config }) },
    trace: {
      ai: world.ai,
      github: world.urls.map((url) => ({ url })),
      remote: [],
      leaks: [],
    },
    github: { writes: world.writes },
  } as unknown as Sim;
}

const EXPECTED = new URL(
  "./diagram_runtime_checks.expected.json",
  import.meta.url,
);

test("the diagram runtime flow returns the same checks, in the same order", () => {
  const actual: Record<string, unknown> = {};
  for (const [name, world] of Object.entries({ passing, failing, bare })) {
    for (const mode of ["fake", "live"] as const) {
      actual[`${name} ${mode}`] = flow.checks!(made(world(), mode));
    }
  }
  assert.deepEqual(
    JSON.parse(JSON.stringify(actual)),
    JSON.parse(readFileSync(EXPECTED, "utf8")),
  );
});

test("the first missing local run stops the checks and is named", () => {
  for (const label of [DEFAULT, PLANTUML, LINKED, STORED, REFUSALS[0][0]]) {
    const world = passing();
    delete world.runs[label];
    assert.throws(() => flow.checks!(made(world, "fake")), {
      message: `no review run named "${label}"`,
    });
  }
});

test("a warning line that names another field fails the fallback check", () => {
  const world = passing();
  const line = "repos[sim/other].diagramRuntime is d2, uses mermaid";
  world.logs = [line];
  const checks = flow.checks!(made(world, "fake")) as CheckResult[];
  const fallback = checks.at(-1)!;
  assert.equal(fallback.ok, false);
  assert.equal(fallback.detail, `warning "${line}"`);
});
