/** An App review posts each finding on the file the model named: inline when
 * the file is in the diff, in the summary with its path when it is not. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { finding } from "./fake_ai.ts";
import { defineFlow, type Printer, runFlow, type Sim } from "./flow.ts";
import { APP_REPO, serveRepo, writesIn } from "./flows/app.ts";
import { INIT_AI } from "./flows/init.ts";

const quiet: Printer = { step() {}, check() {}, score() {} };

type Comment = { path: string; line: number; body: string };
type Review = { body: string; comments: Comment[] };

/** Opens a pull request that adds `files`, lets the model answer with
 * `findings`, and returns the one review posted on GitHub. */
async function reviewOf(
  files: Record<string, string>,
  findings: unknown[],
): Promise<Review> {
  const reviews: Review[] = [];
  const opened = "open the pull request";
  const result = await runFlow(
    defineFlow({
      name: "finding-paths",
      description: "findings stay on the file the model named",
      ai: [
        ...INIT_AI,
        {
          name: "review",
          job: "review_pull_request",
          prompt: /[\s\S]*/,
          reply: { findings },
        },
      ],
      steps: [
        { name: "serve", run: async (sim: Sim) => void (await serveRepo(sim)) },
        {
          name: opened,
          async run(sim: Sim) {
            const pull = sim.github.openPull(APP_REPO, {
              title: "Add files",
              files,
            });
            await sim.server.deliver(
              "pull_request",
              sim.server.payloads.pullRequest(pull, "opened"),
            );
            await sim.server.runJobs();
            for (const write of writesIn(sim, opened)) {
              if (write.method === "POST" && write.path.endsWith("/reviews")) {
                reviews.push(write.body as Review);
              }
            }
          },
        },
      ],
      checks: () => [],
    }),
    {
      mode: "fake",
      provider: "openrouter",
      lowModel: "simulate/low",
      highModel: "simulate/high",
      origin: performance.now(),
    },
    quiet,
  );
  assert.deepEqual(
    result.steps.filter((step) => !step.ok),
    [],
  );
  assert.equal(reviews.length, 1, "one review is posted");
  return reviews[0]!;
}

const placed = (review: Review) =>
  review.comments
    .map((comment) => `${comment.path}:${comment.line}`)
    .sort((a, b) => a.localeCompare(b));

const DOCKERFILE = `FROM node:24
COPY . .
RUN npm install
CMD ["node", "main.js"]
`;

const PAGE = `export default function Page() {
  const id = "1";
  return <main>{id}</main>;
}
`;

test("findings on Dockerfile and app/[id]/page.tsx are inline on their file and line", async () => {
  const review = await reviewOf(
    { Dockerfile: DOCKERFILE, "app/[id]/page.tsx": PAGE },
    [
      finding({
        path: "Dockerfile",
        line: 3,
        title: "The install ignores the lockfile",
      }),
      finding({
        path: "app/[id]/page.tsx",
        line: 2,
        title: "The id is hard coded",
      }),
    ],
  );
  assert.deepEqual(
    placed(review),
    ["Dockerfile:3", "app/[id]/page.tsx:2"].sort((a, b) => a.localeCompare(b)),
  );
  const on = (path: string) =>
    review.comments.find((comment) => comment.path === path)!.body;
  assert.match(on("Dockerfile"), /ignores the lockfile/);
  assert.match(on("app/[id]/page.tsx"), /hard coded/);
});

// The diff holds files whose names are the tail of the paths the model gives,
// so a cut path would land on one of them.
for (const { path, inDiff } of [
  { path: "app/[slug]/page.tsx", inDiff: "page.tsx" },
  { path: "packages/@scope/index.ts", inDiff: "index.ts" },
  { path: "docker/Dockerfile", inDiff: "Dockerfile" },
]) {
  test(`a finding on ${path}, not in the diff, stays in the summary and off ${inDiff}`, async () => {
    const review = await reviewOf({ [inDiff]: PAGE }, [
      finding({ path, line: 2, title: "The id is hard coded" }),
    ]);
    assert.deepEqual(placed(review), []);
    assert.ok(
      review.body.includes(path),
      `the summary names ${path}:\n${review.body}`,
    );
    assert.match(review.body, /The id is hard coded/);
  });
}
