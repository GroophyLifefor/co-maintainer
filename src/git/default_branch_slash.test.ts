/** A default branch with a slash in its name keeps its full short name. */
import { test } from "node:test";
import type { Run } from "../pr/checkout.ts";
import { resolveDefaultBranchName } from "./default_branch.ts";

function symrefTo(branch: string): Run {
  return async (_cmd, args) =>
    args[0] === "symbolic-ref"
      ? { code: 0, stdout: `refs/remotes/origin/${branch}\n`, stderr: "" }
      : { code: 1, stdout: "", stderr: "" };
}

for (const branch of ["release/1.x", "team/release/2.x", "main"]) {
  test(`default_branch: refs/remotes/origin/${branch} gives ${branch}`, async () => {
    const name = await resolveDefaultBranchName(
      "/clone",
      "origin",
      symrefTo(branch),
    );
    if (name !== branch) throw new Error(String(name));
  });
}
