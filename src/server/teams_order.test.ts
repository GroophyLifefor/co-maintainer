import assert from "node:assert/strict";
import { test } from "node:test";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { withIsolatedHome } from "../testing/isolated_home.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { addTeam, addTeamRepo, listTeams } from "../../ee/rbac/teams.ts";
import { rbacHost } from "../../ee/rbac/host.ts";
import { createApp } from "./app.ts";

isolateTestFile();

test("a team lists its organizations before its repositories", async () => {
  await withIsolatedHome(async () => {
    await openAppDb();
    try {
      createApp({ password: "teams-order-pass" });
      assert.equal(rbacHost().db(), getAppDb());
      const team = addTeam("core") as number;
      addTeamRepo(team, "one", "aaa/first");
      addTeamRepo(team, "org", "zzz");
      assert.deepEqual(
        listTeams()[0]?.repos.map((repo) => repo.kind),
        ["org", "one"],
      );
    } finally {
      await closeAppDb();
    }
  });
});
