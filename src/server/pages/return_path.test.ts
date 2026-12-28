/** The `next` a sign-in returns to stays on the dashboard's own origin. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../app.ts";
import { closeAppDb, openAppDb } from "../../store/app_db.ts";
import { writeUserConfig } from "../../config.ts";
import { withIsolatedHome } from "../../testing/isolated_home.ts";

const PASSWORD = "return-path-test";

/** Signs in with `next` and returns where the dashboard sends the browser. */
async function signIn(next: string): Promise<string | null> {
  const app = createApp({ password: PASSWORD });
  const response = await app.fetch(
    new Request("http://localhost/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: PASSWORD, next }).toString(),
      redirect: "manual",
    }),
  );
  assert.equal(response.status, 303);
  return response.headers.get("location");
}

test("sign-in never sends the browser to another origin", async () => {
  await withIsolatedHome(async () => {
    try {
      await openAppDb();
      await writeUserConfig({ auth: "gh", ai: "none" });
      assert.equal(await signIn("/usage?days=7"), "/usage?days=7");
      for (const next of [
        "//evil.example",
        "//evil.example/usage",
        "https://evil.example",
        "/\\evil.example",
        "/\t/evil.example",
      ]) {
        assert.equal(await signIn(next), "/", JSON.stringify(next));
      }
    } finally {
      await closeAppDb();
    }
  });
});
