/** A GitHub client for a staging license: reads pass through, every write is
 * recorded and not sent, so the review runs and is stored but nothing reaches
 * GitHub. The fake answer carries an id so the flow after a post can go on. */
import type { GitHubClient } from "../types.ts";

export type BlockedWrite = { method: string; endpoint: string };

let fakeId = 0;

function fake<T>(): T {
  fakeId += 1;
  return { id: -fakeId, node_id: `dry-run-${fakeId}`, dry_run: true } as T;
}

export function dryRunClient(
  client: GitHubClient,
  record: (blocked: BlockedWrite) => void,
): GitHubClient {
  const block =
    (method: string) =>
    async <T>(endpoint: string): Promise<T> => {
      record({ method, endpoint });
      return fake<T>();
    };
  const wrapped: GitHubClient = {
    request: (endpoint) => client.request(endpoint),
    pages: (endpoint, limit, progress) =>
      client.pages(endpoint, limit, progress),
    write: block("POST"),
    patch: block("PATCH"),
    createCheckRun: block("POST"),
    updateCheckRun: block("PATCH"),
  };
  if (client.gitToken) wrapped.gitToken = () => client.gitToken!();
  if (client.botLogin) wrapped.botLogin = () => client.botLogin!();
  return wrapped;
}
