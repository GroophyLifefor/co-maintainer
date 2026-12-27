/** JSON columns (permissions, events, args, settings) are stored as their
 * raw text. The table module that owns each one decides whether callers
 * see the string or a parsed object. */

export type InstallationRow = {
  id: number;
  account_login: string;
  account_type: string;
  permissions: string;
  events: string;
  created_at: string;
  suspended_at: string | null;
  removed_at: string | null;
};

export type RepoRow = {
  full_name: string;
  installation_id: number | null;
  active: number;
  auto_review: number;
  review_scope: string;
  skip_drafts: number;
  skip_bots: number;
  knowledge_built_at: string | null;
  knowledge_base_sha: string | null;
  settings: string;
  created_at: string;
  use_codegraph: number;
  /** JSON: `"legacy"`, a template name, or a policy object. `null` takes the
   * server default. */
  review_policy_json: string | null;
  /** `'cli'` when a CLI init built it, NULL when added from the dashboard.
   * Optional so a row built by hand (a test fixture) need not name it. */
  added_from?: string | null;
  /** Commit watch: 1 opens an issue for each P0/P1 finding. Optional so a
   * hand-built fixture need not name it. Missing means on. */
  watch_open_issues?: number;
  /** Commit watch: `queue` reviews pushes in a row one by one,
   * `cancel-and-merge` folds a waiting or running review into the next. */
  watch_push_mode?: string;
  /** Written when the repository is set up or synced. Optional so a
   * hand-built fixture need not name it. */
  default_branch?: string | null;
  /** When GitHub removed it from the App's installation, set only while it
   * is off for that reason. */
  removed_by_github_at?: string | null;
  /** When it was added back to the installation, until it is resumed. */
  returned_at?: string | null;
};

export type JobRow = {
  id: string;
  type: string;
  repo: string;
  pr_number: number | null;
  status: string;
  args: string;
  delivery_id: string | null;
  queue_key: string | null;
  attempt: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  error: string | null;
  superseded_by: string | null;
  cancel_reason: string | null;
  /** When someone dismissed this failure on the Activity page. Optional so a
   * hand-built fixture need not name it. */
  seen_at?: string | null;
  /** The review that later succeeded on the same pull request. */
  resolved_by?: string | null;
};

export type JobLogRow = {
  job_id: string;
  seq: number;
  at: string;
  level: string;
  message: string;
};

export type ReviewRow = {
  id: string;
  kind: string;
  subject_id: string | null;
  repo: string;
  pr_number: number | null;
  branch: string | null;
  token_id: string | null;
  token_name: string | null;
  job_id: string;
  head_sha: string | null;
  base_sha: string | null;
  scope: string;
  model: string;
  findings_count: number;
  open_count: number;
  closed_count: number;
  tokens_in: number;
  tokens_out: number;
  cost: number | null;
  /** `null` on a row written by 0.5.0 after this column was added. */
  cost_status: "known" | "unknown" | null;
  cost_note: string | null;
  billed_to: "server" | "byok" | null;
  duration_ms: number | null;
  posted_review_id: string | null;
  status: string;
  created_at: string;
  round: number;
  trigger: string | null;
  check_run_id: string | null;
  posted_fallback: number;
  guide_built_at: string | null;
  codegraph: string | null;
  /** The pull request issue comment a failed review left, so a retry edits it
   * in place instead of posting a second note. */
  note_comment_id: string | null;
  /** Files the model never received. Optional so a hand-built fixture need
   * not name it. */
  missing_files?: number | null;
  /** When someone dismissed this failure on the Activity page. Optional so a
   * hand-built fixture need not name it. */
  seen_at?: string | null;
  /** The review that later succeeded on the same pull request. */
  resolved_by?: string | null;
};

export type FindingRow = {
  id: string;
  review_id: string;
  severity: string;
  path: string | null;
  line_from: number | null;
  line_to: number | null;
  title: string;
  body_md: string;
  posted_comment_id: string | null;
  thread_comment_id: string | null;
  first_seen_review_id: string | null;
  anchor_text: string | null;
  state: string;
  carried_from_finding_id: string | null;
  close_reason: string | null;
  /** JSON array of `ResolvedReference`, `[]` for rows before references. */
  references_json: string;
};

export type SubjectRow = {
  id: string;
  kind: string;
  repo: string;
  pr_number: number | null;
  branch: string | null;
  token_id: string | null;
  created_at: string;
  updated_at: string;
  /** Set while `/co-maintainer skip-this-pr` keeps this pull request's
   * reviews off. */
  reviews_off_at?: string | null;
  reviews_off_by?: string | null;
  /** What no round has covered yet, as JSON (`src/review/coverage_gaps.ts`).
   * NULL reads as empty. */
  coverage_gaps_json?: string | null;
};

export type SubjectRevisionRow = {
  subject_id: string;
  review_id: string;
  files_json: string;
  visible_paths_json: string;
  guide_built_at: string | null;
  created_at: string;
  /** The companions the review read, as JSON `[{ repo, branch, hash }]`.
   * NULL without companions, and for a row saved before they existed. */
  companions_json?: string | null;
};

export type ReplyRequestRow = {
  id: string;
  repo: string;
  pr_number: number;
  source_kind: string;
  source_comment_id: string;
  target_comment_id: string | null;
  source_body: string;
  source_author: string | null;
  source_path: string | null;
  source_line: number | null;
  source_commit_id: string | null;
  /** 1 when the author may close the finding this reply answers. */
  may_close: number;
  status: string;
  answer_md: string | null;
  posted_comment_id: string | null;
  job_id: string | null;
  error: string | null;
  attempts: number;
  created_at: string;
  updated_at: string;
};

export type DeliveryRow = {
  delivery_id: string;
  event: string;
  action: string | null;
  repo: string | null;
  pr_number: number | null;
  received_at: string;
  outcome: string;
  reason: string | null;
};

export type SessionRow = {
  token_hash: string;
  username: string;
  created_at: string;
  expires_at: string;
  last_seen_at: string;
};

export type DriftRow = {
  repo: string;
  as_of: string;
  prs_since: number;
  prs_updated: number;
  commits_since: number;
  files_changed: number;
};

export type RemoteTokenRow = {
  id: string;
  name: string;
  token_hash: string;
  active: number;
  created_at: string;
  last_used_at: string | null;
  /** 1 when the token has `mcp:read`. */
  mcp_read: number;
};

export type RemoteReviewInputRow = {
  job_id: string;
  revision_json: string;
  capabilities_json: string;
  request_id: string;
  token_id: string;
  created_at: string;
  /** `'byok'` when the client's own key paid for the review, `'server'`
   * otherwise. A null (pre-0.5.1 row) is treated as `'server'`. */
  billed_to?: string | null;
  /** The client's one-run review instructions, kept so a retry reuses them. */
  system_prompt_add?: string | null;
  system_prompt_override?: string | null;
};
