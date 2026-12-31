/** `buildHistory` on a real simulated world: every commit, pull request,
 * comment and review it makes, in order. Feature flows rely on each of them. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, test } from "node:test";
import type { Sim } from "../flow.ts";
import { createWorld } from "../world.ts";
import { buildHistory, HISTORY_REPO } from "./init_sync.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const worlds: ReturnType<typeof createWorld>[] = [];
// Every world is disposed even when one disposal fails.
after(() => {
  const failures = worlds.flatMap((world) => {
    try {
      world.dispose();
      return [];
    } catch (error) {
      return [error];
    }
  });
  if (failures.length > 0) throw new AggregateError(failures);
});

function built(files?: Record<string, string>) {
  const world = createWorld();
  worlds.push(world);
  const sim = {
    github: world.github,
    repo: world.createRepo.bind(world),
  } as unknown as Sim;
  const history = buildHistory(sim, files);
  const repo = world.github.world.repos.get(HISTORY_REPO)!;
  const git = (args: string[]) => world.git(repo, args).toString();
  const patch = ["--format=%s%n%b", "--patch", "--no-color"];
  const daysOld = (at: string | null) =>
    at === null ? null : Math.round((Date.now() - Date.parse(at)) / DAY_MS);
  const snapshot = {
    main: git(["log", "--reverse", "--topo-order", ...patch, "main"]),
    pulls: [1, 2, 3, 4, 5].map((number) => {
      const pull = world.github.findPull(HISTORY_REPO, number)!;
      return {
        title: pull.title,
        body: pull.body,
        state: pull.state,
        merged: pull.mergedAt !== null,
        ages: [pull.createdAt, pull.updatedAt, pull.closedAt].map(daysOld),
        head: git(["show", ...patch, pull.headSha]),
      };
    }),
    comments: world.github.comments.map(
      ({ createdAt: _c, updatedAt: _u, commitId: _i, ...comment }) => comment,
    ),
    reviews: world.github.reviews.map(
      ({ submittedAt: _s, commitId: _i, ...review }) => review,
    ),
    returned: {
      pulls: Object.entries(history.pulls).map(([name, p]) => [name, p.number]),
      percentComment: history.percentComment.id,
    },
  };
  return { world, history, snapshot };
}

const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

test("the history has the same commits, pull requests, comments and reviews", () => {
  const { world, history, snapshot } = built();
  assert.deepEqual(
    snapshot.pulls.map((p) => [p.title.split(" ")[0], p.state, p.ages[1]]),
    [
      ["Throw", "closed", 10],
      ["Round", "closed", 9],
      ["Export", "closed", 8],
      ["Add", "closed", 7],
      ["Old", "closed", 730],
    ],
  );
  assert.equal(snapshot.comments.length, 9);
  assert.equal(snapshot.reviews.length, 6);
  assert.equal(history.percentComment, world.github.comments[6]);
  assert.equal(history.pulls.old, world.github.findPull(HISTORY_REPO, 5));
  assert.equal(
    digest(snapshot),
    "e17547df792ed9b0205687b6f6509cf70f61e43faa1d4ca3b5799e0c24756942",
  );
});

test("files given by the caller are part of the first commit", () => {
  const { snapshot } = built({ "AGENTS.md": "Keep it small.\n" });
  assert.equal(
    digest(snapshot),
    "3678f87e6211412630dca1b1c8dd3d36d26a4036a357499641b0411b227935b8",
  );
});
