import type { Json, Options } from "../types.ts";

/** Who wrote a comment or review, as GitHub says it. */
export type CommentAuthor = {
  login: string;
  /** `author_association`, upper case. */
  association: string;
};

export type PullRequest = {
  number: number;
  title: string;
  body: string;
  state: string;
  merged: boolean;
  /** When the pull request was merged, from the listing. Missing on an
   * unmerged pull request and on rows cached before the field existed. */
  mergedAt?: string;
  updatedAt: string;
  headSha: string;
  labels: string[];
  additions: number;
  deletions: number;
  comments: string[];
  /** Inline review comments (`pulls/{n}/comments`), as `path:line body`. These
   * carry most of the substantive review feedback, and the reviewer never sees
   * them otherwise. */
  reviewComments: string[];
  reviews: string[];
  /** The GitHub link of each entry in `comments`, `reviewComments` and
   * `reviews`, at the same index. Missing on rows cached before links were
   * kept, and an entry is empty when GitHub gave no link. Never sent to a
   * model: a fact names the numbered comment and code looks the link up. */
  commentUrls?: string[];
  reviewCommentUrls?: string[];
  reviewUrls?: string[];
  /** The author of each entry in `comments`, `reviewComments` and `reviews`,
   * at the same index. Missing on rows cached before authors were kept, and
   * such a row is read again. */
  commentAuthors?: CommentAuthor[];
  reviewCommentAuthors?: CommentAuthor[];
  reviewAuthors?: CommentAuthor[];
  /** Set once reviews have been read. Missing means an older checkpoint
   * never stored the review state. */
  changesRequested?: boolean;
  changedFiles: string[];
  diff: string;
};

export type Source = {
  repo: Json;
  tree: string[];
  treeSha: Record<string, string>;
  files: Record<string, string>;
  /** The agent instruction files `--agent-instructions` matched, read in
   * full and kept apart from `files` so the codebase extraction does not read
   * them a second time. Missing on states written before the field existed. */
  instructionFiles?: Record<string, string>;
  /** GitHub cut the file list off and part of it could not be read, so `tree`
   * is not the whole repository. */
  treePartial?: boolean;
  /** Pull requests selected for facts and the skill. Every decided pull
   * request, including ones left out of the skill, is kept per pull request in
   * cache.db, so a `changesRequested: false` result is not downloaded again. */
  pullRequests: PullRequest[];
  commits: Json[];
};

export type Fact = {
  id: string;
  sectionKey: string;
  claim: string;
  evidence: string[];
  weight: number;
  scope: "current" | "repeated-history" | "historical-example";
  confidence: "high" | "medium" | "low";
  status: "active" | "contradicted" | "stale";
  /** Where the fact was mined from. A fact read out of a single pull request
   * describes that request, not the repository, so it may not become a
   * repository-wide rule. Missing means `repository`, which
   * keeps facts written before this field existed. */
  origin?: "repository" | "pull-request";
  /** Review findings only (`sectionKey === "review"`): the free-form area the
   * finding belongs to, so the guide can group findings into passes without a
   * fixed taxonomy. */
  class?: string;
  /** A repository-relative path or `path:line` the finding is about, when the
   * review named one. Kept because it is the difference between a concrete
   * rule and generic advice. */
  location?: string;
  /** Review findings only: why the finding matters here, in one or two
   * sentences of the review's own reasoning (never a verbatim quote). */
  impact?: string;
  /** Review findings only: what to change or verify. */
  action?: string;
  /** Review findings only: the diff surface that should trigger this rule: a
   * path, a glob, or a symbol. The guide turns these into the "when X changes,
   * also do Y" obligations listed under a pass's exit check, so a reviewer that
   * only sees a diff can still apply the rule. */
  trigger?: string;
  /** Review findings only: the GitHub link of each comment or review the
   * finding came from, with its pull request. The model names a numbered
   * comment, code turns it into this link. Missing when the finding came from
   * the body or the diff, or from a pull request cached before links were
   * kept. */
  links?: { pr: number; url: string }[];
};

export type State = {
  version: 1;
  repo: string;
  options: Omit<Options, "command" | "aiToken" | "githubPat">;
  source: Source;
  facts: Fact[];
  sectionHashes: Record<string, string>;
  /** For editing the review guide on the next sync: the findings it was
   * written from, by key, and the edits since its last full rewrite. */
  guide?: { findings: string[]; edits: number };
  scanDone: { pullRequests: number; commits: number; updatedAt: string };
  updatedAt: string;
};
