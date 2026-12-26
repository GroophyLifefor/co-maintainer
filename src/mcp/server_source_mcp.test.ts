/** `co-maintainer mcp` picks its source at start: the server remote review
 * uses when one is set up, otherwise the reviews on this computer. Driven over
 * stdio against a fake server. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { savePrCarry, prSubjectId } from "../local/carry_over_store.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";
import { locationEnv } from "../testing/locations.ts";
import { McpClient } from "../tools/mcp_client.ts";
import { mkdirPath, writeTextFile } from "../testing/runtime.ts";
import { MAX_ANSWER_BYTES } from "./server_reviews.ts";

const MAIN = fileURLToPath(new URL("../../main.ts", import.meta.url));
const REPO = "acme/widget";
const TOKEN = "cmr_test";

const SERVER_FINDING = {
  id: "srv1",
  severity: "medium",
  title: "From the server",
  path: "src/b.ts",
  lineFrom: 9,
  lineTo: 10,
  state: "open",
};

const SERVER_REVIEW = {
  headSha: "srvsha",
  round: 2,
  createdAt: "2026-12-20T00:00:00.000Z",
};

type Fake = {
  url: string;
  requests: string[];
  refuse?: { status: number; message: string };
  /** Bytes of JSON whitespace sent before the answer, and whether the
   * Content-Length says so up front. */
  pad?: { bytes: number; declared: boolean };
};

/** Answers the three read endpoints the way `serve` does, or refuses every
 * call when `refuse` is set. */
