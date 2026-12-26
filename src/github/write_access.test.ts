import { hasWriteAccess } from "./write_access.ts";
import type { GitHubClient } from "../types.ts";
import { test } from "node:test";

function clientWithRole(role: string): GitHubClient {
  return {
    request: <T>() => Promise.resolve({ role_name: role } as T),
    pages: () => Promise.resolve([]),
  };
}

test("hasWriteAccess counts admin, maintain and write, but not read or triage", async () => {
  const expected = {
    admin: true,
    maintain: true,
    write: true,
    triage: false,
    read: false,
  };
  for (const [role, allowed] of Object.entries(expected)) {
    const got = await hasWriteAccess(
      clientWithRole(role),
      "acme/widgets",
      "octocat",
    );
    if (got !== allowed) {
      throw new Error(`${role}: expected ${allowed}, got ${got}`);
    }
  }
});

test("hasWriteAccess says no when GitHub's permission call fails", async () => {
  const client: GitHubClient = {
    request: () => Promise.reject(new Error("502 Bad Gateway")),
    pages: () => Promise.resolve([]),
  };
  const got = await hasWriteAccess(client, "acme/widgets", "octocat");
  if (got !== false) throw new Error(`expected false, got ${got}`);
});
