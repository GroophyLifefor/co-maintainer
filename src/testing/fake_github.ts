/** A fake of the GitHub REST API, for the commit watch smoke test.
 *
 * It answers like GitHub for the calls a push review makes as the App: the
 * installation list and token, compare, contents, commits, issues, issue
 * comments, labels and check runs. The repository data comes from a real
 * bare git repository, so compare and contents are what git says, not
 * fixtures. Issues, comments and check runs live in memory, and a test
 * reads them back from `state`.
 *
 * Point the server at it with `CM_GITHUB_API_URL`. */
import { spawnSync } from "node:child_process";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  collaboratorPermission,
  type CollaboratorRole,
} from "./collaborator.ts";

export type FakeIssue = {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: "open" | "closed";
  closedBy: "bot" | "user" | null;
  comments: { id: number; body: string; user: string }[];
};

export type FakeCheckRun = {
  id: number;
  head_sha: string;
  name: string;
  status: string;
  conclusion: string | null;
  output: { title?: string; summary?: string; annotations?: unknown[] } | null;
};

export type FakeGithubState = {
  issues: FakeIssue[];
  labels: Set<string>;
  checkRuns: FakeCheckRun[];
  requests: { method: string; path: string }[];
  /** The installation's webhook events. `push` turns commit watch on. */
  events: string[];
  /** When true, closing an issue answers 403, like an App without the
   * permission. */
  closeDenied: boolean;
  /** Each login's repository role. A login with no role set writes. */
  roles: Map<string, CollaboratorRole>;
};

export type FakeGithub = {
  url: string;
  state: FakeGithubState;
  /** A maintainer closes an issue by hand. */
  closeAsUser(number: number): void;
  reopen(number: number): void;
  stop(): Promise<void>;
};

const INSTALLATION_ID = 1;

function git(bare: string, args: string[]): string {
  const result = spawnSync("git", ["-C", bare, ...args], { encoding: "utf8" });
  if (result.status !== 0)
    throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  return result.stdout;
}

function readBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch {
        resolve({});
      }
    });
  });
}

/** GitHub's compare `files`, from `git diff`. */
function compareFiles(bare: string, base: string, head: string) {
  const status = git(bare, ["diff", "--name-status", "-M", base, head])
    .split("\n")
    .filter(Boolean);
  return status.map((line) => {
    const [code, first, second] = line.split("\t");
    const path = second ?? first!;
    const patchText = git(bare, [
      "diff",
      "--unified=3",
      "-M",
      base,
      head,
      "--",
      ...(second ? [first!, second] : [path]),
    ]);
    // GitHub's `patch` starts at the first hunk, without the diff header.
    const patch = patchText.split("\n");
    const start = patch.findIndex((l) => l.startsWith("@@"));
    const body =
      start === -1 ? "" : patch.slice(start).join("\n").replace(/\n$/, "");
    const additions = body.split("\n").filter((l) => l.startsWith("+")).length;
    const deletions = body.split("\n").filter((l) => l.startsWith("-")).length;
    return {
      filename: path,
      previous_filename: second ? first : undefined,
      status: code!.startsWith("A")
        ? "added"
        : code!.startsWith("D")
          ? "removed"
          : code!.startsWith("R")
            ? "renamed"
            : "modified",
      additions,
      deletions,
      changes: additions + deletions,
      patch: body,
    };
  });
}

/** What one running fake keeps, shared by its endpoint handlers. */
type Shared = {
  opts: { repos: string[]; bare: string };
  state: FakeGithubState;
  /** The id of the next issue, comment or check run. */
  nextId: number;
};

/** One request being answered. */
type Call = {
  request: IncomingMessage;
  url: URL;
  method: string;
  send(status: number, body?: unknown): void;
};

/** One request for a path below a covered repository. */
type RepoCall = Call & { repo: string; rest: string };

/** The App's installation, its token and the repositories it covers. False
 * when the request is none of these. */