async function withFakeServer(
  fn: (fake: Fake) => Promise<void>,
): Promise<void> {
  const fake: Fake = { url: "", requests: [] };
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://fake");
    fake.requests.push(`${req.method} ${url.pathname}${url.search}`);
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      return send(res, 401, {
        error: { code: "unauthorized", message: "invalid or missing token" },
      });
    }
    if (fake.pad) {
      const { bytes, declared } = fake.pad;
      const tail = JSON.stringify({ rules: [] });
      res.writeHead(200, {
        "content-type": "application/json",
        ...(declared ? { "content-length": String(bytes + tail.length) } : {}),
      });
      const chunk = " ".repeat(1024 * 1024);
      let left = bytes;
      const pump = () => {
        while (left > 0) {
          const part = chunk.slice(0, Math.min(left, chunk.length));
          left -= part.length;
          if (!res.write(part)) {
            res.once("drain", pump);
            return;
          }
        }
        res.end(tail);
      };
      res.on("error", () => {});
      return pump();
    }
    if (fake.refuse) {
      return send(res, fake.refuse.status, {
        error: { code: "mcp_off", message: fake.refuse.message },
      });
    }
    const head = { schemaVersion: 1, repo: { fullName: REPO } };
    if (url.pathname === "/api/remote/mcp/findings") {
      return send(res, 200, {
        ...head,
        pr: Number(url.searchParams.get("pr")),
        review: SERVER_REVIEW,
        findings: [SERVER_FINDING],
      });
    }
    if (url.pathname === "/api/remote/mcp/findings/gone") {
      return send(res, 404, {
        error: { code: "not_found", message: "finding not found" },
      });
    }
    if (url.pathname === "/api/remote/mcp/findings/shut") {
      return send(res, 200, {
        ...head,
        pr: 7,
        review: SERVER_REVIEW,
        finding: {
          ...SERVER_FINDING,
          id: "shut",
          state: "closed",
          body: "Dismissed",
          suggestion: null,
          references: [],
        },
      });
    }
    if (url.pathname === "/api/remote/mcp/findings/srv1") {
      return send(res, 200, {
        ...head,
        pr: 7,
        review: SERVER_REVIEW,
        finding: {
          ...SERVER_FINDING,
          body: "Server body",
          suggestion: null,
          references: [],
        },
      });
    }
    if (url.pathname === "/api/remote/mcp/rules") {
      return send(res, 200, {
        ...head,
        guideBuiltAt: null,
        rules: [
          {
            id: "S1",
            file: "PR_REVIEW_GUIDE.md",
            text: "Server rule",
            sources: [],
          },
        ],
        // Every field `serve` sends, the ones the local source has not too.
        settings: {
          reviewScope: "all",
          reviewBlocking: "model",
          reviewEvent: "auto",
          reviewPolicy: null,
          simpleSwitches: true,
          reviewSystemPrompt: "Server prompt",
        },
      });
    }
    return send(res, 404, {
      error: { code: "not_found", message: "no route" },
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await fn(fake);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/** A review of pull request 7 saved on this computer, and the config. */
async function withMcp(
  options: { host?: string; args?: string[]; guides?: boolean },
  fn: (client: McpClient) => Promise<void>,
): Promise<void> {
  await withIsolatedHome(async (root) => {
    await savePrCarry({
      files: [],
      visiblePaths: [],
      guideBuiltAt: null,
      subjectId: prSubjectId(REPO, 7),
      findings: [
        {
          id: "loc1",
          path: "src/a.ts",
          lineFrom: 3,
          lineTo: 3,
          title: "From this computer",
          bodyMd: "Local body",
          anchorText: null,
          severity: "high",
          firstSeenReviewId: null,
        },
      ],
      headSha: "localsha",
    });
    if (options.guides) {
      const guides = `${root}/repos/${REPO}`;
      await mkdirPath(guides, { recursive: true });
      await writeTextFile(
        `${guides}/PR_REVIEW_GUIDE.md`,
        "- Local rule [R1]\n",
      );
      await writeTextFile(
        `${guides}/RULES.json`,
        JSON.stringify({
          schemaVersion: 1,
          builtAt: "2026-12-01T00:00:00.000Z",
          rules: {
            R1: { file: "PR_REVIEW_GUIDE.md", text: "Local rule", sources: [] },
          },
        }),
      );
    }
    await writeTextFile(
      `${root}/config.json`,
      JSON.stringify(
        options.host ? { remoteHost: options.host, remoteToken: TOKEN } : {},
      ),
    );
    const { client } = await McpClient.start({
      command: process.execPath,
      args: [MAIN, "mcp", ...(options.args ?? [])],
      env: {
        ...locationEnv(root),
        CM_CONFIG_PATH: `${root}/config.json`,
        CM_APP_DB: `${root}/app.db`,
        CM_REPOS_DIR: `${root}/repos`,
      },
      tools: [],
    });
    try {
      await fn(client);
    } finally {
      await client.stop();
    }
  });
}

async function call(client: McpClient, name: string, args: unknown) {
  const result = await client.call(name, args, 10_000);
  assert.equal(result.isError, false, result.text);
  return JSON.parse(result.text);
}

test("with a server set up, the three tools answer with the server's data", async () => {
  await withFakeServer(async (fake) => {
    await withMcp({ host: fake.url }, async (client) => {
      const list = await call(client, "list_findings", { repo: REPO, pr: 7 });
      assert.equal(list.review.headSha, "srvsha");
      assert.deepEqual(list.findings, [SERVER_FINDING]);
      const one = await call(client, "get_finding", {
        repo: REPO,
        pr: 7,
        id: "srv1",
      });
      assert.equal(one.finding.body, "Server body");
      const rules = await call(client, "get_repo_rules", { repo: REPO });
      assert.equal(rules.rules[0].id, "S1");
      assert.deepEqual(fake.requests, [
        "GET /api/remote/mcp/findings?repo=acme%2Fwidget&pr=7",
        "GET /api/remote/mcp/findings/srv1?repo=acme%2Fwidget",
        "GET /api/remote/mcp/rules?repo=acme%2Fwidget",
      ]);
    });
  });
});

/** Every key path of a value, arrays read through their first item, so two
 * answers compare by shape and not by data. */
function shape(value: unknown, prefix = ""): string[] {
  if (Array.isArray(value)) return shape(value[0], `${prefix}[]`);
  if (typeof value !== "object" || value === null) return [prefix];
  return Object.entries(value as object)
    .flatMap(([key, item]) => [
      `${prefix}.${key}`,
      ...shape(item, `${prefix}.${key}`).filter(
        (path) => path !== `${prefix}.${key}`,
      ),
    ])
    .sort();
}

const SHAPED_CALLS = [
  ["list_findings", { repo: REPO, pr: 7 }],
  ["get_finding", { repo: REPO, pr: 7, id: "srv1" }],
  ["get_repo_rules", { repo: REPO }],
] as const;

test("the three tools answer with the same fields from both sources", async () => {
  const fromServer: unknown[] = [];
  await withFakeServer(async (fake) => {
    await withMcp({ host: fake.url }, async (client) => {
      for (const [name, args] of SHAPED_CALLS) {
        fromServer.push(await call(client, name, args));
      }
    });
  });
  await withMcp({ guides: true }, async (client) => {
    for (const [index, [name, args]] of SHAPED_CALLS.entries()) {
      const fromLocal = await call(
        client,
        name,
        name === "get_finding" ? { ...args, id: "loc1" } : args,
      );
      assert.deepEqual(shape(fromLocal), shape(fromServer[index]), name);
    }
  });
});

test("on the server source get_finding answers an open finding only, as the local source does", async () => {
  await withFakeServer(async (fake) => {
    await withMcp({ host: fake.url }, async (client) => {
      for (const id of ["shut", "gone"]) {
        const result = await client.call(
          "get_finding",
          { repo: REPO, pr: 7, id },
          10_000,
        );
        assert.equal(result.isError, true, result.text);
        assert.match(
          result.text,
          new RegExp(`No open finding ${id} in this review`),
        );
        assert.doesNotMatch(result.text, /Dismissed/);
      }
    });
  });
  await withMcp({}, async (client) => {
    const result = await client.call(
      "get_finding",
      { repo: REPO, pr: 7, id: "shut" },
      10_000,
    );
    assert.equal(result.isError, true);
    assert.match(result.text, /No open finding shut in this review/);
  });
});

test("without a server the tools answer from this computer", async () => {
  await withMcp({}, async (client) => {
    const list = await call(client, "list_findings", { repo: REPO, pr: 7 });
    assert.equal(list.review.headSha, "localsha");
    assert.equal(list.findings[0].id, "loc1");
  });
});

test("--local reads this computer even with a server set up", async () => {
  await withFakeServer(async (fake) => {
    await withMcp({ host: fake.url, args: ["--local"] }, async (client) => {
      const list = await call(client, "list_findings", { repo: REPO, pr: 7 });
      assert.equal(list.findings[0].id, "loc1");
      const one = await call(client, "get_finding", {
        repo: REPO,
        pr: 7,
        id: "loc1",
      });
      assert.equal(one.finding.body, "Local body");
    });
    assert.deepEqual(fake.requests, []);
  });
});

test("a refusal from the server is an MCP error with its message, and no local data comes back", async () => {
  await withFakeServer(async (fake) => {
    fake.refuse = {
      status: 403,
      message: "This token does not have the mcp:read permission.",
    };
    await withMcp({ host: fake.url }, async (client) => {
      for (const [name, args] of [
        ["list_findings", { repo: REPO, pr: 7 }],
        ["get_finding", { repo: REPO, pr: 7, id: "loc1" }],
        ["get_repo_rules", { repo: REPO }],
      ] as const) {
        const result = await client.call(name, args, 10_000);
        assert.equal(result.isError, true, result.text);
        assert.match(result.text, /does not have the mcp:read permission/);
        assert.doesNotMatch(
          result.text,
          /loc1|Local body|localsha|From this computer/,
        );
      }
      fake.refuse = {
        status: 403,
        message: "co-maintainer MCP is turned off on this server.",
      };
      const off = await client.call(
        "list_findings",
        { repo: REPO, pr: 7 },
        10_000,
      );
      assert.equal(off.isError, true);
      assert.match(off.text, /turned off on this server/);
    });
  });
});

test("a branch is refused on the server source, with the way to read it locally", async () => {
  await withFakeServer(async (fake) => {
    await withMcp({ host: fake.url }, async (client) => {
      const result = await client.call(
        "list_findings",
        { repo: REPO, branch: "feature" },
        10_000,
      );
      assert.equal(result.isError, true);
      assert.match(result.text, /--local/);
      assert.deepEqual(fake.requests, []);
    });
  });
});

test("an answer larger than the cap is an MCP error and is not read, with or without a Content-Length", async () => {
  await withFakeServer(async (fake) => {
    await withMcp({ host: fake.url }, async (client) => {
      for (const declared of [true, false]) {
        fake.pad = { bytes: MAX_ANSWER_BYTES + 1, declared };
        const result = await client.call(
          "get_repo_rules",
          { repo: REPO },
          20_000,
        );
        assert.equal(result.isError, true, result.text);
        assert.match(result.text, /larger than 8 MiB/);
      }
      fake.pad = { bytes: 1024, declared: false };
      const small = await call(client, "get_repo_rules", { repo: REPO });
      assert.deepEqual(small.rules, []);
    });
  });
});
