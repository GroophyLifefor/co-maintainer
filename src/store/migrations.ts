/** Numbered, forward-only migrations. Each entry is a
 * list of individual statements (not one multi-statement blob) run in a
 * transaction, `PRAGMA user_version` tracks how many have applied. Never
 * edit an already-released migration, add a new one instead. */
export const migrations: string[][] = [
  // 1: initial schema
  [
    `CREATE TABLE installations (
      id INTEGER PRIMARY KEY,
      account_login TEXT NOT NULL,
      account_type TEXT NOT NULL,
      permissions TEXT NOT NULL DEFAULT '{}',
      events TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      suspended_at TEXT,
      removed_at TEXT
    )`,
    `CREATE TABLE repos (
      full_name TEXT PRIMARY KEY,
      installation_id INTEGER,
      active INTEGER NOT NULL DEFAULT 0,
      auto_review INTEGER NOT NULL DEFAULT 0,
      review_scope TEXT NOT NULL DEFAULT 'whole-pr',
      skip_drafts INTEGER NOT NULL DEFAULT 1,
      skip_bots INTEGER NOT NULL DEFAULT 1,
      knowledge_built_at TEXT,
      knowledge_base_sha TEXT,
      settings TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE jobs (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      repo TEXT NOT NULL,
      pr_number INTEGER,
      status TEXT NOT NULL,
      args TEXT NOT NULL DEFAULT '{}',
      delivery_id TEXT,
      attempt INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      error TEXT,
      superseded_by TEXT
    )`,
    `CREATE INDEX idx_jobs_status_created ON jobs(status, created_at)`,
    `CREATE UNIQUE INDEX idx_jobs_one_queued_per_pr
      ON jobs(repo, pr_number) WHERE status = 'queued'`,
    `CREATE TABLE job_logs (
      job_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      at TEXT NOT NULL,
      level TEXT NOT NULL,
      message TEXT NOT NULL,
      PRIMARY KEY (job_id, seq)
    )`,
    `CREATE TABLE reviews (
      id TEXT PRIMARY KEY,
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      job_id TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      base_sha TEXT NOT NULL,
      scope TEXT NOT NULL,
      model TEXT NOT NULL,
      findings_count INTEGER NOT NULL DEFAULT 0,
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0,
      cost REAL,
      duration_ms INTEGER,
      posted_review_id TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      round INTEGER NOT NULL DEFAULT 1,
      "trigger" TEXT,
      check_run_id TEXT
    )`,
    `CREATE INDEX idx_reviews_repo_pr ON reviews(repo, pr_number)`,
    `CREATE TABLE findings (
      id TEXT PRIMARY KEY,
      review_id TEXT NOT NULL,
      severity TEXT NOT NULL,
      path TEXT,
      line_from INTEGER,
      line_to INTEGER,
      title TEXT NOT NULL,
      body_md TEXT NOT NULL,
      posted_comment_id TEXT,
      thread_comment_id TEXT,
      first_seen_review_id TEXT
    )`,
    `CREATE INDEX idx_findings_review ON findings(review_id)`,
    `CREATE TABLE deliveries (
      delivery_id TEXT PRIMARY KEY,
      event TEXT NOT NULL,
      action TEXT,
      repo TEXT,
      pr_number INTEGER,
      received_at TEXT NOT NULL,
      outcome TEXT NOT NULL,
      reason TEXT
    )`,
    `CREATE INDEX idx_deliveries_repo ON deliveries(repo, received_at)`,
    `CREATE TABLE sessions (
      token_hash TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    )`,
    `CREATE TABLE drift (
      repo TEXT PRIMARY KEY,
      as_of TEXT NOT NULL,
      prs_since INTEGER NOT NULL,
      commits_since INTEGER NOT NULL,
      files_changed INTEGER NOT NULL
    )`,
  ],
  // 2: P7 records when a review fell back to an issue comment
  [`ALTER TABLE reviews ADD COLUMN posted_fallback INTEGER NOT NULL DEFAULT 0`],
  // 3: durable conversation replies and purpose-specific queued jobs
  [
    `ALTER TABLE jobs ADD COLUMN queue_key TEXT`,
    `UPDATE jobs SET queue_key = 'review:' || repo || ':' || pr_number
     WHERE type = 'review' AND status = 'queued' AND pr_number IS NOT NULL`,
    `DROP INDEX idx_jobs_one_queued_per_pr`,
    `CREATE UNIQUE INDEX idx_jobs_one_queued_key
     ON jobs(queue_key) WHERE status = 'queued' AND queue_key IS NOT NULL`,
    `CREATE UNIQUE INDEX idx_jobs_one_legacy_review_per_pr
     ON jobs(repo, pr_number)
     WHERE status = 'queued' AND type = 'review' AND queue_key IS NULL`,
    `CREATE TABLE reply_requests (
      id TEXT PRIMARY KEY,
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      source_kind TEXT NOT NULL,
      source_comment_id TEXT NOT NULL,
      target_comment_id TEXT,
      source_body TEXT NOT NULL,
      source_author TEXT,
      source_path TEXT,
      source_line INTEGER,
      source_commit_id TEXT,
      status TEXT NOT NULL,
      answer_md TEXT,
      posted_comment_id TEXT,
      job_id TEXT,
      error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(repo, source_kind, source_comment_id)
    )`,
    `CREATE INDEX idx_reply_requests_status
     ON reply_requests(status, created_at)`,
  ],
  // 4: drift separates pull requests opened since the build from older
  // ones that were merely touched again
  [`ALTER TABLE drift ADD COLUMN prs_updated INTEGER NOT NULL DEFAULT 0`],
  // 5: codegraph tools are an opt-in cost per repo, off until asked for
  [`ALTER TABLE repos ADD COLUMN use_codegraph INTEGER NOT NULL DEFAULT 0`],
  // 6: why a job was canceled (dashboard, superseded, remote abort, …)
  [`ALTER TABLE jobs ADD COLUMN cancel_reason TEXT`],
  // 7: subjects, carry-over fields, reviews table rebuild for nullable PR keys
  [
    `CREATE TABLE reviews_new (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'pr',
      subject_id TEXT,
      repo TEXT NOT NULL,
      pr_number INTEGER,
      branch TEXT,
      token_id TEXT,
      token_name TEXT,
      job_id TEXT NOT NULL,
      head_sha TEXT,
      base_sha TEXT,
      scope TEXT NOT NULL,
      model TEXT NOT NULL,
      findings_count INTEGER NOT NULL DEFAULT 0,
      open_count INTEGER NOT NULL DEFAULT 0,
      closed_count INTEGER NOT NULL DEFAULT 0,
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0,
      cost REAL,
      duration_ms INTEGER,
      posted_review_id TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      round INTEGER NOT NULL DEFAULT 1,
      "trigger" TEXT,
      check_run_id TEXT,
      posted_fallback INTEGER NOT NULL DEFAULT 0,
      guide_built_at TEXT,
      codegraph TEXT
    )`,
    `INSERT INTO reviews_new
      (id, kind, repo, pr_number, job_id, head_sha, base_sha, scope, model,
       findings_count, tokens_in, tokens_out, cost, duration_ms, posted_review_id,
       status, created_at, round, "trigger", check_run_id, posted_fallback)
     SELECT id, 'pr', repo, pr_number, job_id, head_sha, base_sha, scope, model,
       findings_count, tokens_in, tokens_out, cost, duration_ms, posted_review_id,
       status, created_at, round, "trigger", check_run_id, posted_fallback
     FROM reviews`,
    `DROP TABLE reviews`,
    `ALTER TABLE reviews_new RENAME TO reviews`,
    `CREATE INDEX idx_reviews_repo_pr ON reviews(repo, pr_number)`,
    `CREATE INDEX idx_reviews_subject ON reviews(subject_id, created_at)`,
    `CREATE INDEX idx_reviews_token ON reviews(token_id, created_at)`,
    `ALTER TABLE findings ADD COLUMN anchor_text TEXT`,
    `ALTER TABLE findings ADD COLUMN state TEXT NOT NULL DEFAULT 'new'`,
    `ALTER TABLE findings ADD COLUMN carried_from_finding_id TEXT`,
    `ALTER TABLE findings ADD COLUMN close_reason TEXT`,
    `UPDATE findings SET state = 'open' WHERE first_seen_review_id IS NOT NULL`,
    `CREATE TABLE subjects (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      repo TEXT NOT NULL,
      pr_number INTEGER,
      branch TEXT,
      token_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX idx_subjects_pr ON subjects(repo, pr_number) WHERE kind = 'pr'`,
    `CREATE UNIQUE INDEX idx_subjects_remote ON subjects(repo, branch, token_id) WHERE kind = 'remote'`,
    `CREATE TABLE subject_revisions (
      subject_id TEXT PRIMARY KEY,
      review_id TEXT NOT NULL,
      files_json TEXT NOT NULL,
      visible_paths_json TEXT NOT NULL,
      guide_built_at TEXT,
      created_at TEXT NOT NULL
    )`,
  ],
  // 8: remote review bearer tokens and large submit payloads
  [
    `CREATE TABLE remote_tokens (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      last_used_at TEXT
    )`,
    `CREATE UNIQUE INDEX idx_remote_tokens_name ON remote_tokens(name)`,
    `CREATE TABLE remote_review_inputs (
      job_id TEXT PRIMARY KEY,
      revision_json TEXT NOT NULL,
      capabilities_json TEXT NOT NULL,
      request_id TEXT NOT NULL,
      token_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX idx_remote_inputs_request
     ON remote_review_inputs(token_id, request_id)`,
  ],
  // 9: a missing cost is unknown, not zero. Older rows are filled in place
  [
    `ALTER TABLE reviews ADD COLUMN cost_status TEXT`,
    `ALTER TABLE reviews ADD COLUMN cost_note TEXT`,
    `ALTER TABLE reviews ADD COLUMN billed_to TEXT`,
    `UPDATE reviews SET cost_status = 'known' WHERE cost IS NOT NULL`,
    `UPDATE reviews SET cost_status = 'unknown', cost_note = 'recorded_before_0_5_1'
     WHERE cost IS NULL`,
    `UPDATE reviews SET billed_to = 'server'`,
  ],
  // 10: BYOK: persist only whether a review used a client key, never the key
  [`ALTER TABLE remote_review_inputs ADD COLUMN billed_to TEXT`],
  // 11: a per repository review policy. Existing repositories are
  // pinned to the policy their three old switches amount to, so they keep
  // behaving exactly as before and the switches keep working. A new repository
  // starts empty and takes the server default.
  [
    `ALTER TABLE repos ADD COLUMN review_policy_json TEXT`,
    `UPDATE repos SET review_policy_json = '"legacy"'`,
  ],
  // 12: a remote client's one-run review instructions travel with the job so
  // a retry keeps them. The per-repo prompt stays in config.json and is read
  // on the server where the review runs.
  [
    `ALTER TABLE remote_review_inputs ADD COLUMN system_prompt_add TEXT`,
    `ALTER TABLE remote_review_inputs ADD COLUMN system_prompt_override TEXT`,
  ],
  // 13: the one issue comment a failed review leaves on the pull request,
  // kept so a retry edits that same note instead of opening a second one.
  [`ALTER TABLE reviews ADD COLUMN note_comment_id TEXT`],
  // 14: where a repository came from. `'cli'` for one a CLI init built
  // (registered by init itself, or found on disk by serve after an upgrade),
  // NULL for one added from the dashboard.
  [`ALTER TABLE repos ADD COLUMN added_from TEXT`],
  // 15: commit watch: pushes to the default branch, the issues opened for
  // their P0/P1 findings, and the maintainer notes left on those issues.
  [
    `ALTER TABLE repos ADD COLUMN watch_open_issues INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE repos ADD COLUMN watch_push_mode TEXT NOT NULL DEFAULT 'queue'`,
    `CREATE TABLE push_events (
      repo TEXT NOT NULL,
      after_sha TEXT NOT NULL,
      before_sha TEXT NOT NULL,
      ref TEXT NOT NULL,
      sources TEXT NOT NULL DEFAULT '[]',
      review_id TEXT,
      job_id TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (repo, after_sha)
    )`,
    `CREATE INDEX idx_push_events_review ON push_events(review_id)`,
    `CREATE TABLE push_inputs (
      job_id TEXT PRIMARY KEY,
      revision_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE push_results (
      review_id TEXT PRIMARY KEY,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE watch_issues (
      id TEXT PRIMARY KEY,
      repo TEXT NOT NULL,
      issue_number INTEGER NOT NULL,
      severity TEXT NOT NULL,
      title TEXT NOT NULL,
      body_md TEXT NOT NULL,
      path TEXT,
      line_from INTEGER,
      line_to INTEGER,
      anchor_text TEXT,
      state TEXT NOT NULL,
      closed_check TEXT,
      opened_review_id TEXT NOT NULL,
      last_review_id TEXT,
      last_check TEXT,
      last_check_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX idx_watch_issues_number
     ON watch_issues(repo, issue_number)`,
    `CREATE TABLE watch_notes (
      id TEXT PRIMARY KEY,
      repo TEXT NOT NULL,
      issue_number INTEGER NOT NULL,
      comment_id TEXT NOT NULL,
      author TEXT,
      kind TEXT NOT NULL,
      body TEXT NOT NULL,
      note TEXT,
      created_at TEXT NOT NULL,
      applied_at TEXT,
      UNIQUE(repo, comment_id)
    )`,
  ],
  // 16: extensions: each extension's result for a review, for the dashboard,
  // and its findings, so a keyed finding is tracked across rounds. A tracked
  // finding keeps its id from round to round, so the key is (review_id, id).
  [
    `CREATE TABLE extension_results (
      id TEXT PRIMARY KEY,
      review_id TEXT NOT NULL,
      name TEXT NOT NULL,
      status TEXT NOT NULL,
      verdict TEXT,
      reason TEXT,
      markdown TEXT NOT NULL DEFAULT '',
      data_json TEXT NOT NULL DEFAULT '{}',
      extra_json TEXT,
      usage_json TEXT,
      cost REAL,
      details TEXT,
      duration_ms INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX idx_extension_results_review ON extension_results(review_id)`,
    `CREATE TABLE extension_findings (
      id TEXT NOT NULL,
      review_id TEXT NOT NULL,
      extension TEXT NOT NULL,
      key TEXT,
      state TEXT NOT NULL,
      severity TEXT NOT NULL,
      blocking INTEGER NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      path TEXT,
      line_from INTEGER,
      line_to INTEGER,
      created_at TEXT NOT NULL,
      PRIMARY KEY (review_id, id)
    )`,
    `CREATE INDEX idx_extension_findings_review ON extension_findings(review_id)`,
  ],
  // 17: what a finding rests on (guide and instruction rules, the codebase
  // conventions, the review instructions), resolved at review time so a later
  // sync never changes what an old review cited. And a log of guide rules a
  // newer rule went against, for the dashboard.
  [
    `ALTER TABLE findings ADD COLUMN references_json TEXT NOT NULL DEFAULT '[]'`,
    `CREATE TABLE rule_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo TEXT NOT NULL,
      at TEXT NOT NULL,
      kind TEXT NOT NULL,
      rule_id TEXT NOT NULL,
      by_rule_id TEXT,
      detail_json TEXT NOT NULL DEFAULT '{}'
    )`,
    `CREATE INDEX idx_rule_events_repo ON rule_events(repo, at)`,
  ],
  // 18: a pull request whose reviews were turned off with
  // `/co-maintainer skip-this-pr`, and who turned them off.
  [
    `ALTER TABLE subjects ADD COLUMN reviews_off_at TEXT`,
    `ALTER TABLE subjects ADD COLUMN reviews_off_by TEXT`,
  ],
  // 19: the companion pull requests an App review read (repository, branch
  // and a hash of each), so a companion that changed rechecks the carried
  // findings. NULL for a review without companions.
  [`ALTER TABLE subject_revisions ADD COLUMN companions_json TEXT`],
  // 20: the default branch of a repository, written when it is set up or
  // synced, so the overview reads it instead of starting git on every visit.
  // NULL until then, and the page falls back to asking git once.
  [`ALTER TABLE repos ADD COLUMN default_branch TEXT`],
  // 21: the title of each reviewed pull request, written when a review reads
  // the pull request, so the dashboard shows it without asking GitHub. A pull
  // request reviewed before this has no row until its next review or its
  // first visit. And an index for the findings list, which keeps only the
  // newest round's copy of a finding carried from round to round.
  [
    `CREATE TABLE pull_titles (
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      title TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (repo, pr_number)
    )`,
    `CREATE INDEX idx_findings_carried_from ON findings(carried_from_finding_id)`,
  ],
  // 22: a failure someone dismissed on the Activity page keeps its row and
  // gets the time it was seen. A later successful review of the same pull
  // request writes its own id into each earlier failure it resolved. Both
  // stay NULL on older rows, which read as not seen and not resolved. A
  // failed job that never wrote a review row carries the same two columns.
  // And an index for the Activity list, which joins every job to its review.
  [
    `ALTER TABLE reviews ADD COLUMN seen_at TEXT`,
    `ALTER TABLE reviews ADD COLUMN resolved_by TEXT`,
    `ALTER TABLE jobs ADD COLUMN seen_at TEXT`,
    `ALTER TABLE jobs ADD COLUMN resolved_by TEXT`,
    `CREATE INDEX idx_reviews_job ON reviews(job_id)`,
  ],
  // 23: the author of each reviewed pull request, beside its title, so Usage
  // can filter by author without asking GitHub. NULL on a pull request
  // reviewed before this, until its next review.
  [`ALTER TABLE pull_titles ADD COLUMN author TEXT`],
  // 24: the audit log, who did what and when: settings changes, remote
  // tokens, repositories added or removed, sign-ins, manual reviews,
  // dismissed failures and updates. `changes_json` holds the changed
  // settings with secrets already masked. Older servers have no rows.
  [
    `CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      actor TEXT NOT NULL,
      kind TEXT NOT NULL,
      target TEXT,
      summary TEXT NOT NULL,
      changes_json TEXT
    )`,
    `CREATE INDEX idx_audit_log_at ON audit_log(at)`,
  ],
  // 25: AI spend that is not a review: init and sync, replies and watch
  // comments, from serve and from the CLI. One row per AI call. Before this
  // the spend only reached the job log and a cache that clearing knowledge
  // emptied, so Usage said "Not recorded". `cost_usd` NULL means the provider
  // reported no price.
  [
    `CREATE TABLE ai_costs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      repo TEXT NOT NULL,
      job_id TEXT,
      kind TEXT NOT NULL,
      job TEXT NOT NULL,
      provider TEXT,
      model TEXT,
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL,
      source TEXT NOT NULL
    )`,
    `CREATE INDEX idx_ai_costs_at ON ai_costs(at)`,
    `CREATE INDEX idx_ai_costs_job ON ai_costs(job_id)`,
  ],
  // 26: whether the person who wrote a reply may close the finding it
  // answers, decided when the webhook arrives: the same people who may skip
  // and dismiss. A reply that asks to close the finding then closes it.
  [
    `ALTER TABLE reply_requests ADD COLUMN may_close INTEGER NOT NULL DEFAULT 0`,
  ],
  // 27: the one-time dashboard sign-in link `co-maintainer login-link` makes.
  // Only its hash is kept, with the host it is valid on. A new link replaces
  // the old one, so the table holds at most one row.
  [
    `CREATE TABLE login_links (
      token_hash TEXT PRIMARY KEY,
      host TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT
    )`,
  ],
  // 28: why a repository is off. GitHub removed it from the App's
  // installation, and when it came back. Both empty means turned off by hand
  // or never removed. A returned repository stays off until someone resumes
  // it, and the dashboard says so.
  [
    `ALTER TABLE repos ADD COLUMN removed_by_github_at TEXT`,
    `ALTER TABLE repos ADD COLUMN returned_at TEXT`,
  ],
  // 29: the audit log can only be added to. A row cannot be changed or
  // removed, by the product or by a hand with the database open, so the
  // record of who did what stays as it was written.
  [
    // punctuation: code, a trigger body in SQL ends its statement with a semicolon
    `CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
     BEGIN SELECT RAISE(ABORT, 'audit_log rows cannot be changed'); END`,
    // punctuation: code, a trigger body in SQL ends its statement with a semicolon
    `CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
     BEGIN SELECT RAISE(ABORT, 'audit_log rows cannot be removed'); END`,
    // INSERT OR REPLACE deletes the old row without firing the delete
    // trigger, so a row written under an existing id is refused here.
    // punctuation: code, a trigger body in SQL ends its statement with a semicolon
    `CREATE TRIGGER audit_log_no_replace BEFORE INSERT ON audit_log
     WHEN NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM audit_log WHERE id = NEW.id)
     BEGIN SELECT RAISE(ABORT, 'audit_log rows cannot be replaced'); END`,
  ],
  // 30: `mcp:read`, the permission of a remote token to read reviews through
  // the co-maintainer MCP. A token made before it has none.
  [`ALTER TABLE remote_tokens ADD COLUMN mcp_read INTEGER NOT NULL DEFAULT 0`],
  // 31: users, teams and roles (the enterprise `rbac` module). The tables
  // stay empty until a license with the module opens it. A team's
  // repositories are one repository or a whole organization. A team's people
  // come from sources: only `user` (a user's id) for now, so `kind` has no
  // CHECK and GitHub teams or SSO groups can be added without a migration.
  [
    `CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      github_id INTEGER UNIQUE,
      github_login TEXT,
      is_admin INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX idx_users_github_login ON users(lower(github_login))`,
    `CREATE TABLE teams (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE team_repos (
      team INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('one', 'org')),
      value TEXT NOT NULL,
      PRIMARY KEY (team, kind, value)
    )`,
    `CREATE TABLE team_sources (
      team INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      value TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('lead', 'member')),
      PRIMARY KEY (team, kind, value)
    )`,
  ],
  // 32: the GitHub account a user of the `rbac` module links. The two tokens
  // are sealed with a key kept outside the database. A row without tokens is a
  // link that expired.
  [
    `CREATE TABLE github_links (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      github_id INTEGER NOT NULL UNIQUE,
      github_login TEXT NOT NULL,
      access_token TEXT,
      refresh_token TEXT,
      access_expires_at TEXT,
      refresh_expires_at TEXT,
      linked_at TEXT NOT NULL
    )`,
  ],
  // 33: the repositories a linked GitHub account can access, as last read
  // with the user's own token.
  [
    `CREATE TABLE github_repo_access (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      repos TEXT NOT NULL,
      sso INTEGER NOT NULL,
      checked_at TEXT NOT NULL
    )`,
  ],
  // 34: how many files of a review the model never received (dropped by the
  // diff budget, or sent by GitHub without a patch). Such a review does not
  // approve, also when a blocking finding is closed later. NULL on a row
  // written before this.
  [`ALTER TABLE reviews ADD COLUMN missing_files INTEGER`],
  // 35: what no round of a pull request has covered yet (files the model
  // never read, findings that could not be read, a guide rebuilt or a
  // companion changed since the last full read, changes that could not be
  // compared). While it holds anything, an incremental round does not
  // approve. A whole-pr round that reads everything empties it. NULL reads
  // as empty.
  [`ALTER TABLE subjects ADD COLUMN coverage_gaps_json TEXT`],
  // 36: whether a reviewed pull request comes from a fork, beside its title,
  // so its dashboard page words what is not covered the way its review on
  // GitHub does (a fork's review does not approve by default). NULL on a pull
  // request not reviewed since, which reads as not from a fork.
  [`ALTER TABLE pull_titles ADD COLUMN fork INTEGER`],
  // 37: when GitHub last delivered a webhook to this server. Delivery rows
  // are deleted after a while, so the time is kept on its own and a quiet
  // server does not look as if its setup was never finished. Seeded from the
  // newest delivery still kept.
  [
    `CREATE TABLE webhook_seen (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      received_at TEXT NOT NULL
    )`,
    `INSERT INTO webhook_seen (id, received_at)
     SELECT 1, MAX(received_at) FROM deliveries
     HAVING MAX(received_at) IS NOT NULL`,
  ],
  // 38: when a user of the `rbac` module was last on the dashboard. Sessions
  // end and are removed, so the time is kept on the user. A session that only
  // the list of users allowed is marked, so it ends with the module.
  [
    `ALTER TABLE users ADD COLUMN last_seen_at TEXT`,
    `ALTER TABLE sessions ADD COLUMN needs_rbac INTEGER NOT NULL DEFAULT 0`,
  ],
  // 39: the MCP token a user of the `rbac` module makes on the Account page,
  // one per user. Only its hash is kept.
  [
    `CREATE TABLE user_mcp_tokens (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    )`,
  ],
];
