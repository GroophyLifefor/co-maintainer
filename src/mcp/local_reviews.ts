/** The tools of the co-maintainer MCP, answered from the reviews and guides on
 * this computer. Nothing here writes: cache.db is opened read only, the guides
 * are only read, and no review is started. */
import { readConfig } from "../config.ts";
import { effectiveField } from "../config_field.ts";
import { listStoredReviews } from "../local/carry_over_store.ts";
import { readSuggestion } from "../pr/suggestion.ts";
import type { StoredFinding } from "../review/carry_over.ts";
import { loadGuides } from "../review/guides.ts";
import { hasGuides } from "../review/not_initialized.ts";
import { canonicalRepoName } from "../util/repo_name.ts";
import type { Permission } from "../../ee/rbac/permissions.ts";

/** A call that cannot be answered. The message goes to the agent. */
export class ToolError extends Error {}

type Args = Record<string, unknown>;

export type Tool = {
  name: string;
  description: string;
  inputSchema: unknown;
  /** The permission a user needs for this tool when roles are on, so no tool
   * is added without saying which one (`src/server/route_permissions.ts`). */
  permission: Permission;
  run: (args: Args) => Promise<unknown>;
};

/** The name ends up in a path under the guides directory, so only the
 * characters GitHub allows pass, and never `.` or `..` as a part. */
function repoArgument(args: Args): string {
  const repo = args.repo;
  if (
    typeof repo !== "string" ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
    repo.split("/").some((part) => part === "." || part === "..")
  ) {
    throw new ToolError("repo: must look like owner/repo");
  }
  return canonicalRepoName(repo);
}

/** A pull request review is named by its number, a review of a working tree
 * by its branch. */
function subjectArgument(args: Args): { pr: number } | { branch: string } {
  const { pr, branch } = args;
  if ((pr === undefined) === (branch === undefined)) {
    throw new ToolError("pass exactly one of pr or branch");
  }
  if (pr !== undefined) {
    if (typeof pr !== "number" || !Number.isInteger(pr) || pr <= 0) {
      throw new ToolError("pr: must be a positive number");
    }
    return { pr };
  }
  if (typeof branch !== "string" || !branch) {
    throw new ToolError("branch: must be a branch name");
  }
  return { branch };
}

/** The newest review of the pull request or branch. Two clones can hold the
 * same branch name, and the one reviewed last wins. */
async function storedReview(args: Args) {
  const repo = repoArgument(args);
  const subject = subjectArgument(args);
  const reviews = await listStoredReviews(repo);
  if (reviews.length === 0 && !hasGuides(await loadGuides(repo))) {
    throw new ToolError(
      `Unknown repository ${repo}: co-maintainer has no review or guides for it on this computer.`,
    );
  }
  const found = reviews.find((review) =>
    "pr" in subject
      ? review.prNumber === subject.pr
      : review.branch === subject.branch,
  );
  if (!found) {
    throw new ToolError(
      "pr" in subject
        ? `No local review of pull request #${subject.pr} of ${repo}. Run: co-maintainer review ${repo} ${subject.pr}`
        : `No local review of branch ${subject.branch} of ${repo}. Run co-maintainer review on that branch.`,
    );
  }
  const snapshot = found.snapshot();
  return {
    head: {
      schemaVersion: 1,
      repo: { fullName: repo },
      ...subject,
      review: {
        headSha: snapshot.headSha ?? null,
        createdAt: found.updatedAt,
      },
    },
    findings: snapshot.findings,
  };
}

/** The same fields a server's read endpoints answer with. Only findings still
 * open are stored, so the state is always `open`. */
function summary(finding: StoredFinding) {
  return {
    id: finding.id,
    severity: finding.severity,
    title: finding.title,
    path: finding.path,
    lineFrom: finding.lineFrom,
    lineTo: finding.lineTo,
    state: "open",
  };
}

async function listFindings(args: Args) {
  const { head, findings } = await storedReview(args);
  return { ...head, findings: findings.map(summary) };
}

async function getFinding(args: Args) {
  const { id } = args;
  if (typeof id !== "string" || !id) {
    throw new ToolError("id: must be a finding id from list_findings");
  }
  const { head, findings } = await storedReview(args);
  const finding = findings.find((item) => item.id === id);
  if (!finding) {
    throw new ToolError(`No open finding ${id} in this review.`);
  }
  return {
    ...head,
    finding: {
      ...summary(finding),
      body: finding.bodyMd,
      suggestion: readSuggestion(finding.bodyMd) ?? null,
      references: finding.references ?? [],
    },
  };
}

async function getRepoRules(args: Args) {
  const repo = repoArgument(args);
  const guides = await loadGuides(repo);
  if (!hasGuides(guides) && !guides.rules) {
    throw new ToolError(
      `Unknown repository ${repo}: no review guides on this computer. Run: co-maintainer init ${repo}`,
    );
  }
  const config = readConfig();
  const field = (name: string) => effectiveField(config, name, repo).value;
  return {
    schemaVersion: 1,
    repo: { fullName: repo },
    guideBuiltAt: guides.guideBuiltAt,
    rules: Object.entries(guides.rules?.rules ?? {}).map(([id, entry]) => ({
      id,
      ...entry,
    })),
    settings: {
      reviewBlocking: field("reviewBlocking") ?? "model",
      reviewEvent: field("reviewEvent") ?? "auto",
      reviewSystemPrompt: config.repos?.[repo]?.reviewSystemPrompt ?? null,
    },
  };
}

const REPO = { type: "string", description: "The repository as owner/repo." };
const SUBJECT = {
  pr: {
    type: "integer",
    minimum: 1,
    description:
      "The pull request number. Pass this or branch, never both of them.",
  },
  branch: {
    type: "string",
    description:
      "The branch of a review of local changes. Pass this or pr, never both of them.",
  },
};

export const TOOLS: Tool[] = [
  {
    name: "list_findings",
    description:
      "The open findings of the last co-maintainer review on this computer, of a pull request or of a branch.",
    inputSchema: {
      type: "object",
      properties: { repo: REPO, ...SUBJECT },
      required: ["repo"],
    },
    permission: "repo.view",
    run: listFindings,
  },
  {
    name: "get_finding",
    description:
      "One open finding with its full text and its fix suggestion, when it has one.",
    inputSchema: {
      type: "object",
      properties: {
        repo: REPO,
        ...SUBJECT,
        id: { type: "string", description: "The id from list_findings." },
      },
      required: ["repo", "id"],
    },
    permission: "repo.view",
    run: getFinding,
  },
  {
    name: "get_repo_rules",
    description: "The repository's review rules and review settings.",
    inputSchema: {
      type: "object",
      properties: { repo: REPO },
      required: ["repo"],
    },
    permission: "repo.view",
    run: getRepoRules,
  },
];
