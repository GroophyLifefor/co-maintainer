import { readConfig } from "../../config.ts";
import { errorResponse } from "../errors.ts";
import { hasDelivery, recordDelivery } from "../../store/deliveries.ts";
import { dispatchGithubEvent } from "../../services/webhook.ts";
import { readBoundedBytes } from "../../remote/server/body.ts";
import { verifySignature } from "./signature.ts";
import { canonicalRepoName } from "../../util/repo_name.ts";

/** GitHub caps a webhook payload at 25 MB. Nothing larger is genuine. */
const WEBHOOK_MAX_BODY_BYTES = 25 * 1024 * 1024;

function json(status: number, body: unknown): Response {
  return Response.json(body, { status });
}

export async function handleWebhookRequest(
  request: Request,
  secret?: string,
): Promise<Response> {
  const bounded = await readBoundedBytes(request, WEBHOOK_MAX_BODY_BYTES);
  if (!bounded.ok) {
    return errorResponse(413, "payload_too_large", "request body too large");
  }
  const raw = bounded.bytes;
  // Fail closed: with no secret configured there is no way to tell a real
  // delivery from a forged one, so reject rather than trust the payload.
  if (!secret) {
    return errorResponse(
      401,
      "unauthorized",
      "webhook secret is not configured, so deliveries cannot be verified",
    );
  }
  const header = request.headers.get("x-hub-signature-256");
  if (!(await verifySignature(secret, raw, header))) {
    return errorResponse(401, "unauthorized", "bad webhook signature");
  }

  const deliveryId = request.headers.get("x-github-delivery");
  const event = request.headers.get("x-github-event");
  if (!deliveryId || !event) {
    return errorResponse(
      400,
      "bad_request",
      "x-github-delivery and x-github-event are required",
    );
  }
  if (hasDelivery(deliveryId)) {
    return json(200, { outcome: "duplicate" });
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return errorResponse(400, "bad_request", "body is not JSON");
  }
  if (
    payload === null ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    return errorResponse(400, "bad_request", "body is not a JSON object");
  }

  // GitHub sends the owner's own spelling, which may not be the one this
  // server stored the repository under (issue #67).
  const repository = payload.repository as { full_name?: unknown } | undefined;
  if (repository && typeof repository.full_name === "string") {
    repository.full_name = canonicalRepoName(repository.full_name);
  }
  const config = readConfig();
  const repoFullName = repository?.full_name;
  const repoName = typeof repoFullName === "string" ? repoFullName : undefined;
  const repoConfig = repoName ? config.repos?.[repoName] : undefined;
  const maxDiffLines =
    repoConfig?.maxPullRequestChangeLines ??
    config.defaults?.maxPullRequestChangeLines;

  let result;
  try {
    result = dispatchGithubEvent(event, payload, deliveryId, maxDiffLines);
  } catch (error) {
    // Name the pull request, so the failure shows on its repository's page.
    const pr = payload.pull_request as { number?: unknown } | undefined;
    result = {
      outcome: "error" as const,
      reason: String(error),
      repo: repoName,
      prNumber: typeof pr?.number === "number" ? pr.number : undefined,
    };
  }

  recordDelivery({
    deliveryId,
    event,
    action: typeof payload.action === "string" ? payload.action : undefined,
    repo: result.repo,
    prNumber: result.prNumber,
    outcome: result.outcome,
    reason: result.reason,
  });

  // A failed dispatch answers 500 so GitHub lists the delivery as failed.
  return json(result.outcome === "error" ? 500 : 200, {
    outcome: result.outcome,
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.jobId ? { jobId: result.jobId } : {}),
  });
}
