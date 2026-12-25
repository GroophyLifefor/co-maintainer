/** The browser signs in through the form at /login, so that request is named in
 * the server log too. */
import { test } from "node:test";
import { createApp } from "./app.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { isolateTestFile } from "../testing/locations.ts";
import { setEnv, tempDirSync } from "../testing/runtime.ts";

isolateTestFile();

const WARNING =
  "Login requests carry X-Forwarded-For but trustProxy is off: every client shares the proxy address, so one client's wrong passwords lock out everyone. Turn on trustProxy if a proxy you control sits in front.";

test("two sign-in form posts through a proxy warn exactly once", async () => {
  const lines: string[] = [];
  for (const method of ["log", "info", "warn", "error"] as const) {
    console[method] = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
  }
  setEnv("CM_APP_DB", `${tempDirSync()}/app.db`);
  await openAppDb();
  try {
    const app = createApp({ password: "correct-horse" });
    for (const client of ["198.51.100.1", "198.51.100.2"]) {
      await app.fetch(
        new Request("http://localhost/login", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "x-forwarded-for": client,
          },
          body: "password=nope",
        }),
        "10.0.0.1",
      );
    }
    const warnings = lines.filter((line) => line.includes(WARNING)).length;
    if (warnings !== 1) throw new Error(`warned ${warnings} times`);
  } finally {
    await closeAppDb();
  }
});
