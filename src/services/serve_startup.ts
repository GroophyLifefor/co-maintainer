/** What `serve` does with jobs when it starts, in one place, so the
 * simulated server runs the same code: every job handler registered, then
 * the jobs a previous process left unfinished recovered. `serve` recovers
 * while it already listens and runs new jobs. */
import { removeServeRunFolders } from "../extensions/run_folder.ts";
import { getJob, listJobs } from "../store/jobs.ts";
import { recoverOrphans } from "./jobs.ts";
import { registerPushReviewHandlers } from "./push_review.ts";
import { registerRemoteReviewHandler } from "./remote_review.ts";
import { recoverReplyRequests, registerReplyJobHandler } from "./replies.ts";
import { registerReviewJobHandler } from "./review.ts";
import { registerSetupJobHandler } from "./setup.ts";
import { registerSkipJobHandler } from "./skip_commands.ts";
import { registerWatchCommentHandler } from "./watch_comments.ts";
import { type SweepResult, sweepStuckReviews } from "./startup_sweep.ts";

export function registerJobHandlers(): void {
  registerSetupJobHandler();
  registerReviewJobHandler();
  registerRemoteReviewHandler();
  registerReplyJobHandler();
  registerPushReviewHandlers();
  registerWatchCommentHandler();
  registerSkipJobHandler();
}

/** Jobs a killed process left `running` are reconciled or run again, and
 * unfinished conversation replies are queued again. Then pull requests
 * left blocked while the server was down are caught up. The jobs to recover
 * are read before the first `await`, so a job claimed after the call is not
 * one of them. */
export async function recoverUnfinishedJobs(
  log: (message: string) => void = () => {},
): Promise<{
  orphans: number;
  replies: number;
  sweep: SweepResult;
}> {
  const unfinished = listJobs({ status: "running" });
  // Before the orphans run again: a job still marked running keeps its
  // extension folder, which tells its rerun what the restart cut off. Asked
  // per folder, so a job that starts during the cleanup keeps its own.
  await removeServeRunFolders({
    has: (id) => getJob(id)?.status === "running",
  });
  const orphans = await recoverOrphans(unfinished);
  const replies = recoverReplyRequests();
  // Last: a pull request the restart already handled has a job by now.
  const sweep = await sweepStuckReviews(log);
  return { orphans, replies, sweep };
}
