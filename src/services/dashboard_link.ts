/** The address of a pull request's page on this server's dashboard, for a
 * review posted on GitHub to link to. The dashboard is on the same origin as
 * the webhook GitHub delivers to, so the webhook URL gives it. A URL GitHub
 * could not reach (localhost, a private address) gives no link: a reader on
 * GitHub could not open it either. */
import { readConfig } from "../config.ts";
import { getEnv } from "../util/runtime.ts";
import { webhookReachabilityProblem } from "../util/webhook_reachability.ts";

let flagged: string | undefined;

/** `serve --webhook-url=...` wins over the saved setting for the process. */
export function setDashboardWebhookUrl(url: string | undefined): void {
  flagged = url;
}

export function dashboardPrUrl(
  repo: string,
  prNumber: number,
): string | undefined {
  const raw =
    flagged || getEnv("CM_WEBHOOK_URL") || readConfig().webhookUrl || "";
  if (!raw.trim() || webhookReachabilityProblem(raw.trim())) return undefined;
  let origin: string;
  try {
    origin = new URL(raw.trim()).origin;
  } catch {
    return undefined;
  }
  const [owner, name] = repo.split("/");
  if (!owner || !name) return undefined;
  return `${origin}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    name,
  )}/pulls/${prNumber}`;
}
