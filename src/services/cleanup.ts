/** Keeps app.db from growing for ever. Jobs, reviews and findings are never
 * deleted here. */
import { deleteDeliveriesBefore } from "../store/deliveries.ts";
import { deleteLogsOfJobsFinishedBefore } from "../store/job_logs.ts";
import { deleteExpiredSessions } from "../store/sessions.ts";

const DAY_MS = 86_400_000;
const DELIVERY_DAYS = 30;
const JOB_LOG_DAYS = 90;

const daysAgo = (days: number) =>
  new Date(Date.now() - days * DAY_MS).toISOString();

/** A table that fails is logged and counts as zero, so the others are still
 * cleaned and the server goes on. */
function cleaned(table: string, remove: () => number): number {
  try {
    return remove();
  } catch (error) {
    console.log(
      `[serve] cleanup of ${table} failed: ${(error as Error).message}`,
    );
    return 0;
  }
}

function runCleanup(): void {
  const sessions = cleaned("sessions", deleteExpiredSessions);
  const deliveries = cleaned("deliveries", () =>
    deleteDeliveriesBefore(daysAgo(DELIVERY_DAYS)),
  );
  const jobLogs = cleaned("job_logs", () =>
    deleteLogsOfJobsFinishedBefore(daysAgo(JOB_LOG_DAYS)),
  );
  console.log(
    `[serve] cleanup deleted rows: sessions=${sessions} deliveries=${deliveries} job_logs=${jobLogs}`,
  );
}

let timer: ReturnType<typeof setInterval> | undefined;

/** Runs the cleanup now and then every 24 hours. */
export function startCleanupScheduler(): void {
  if (timer !== undefined) return;
  runCleanup();
  timer = setInterval(runCleanup, DAY_MS);
}

export function stopCleanupScheduler(): void {
  if (timer === undefined) return;
  clearInterval(timer);
  timer = undefined;
}
