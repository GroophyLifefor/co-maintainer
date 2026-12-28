import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cacheablePullRequest,
  learnablePullRequest,
} from "./comment_authors.ts";
import type { PullRequest } from "../knowledge/types.ts";

test("the cache keeps no outside text and no comment past the limit", () => {
  const outside = { login: "passer-by", association: "NONE" };
  const member = { login: "team-member", association: "MEMBER" };
  const pr = {
    comments: ["outside", "first", "second", "third"],
    commentUrls: ["u0", "u1", "u2", "u3"],
    commentAuthors: [outside, member, member, member],
    reviewComments: [],
    reviewCommentAuthors: [],
    reviews: [],
    reviewAuthors: [],
  } as unknown as PullRequest;

  const cached = cacheablePullRequest(pr, undefined, 2);
  assert.deepEqual(cached.comments, ["", "first", "second"]);
  assert.deepEqual(cached.commentUrls, ["", "u1", "u2"]);

  // Read back from the cache, the count and the entries are the same.
  const learnable = learnablePullRequest(cached, undefined, 2);
  assert.deepEqual(learnable.pr.comments, ["first", "second"]);
  assert.equal(learnable.leftOut, 1);
});
