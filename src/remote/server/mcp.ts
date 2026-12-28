/** The read endpoints of the co-maintainer MCP, under `/api/remote/mcp/`:
 *
 *   GET findings?repo=owner/name&pr=N    open findings of a pull request
 *   GET findings/:id?repo=owner/name     one open finding with its fix suggestion
 *   GET rules?repo=owner/name            repository rules and review settings
 *
 * The caller has already checked the bearer token: a remote token, or a user's
 * own (the `rbac` module). Two more things must hold: the server setting is
 * on, and the token has `mcp:read`. A user's token reads only the repositories
 * its user sees. Only pull request
 * reviews are served: a remote review of a laptop's diff holds code nobody
 * published, and stays between that client and the dashboard. */
import { readConfig } from "../../config.ts";
import { effectiveField } from "../../config_field.ts";
import { readSuggestion } from "../../pr/suggestion.ts";
import { loadGuides } from "../../review/guides.ts";
import { parseStoredReferences } from "../../review/references.ts";
import { errorResponse } from "../../server/errors.ts";
import { policySource } from "../../services/review_gate.ts";
import { getFinding, listFindingsForReview } from "../../store/findings.ts";
import { findRepoByFullName } from "../../store/repos.ts";
import { getReview, latestFindingsReview } from "../../store/reviews.ts";
import type { FindingRow, RemoteTokenRow, RepoRow } from "../../store/rows.ts";
import { REMOTE_SCHEMA_VERSION } from "../schema.ts";
import { parseRepoQuery } from "./guides.ts";

const OFF_MESSAGE = "co-maintainer MCP is turned off on this server.";

function summary(row: FindingRow) {
  return {
    id: row.id,
    severity: row.severity,
    title: row.title,
    path: row.path,
    lineFrom: row.line_from,
    lineTo: row.line_to,
    state: row.state,
  };
}

/** The findings still open after the newest posted review. A later round
 * carries the ones still open, so earlier rounds add nothing. A round that
 * could not read the changes carries nothing, so the round before it
 * answers. */
function openFindings(repo: RepoRow, url: URL): Response {
  const pr = Number(url.searchParams.get("pr"));
  if (!Number.isInteger(pr) || pr <= 0) {
    return errorResponse(400, "bad_request", "pr: must be a positive number");
  }
  const review = latestFindingsReview(repo.full_name, pr);
  return Response.json({
    schemaVersion: REMOTE_SCHEMA_VERSION,
    repo: { fullName: repo.full_name },
    pr,
    review: review
      ? {
          headSha: review.head_sha,
          round: review.round,
          createdAt: review.created_at,
        }
      : null,
    findings: review
      ? listFindingsForReview(review.id)
          .filter((row) => row.state !== "closed")
          .map(summary)
      : [],
  });
}

function findingDetail(repo: RepoRow, id: string): Response {
  const finding = getFinding(id);
  const review = finding && getReview(finding.review_id);
  if (
    !finding ||
    finding.state === "closed" ||
    !review ||
    review.repo !== repo.full_name ||
    review.pr_number === null
  ) {
    return errorResponse(404, "not_found", "finding not found");
  }
  return Response.json({
    schemaVersion: REMOTE_SCHEMA_VERSION,
    repo: { fullName: repo.full_name },
    pr: review.pr_number,
    review: {
      headSha: review.head_sha,
      round: review.round,
      createdAt: review.created_at,
    },
    finding: {
      ...summary(finding),
      body: finding.body_md,
      suggestion: readSuggestion(finding.body_md) ?? null,
      references: parseStoredReferences(finding.references_json),
    },
  });
}

async function rulesAndSettings(repo: RepoRow): Promise<Response> {
  const { rules, guideBuiltAt } = await loadGuides(repo.full_name);
  const config = readConfig();
  const field = (name: string) =>
    effectiveField(config, name, repo.full_name).value;
  const { policy, legacy } = policySource(repo);
  return Response.json({
    schemaVersion: REMOTE_SCHEMA_VERSION,
    repo: { fullName: repo.full_name },
    guideBuiltAt,
    rules: Object.entries(rules?.rules ?? {}).map(([id, entry]) => ({
      id,
      ...entry,
    })),
    settings: {
      reviewScope: repo.review_scope,
      reviewBlocking: field("reviewBlocking") ?? "model",
      reviewEvent: field("reviewEvent") ?? "auto",
      reviewPolicy: policy,
      // True when the auto review, drafts and bots switches decide.
      simpleSwitches: legacy,
      reviewSystemPrompt:
        config.repos?.[repo.full_name]?.reviewSystemPrompt ?? null,
    },
  });
}

export async function handleMcpRead(
  request: Request,
  url: URL,
  token: Pick<RemoteTokenRow, "mcp_read">,
  /** Whether the token may read this repository. A remote token reads every
   * one. */
  sees: (repo: string) => Promise<boolean> = async () => true,
): Promise<Response> {
  if (readConfig().coMaintainerMcpAccess !== true) {
    return errorResponse(403, "mcp_off", OFF_MESSAGE);
  }
  if (token.mcp_read !== 1) {
    return errorResponse(
      403,
      "mcp_read_required",
      "This token does not have the mcp:read permission.",
    );
  }
  const match = /^\/api\/remote\/mcp\/(findings(?:\/([^/]+))?|rules)$/.exec(
    url.pathname,
  );
  if (!match || request.method !== "GET") {
    return errorResponse(404, "not_found", `no route for ${url.pathname}`);
  }
  const parsed = parseRepoQuery(url.searchParams.get("repo"));
  if ("error" in parsed) {
    return errorResponse(400, "bad_request", parsed.error);
  }
  const repo = findRepoByFullName(parsed.repo);
  // One answer for a repository that is not here and one the user cannot see.
  if (!repo || repo.active !== 1 || !(await sees(repo.full_name))) {
    return errorResponse(
      404,
      "repo_unavailable",
      "Sorry, we could not access this repository.",
    );
  }
  if (match[1] === "rules") return await rulesAndSettings(repo);
  if (match[2]) return findingDetail(repo, match[2]);
  return openFindings(repo, url);
}
