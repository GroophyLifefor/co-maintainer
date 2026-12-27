/** Shutting down does not wait for ever: `stopWorkerLoop` gives running work
 * 30 seconds, says how many jobs were still running, and returns. The clock is
 * mocked, so the test does not take those 30 seconds. */
import { mock, test } from "node:test";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { deleteEnv, getEnv, setEnv, tempDirSync } from "../testing/runtime.ts";
import { isolateTestFile } from "../testing/locations.ts";
import {
  enqueue,
  registerHandler,
  resetJobRunnerForTest,
  startWorkerLoop,
  stopWorkerLoop,
} from "./jobs.ts";

isolateTestFile();

/** Lets every pending promise continue. `setImmediate` is not mocked. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

test("stopWorkerLoop returns after 30 seconds and logs the job still running", async () => {
  const original = getEnv("CM_APP_DB");
  setEnv("CM_APP_DB", `${tempDirSync()}/app.db`);
  const lines: string[] = [];
  const methods = ["log", "info", "warn", "error"] as const;
  try {
    await openAppDb();
    let started = false;
    registerHandler("qa_never_ends", {
      run: () => {
        started = true;
        return new Promise<void>(() => {});
      },
    });
    enqueue({ type: "qa_never_ends", repo: "qa/repo" });

    mock.timers.enable({
      apis: ["setTimeout", "setInterval", "Date"],
      now: Date.now(),
    });
    startWorkerLoop();
    await settle();
    if (!started) throw new Error("the job did not start");

    for (const method of methods) {
      mock.method(console, method, (...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      });
    }

    let returned = false;
    void stopWorkerLoop().then(() => {
      returned = true;
    });
    await settle();
    // One second at a time, so a wait made of several timers also advances.
    for (let second = 1; second <= 29; second++) {
      mock.timers.tick(1000);
      await settle();
    }
    if (returned) {
      throw new Error("stopWorkerLoop gave up before 30 seconds had passed");
    }
    mock.timers.tick(1000);
    await settle();
    if (!returned) {
      throw new Error("stopWorkerLoop is still waiting after 30 seconds");
    }

    const report = lines.find(
      (line) =>
        /\bjob/i.test(line) &&
        /running/i.test(line) &&
        /(?<![\w.:-])1(?![\w.:-])/.test(line),
    );
    if (!report) {
      throw new Error(
        `no line says that 1 job was still running:\n${lines.join("\n")}`,
      );
    }
  } finally {
    mock.restoreAll();
    mock.timers.reset();
    resetJobRunnerForTest();
    await closeAppDb();
    if (original === undefined) deleteEnv("CM_APP_DB");
    else setEnv("CM_APP_DB", original);
  }
});