function answerInstallation(shared: Shared, call: Call): boolean {
  const { method, send } = call;
  const path = call.url.pathname;
  const { opts, state } = shared;
  if (method === "GET" && path === "/app/installations") {
    send(200, [
      {
        id: INSTALLATION_ID,
        account: { login: opts.repos[0]!.split("/")[0], type: "User" },
        suspended_at: null,
        permissions: { issues: "write", checks: "write", contents: "read" },
        events: state.events,
      },
    ]);
    return true;
  }
  if (
    method === "POST" &&
    path === `/app/installations/${INSTALLATION_ID}/access_tokens`
  ) {
    send(201, {
      token: "ghs_fake",
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
    return true;
  }
  if (method === "GET" && path === "/installation/repositories") {
    send(200, {
      repositories: opts.repos.map((full_name) => ({
        full_name,
        private: false,
      })),
    });
    return true;
  }
  return false;
}

/** Compare, contents, collaborator permission and commits. */
function answerCode(shared: Shared, call: RepoCall): boolean {
  const { method, rest, url, send } = call;
  const { bare } = shared.opts;
  let match = /^\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/.exec(rest);
  if (method === "GET" && match) {
    const base = git(bare, ["merge-base", match[1]!, match[2]!]).trim();
    send(200, { files: compareFiles(bare, base, match[2]!) });
    return true;
  }
  match = /^\/contents\/(.+)$/.exec(rest);
  if (method === "GET" && match) {
    const file = decodeURIComponent(match[1]!);
    const ref = url.searchParams.get("ref") ?? "HEAD";
    try {
      const content = git(bare, ["show", `${ref}:${file}`]);
      send(200, {
        path: file,
        encoding: "base64",
        content: Buffer.from(content).toString("base64"),
      });
    } catch {
      send(404, { message: "Not Found" });
    }
    return true;
  }
  match = /^\/collaborators\/([^/]+)\/permission$/.exec(rest);
  if (method === "GET" && match) {
    const login = decodeURIComponent(match[1]!);
    send(200, collaboratorPermission(shared.state.roles, login));
    return true;
  }
  if (method === "GET" && rest === "/commits") {
    const sha = url.searchParams.get("sha") ?? "HEAD";
    const file = url.searchParams.get("path");
    const out = git(bare, [
      "log",
      "-1",
      "--format=%H",
      sha,
      ...(file ? ["--", file] : []),
    ]).trim();
    send(200, out ? [{ sha: out }] : []);
    return true;
  }
  return false;
}

async function answerLabels(shared: Shared, call: RepoCall): Promise<boolean> {
  const { method, rest, request, send } = call;
  if (method !== "POST" || rest !== "/labels") return false;
  const body = (await readBody(request)) as { name?: string };
  const name = String(body.name ?? "");
  if (shared.state.labels.has(name)) {
    send(422, { message: "Validation Failed" });
    return true;
  }
  shared.state.labels.add(name);
  send(201, { name });
  return true;
}

async function createIssue(shared: Shared, call: RepoCall): Promise<void> {
  const { state } = shared;
  const body = (await readBody(call.request)) as {
    title?: string;
    body?: string;
    labels?: string[];
  };
  const issue: FakeIssue = {
    number: state.issues.length + 1,
    title: String(body.title ?? ""),
    body: String(body.body ?? ""),
    labels: body.labels ?? [],
    state: "open",
    closedBy: null,
    comments: [],
  };
  state.issues.push(issue);
  call.send(201, { number: issue.number, id: shared.nextId++ });
}

async function createComment(
  shared: Shared,
  call: RepoCall,
  issue: FakeIssue,
): Promise<void> {
  const body = (await readBody(call.request)) as { body?: string };
  const comment = {
    id: shared.nextId++,
    body: String(body.body ?? ""),
    user: "co-maintainer[bot]",
  };
  issue.comments.push(comment);
  call.send(201, { id: comment.id });
}

function sendComments(call: RepoCall, issue: FakeIssue): void {
  call.send(
    200,
    issue.comments.map((c) => ({
      id: c.id,
      body: c.body,
      user: { login: c.user },
    })),
  );
}

function sendIssue(call: RepoCall, issue: FakeIssue): void {
  call.send(200, {
    number: issue.number,
    state: issue.state,
    closed_by:
      issue.closedBy === "bot"
        ? { login: "co-maintainer[bot]", type: "Bot" }
        : issue.closedBy === "user"
          ? { login: "maintainer", type: "User" }
          : null,
  });
}

async function updateIssue(
  shared: Shared,
  call: RepoCall,
  issue: FakeIssue,
): Promise<void> {
  if (shared.state.closeDenied)
    return call.send(403, {
      message: "Resource not accessible by integration",
    });
  const body = (await readBody(call.request)) as { state?: string };
  if (body.state === "closed") {
    issue.state = "closed";
    issue.closedBy = "bot";
  }
  call.send(200, { number: issue.number, state: issue.state });
}

/** Issues and their comments. An issue path with a method it does not serve is
 * left to the dispatch. */
async function answerIssues(shared: Shared, call: RepoCall): Promise<boolean> {
  const { method, rest } = call;
  if (method === "POST" && rest === "/issues") {
    await createIssue(shared, call);
    return true;
  }
  const match = /^\/issues\/(\d+)(\/comments)?$/.exec(rest);
  if (!match) return false;
  const issue = shared.state.issues.find((i) => i.number === Number(match[1]));
  if (!issue) {
    call.send(404, { message: "Not Found" });
    return true;
  }
  if (match[2] && method === "POST") await createComment(shared, call, issue);
  else if (match[2] && method === "GET") sendComments(call, issue);
  else if (method === "GET") sendIssue(call, issue);
  else if (method === "PATCH") await updateIssue(shared, call, issue);
  else return false;
  return true;
}

async function createCheckRun(shared: Shared, call: RepoCall): Promise<void> {
  const body = (await readBody(call.request)) as Partial<FakeCheckRun>;
  const run: FakeCheckRun = {
    id: shared.nextId++,
    head_sha: String(body.head_sha ?? ""),
    name: String(body.name ?? ""),
    status: String(body.status ?? "queued"),
    conclusion: (body.conclusion as string | undefined) ?? null,
    output: (body.output as FakeCheckRun["output"]) ?? null,
  };
  shared.state.checkRuns.push(run);
  call.send(201, { id: run.id });
}

async function answerCheckRuns(
  shared: Shared,
  call: RepoCall,
): Promise<boolean> {
  const { method, rest, send } = call;
  if (method === "POST" && rest === "/check-runs") {
    await createCheckRun(shared, call);
    return true;
  }
  const match = /^\/check-runs\/(\d+)$/.exec(rest);
  if (method !== "PATCH" || !match) return false;
  const run = shared.state.checkRuns.find((r) => r.id === Number(match[1]));
  if (!run) {
    send(404, { message: "Not Found" });
    return true;
  }
  const body = (await readBody(call.request)) as Partial<FakeCheckRun>;
  if (body.status) run.status = body.status;
  if (body.conclusion) run.conclusion = body.conclusion;
  if (body.output) run.output = body.output;
  send(200, { id: run.id });
  return true;
}

/** Picks the handler by method and path. The order is the order of matching. */
async function dispatch(shared: Shared, call: Call): Promise<void> {
  if (answerInstallation(shared, call)) return;
  const path = call.url.pathname;
  const repo = shared.opts.repos.find((name) =>
    path.startsWith(`/repos/${name}`),
  );
  if (!repo) return call.send(404, { message: "Not Found" });
  const rest = path.slice(`/repos/${repo}`.length);
  const repoCall: RepoCall = { ...call, repo, rest };
  if (answerCode(shared, repoCall)) return;
  if (await answerLabels(shared, repoCall)) return;
  if (await answerIssues(shared, repoCall)) return;
  if (await answerCheckRuns(shared, repoCall)) return;
  if (call.method === "GET" && rest === "")
    return call.send(200, { full_name: repo, default_branch: "main" });
  call.send(404, { message: "Not Found" });
}

/** Logs the request and answers it. A handler that throws answers 500. */
async function serve(
  shared: Shared,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://fake");
  const method = request.method ?? "GET";
  shared.state.requests.push({ method, path: `${url.pathname}${url.search}` });
  const send = (status: number, body?: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(body === undefined ? "" : JSON.stringify(body));
  };
  try {
    await dispatch(shared, { request, url, method, send });
  } catch (error) {
    send(500, { message: String(error) });
  }
}

export async function startFakeGithub(opts: {
  /** Every repository the installation covers. They all read `bare`. */
  repos: string[];
  bare: string;
  events?: string[];
}): Promise<FakeGithub> {
  const state: FakeGithubState = {
    issues: [],
    labels: new Set(),
    checkRuns: [],
    requests: [],
    events: opts.events ?? ["pull_request", "issue_comment", "push"],
    closeDenied: false,
    roles: new Map(),
  };
  const shared: Shared = { opts, state, nextId: 1000 };
  const server: Server = createServer((request, response) =>
    serve(shared, request, response),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    closeAsUser(number) {
      const issue = state.issues.find((i) => i.number === number);
      if (issue) {
        issue.state = "closed";
        issue.closedBy = "user";
      }
    },
    reopen(number) {
      const issue = state.issues.find((i) => i.number === number);
      if (issue) {
        issue.state = "open";
        issue.closedBy = null;
      }
    },
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
