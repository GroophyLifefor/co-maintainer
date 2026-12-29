/** The log stream is meant to be consumed with `fetch()` and a manual
 * reader, not the native `EventSource` API, `EventSource` cannot set an
 * `Authorization` header, and every other `/api/*` route needs one. */
import { errorResponse } from "../errors.ts";
import { cancel, getLogsSince, subscribeToLogs } from "../../services/jobs.ts";
import {
  listRateLimitWaits,
  summarizeRateLimitWaits,
} from "../../services/rate_limit.ts";
import { getJob, listJobs } from "../../store/jobs.ts";
import {
  jobFor,
  logMessageWithoutCost,
  logsFor,
} from "../../services/cost_visibility.ts";
import { canList, seesCost } from "../../util/repo_scope.ts";
import type { JobLogRow } from "../../store/rows.ts";

const ROUTE = /^\/api\/jobs(?:\/([^/]+)(?:\/(logs\/stream|cancel))?)?$/;

export function handleJobsRoute(request: Request, url: URL): Response {
  const match = ROUTE.exec(url.pathname);
  if (!match) {
    return errorResponse(404, "not_found", `no route for ${url.pathname}`);
  }
  const [, jobId, sub] = match;

  if (!jobId && request.method === "GET") {
    return Response.json({
      items: listJobs({
        status: url.searchParams.get("status") ?? undefined,
        repo: url.searchParams.get("repo") ?? undefined,
      })
        .filter((job) => canList(job.repo))
        .map((job) => jobFor(job)),
    });
  }

  if (jobId && !sub && request.method === "GET") {
    const job = getJob(jobId);
    if (!job) return errorResponse(404, "not_found", "no such job");
    const rateLimitWaits = listRateLimitWaits(jobId);
    return Response.json({
      ...jobFor(job),
      logs: logsFor(job.repo, getLogsSince(jobId).slice(-50)),
      rateLimitWaits,
      rateLimitWaitSummary: summarizeRateLimitWaits(rateLimitWaits),
    });
  }

  if (jobId && sub === "cancel" && request.method === "POST") {
    if (!getJob(jobId)) return errorResponse(404, "not_found", "no such job");
    return Response.json({ ok: cancel(jobId, "dashboard_canceled") });
  }

  if (jobId && sub === "logs/stream" && request.method === "GET") {
    const from = Number(url.searchParams.get("from") ?? 0);
    return streamLogs(jobId, Number.isFinite(from) ? from : 0);
  }

  return errorResponse(404, "not_found", `no route for ${url.pathname}`);
}

function streamLogs(jobId: string, fromSeq: number): Response {
  const job = getJob(jobId);
  if (!job) return errorResponse(404, "not_found", "no such job");

  const encoder = new TextEncoder();
  // Asked now: later lines arrive from the job, outside this request.
  const sees = seesCost(job.repo);
  let closed = false;
  let unsubscribe: (() => void) | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (line: JobLogRow) => {
        if (closed) return;
        try {
          controller.enqueue(
            encoder.encode(
              `id: ${line.seq}\ndata: ${JSON.stringify(
                sees
                  ? line
                  : { ...line, message: logMessageWithoutCost(line.message) },
              )}\n\n`,
            ),
          );
        } catch {
          closed = true;
        }
      };
      for (const line of getLogsSince(jobId, fromSeq)) send(line);
      const current = getJob(jobId);
      if (current && ["done", "failed", "canceled"].includes(current.status)) {
        closed = true;
        try {
          controller.close();
        } catch {
          // already closed by the client disconnecting
        }
        return;
      }
      unsubscribe = subscribeToLogs(jobId, send);
    },
    cancel() {
      // The client disconnected, stop pushing to it.
      closed = true;
      unsubscribe?.();
    },
  });
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}
