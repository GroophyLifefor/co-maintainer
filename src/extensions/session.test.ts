/** The one call each review mode makes: a failure to prepare the extensions
 * never fails the review, and the command runs in the run folder. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import {
  deleteEnv,
  getEnv,
  mkdirPath,
  readTextFile,
  setEnv,
  tempDirSync,
  writeTextFile,
} from "../testing/runtime.ts";
import {
  withExtensions,
  type ExtensionTracking,
  type ReviewContext,
} from "./session.ts";
import { extensionsRoot, openRunFolder } from "./run_folder.ts";
import { EMPTY_REPORT } from "./report.ts";

const posixOnly = { skip: process.platform === "win32" };

async function withConfig(
  command: string,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const saved = ["CM_CONFIG_PATH", "CM_EXTENSIONS_DISABLED"].map(
    (name) => [name, getEnv(name)] as const,
  );
  const dir = tempDirSync();
  setEnv("CM_CONFIG_PATH", `${dir}/config.json`);
  deleteEnv("CM_EXTENSIONS_DISABLED");
  await writeTextFile(
    `${dir}/config.json`,
    JSON.stringify({ extensions: [{ name: "probe", command }] }),
  );
  try {
    await fn(dir);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    }
  }
}

function context(overrides: Partial<ReviewContext>): ReviewContext {
  return {
    owner: "serve",
    reviewType: "pr",
    repo: "acme/widgets",
    prNumber: 1,
    branch: null,
    workdir: "",
    headSha: null,
    baseSha: null,
    scope: "whole-pr",
    sinceCommit: null,
    trigger: "opened",
    round: 1,
    diff: () => "",
    ...overrides,
  };
}

test("a diff that cannot be built fails the extensions, not the review", async () => {
  await withConfig("true", async () => {
    const { review, extensions } = await withExtensions(
      context({
        diff: () => {
          throw new Error("GitHub said no");
        },
      }),
      async () => "the review",
      () => ({}),
    );
    if (review !== "the review") throw new Error(String(review));
    const result = extensions.results[0];
    if (
      result?.status !== "failed" ||
      !result.reason?.includes("GitHub said no")
    ) {
      throw new Error(JSON.stringify(extensions));
    }
  });
});

test(
  "outside a local review the command runs in its run folder",
  posixOnly,
  async () => {
    await withConfig("", async (dir) => {
      await writeTextFile(
        `${dir}/config.json`,
        JSON.stringify({
          extensions: [
            {
              name: "probe",
              // punctuation: code, a shell command line that the test runs
              command: `pwd > '${dir}/cwd'; echo '{"schemaVersion":1,"name":"p","status":"ok","verdict":"comment"}'`,
            },
          ],
        }),
      );
      const { extensions } = await withExtensions(
        context({}),
        async () => "done",
        () => ({}),
      );
      if (extensions.results[0]?.status !== "ok") {
        throw new Error(JSON.stringify(extensions));
      }
      const cwd = (await readTextFile(`${dir}/cwd`)).trim();
      if (!cwd.startsWith(extensionsRoot())) throw new Error(cwd);
    });
  },
);

const OK = `echo '{"schemaVersion":1,"name":"p","status":"ok","verdict":"comment"}'`;

/** The run folders still on disk. */
function runFolders(): string[] {
  const root = extensionsRoot();
  return existsSync(root) ? readdirSync(root) : [];
}

function tracking(
  overrides: Partial<ExtensionTracking> = {},
): ExtensionTracking & { saved: number } {
  const store = {
    saved: 0,
    load: async () => ({ previous: [] }),
    save: async () => {
      store.saved++;
    },
    ...overrides,
  };
  return store;
}

test("extensions turned off or none applying: the review runs alone", async () => {
  await withConfig(OK, async (dir) => {
    const untouched = () => {
      throw new Error("must not be called");
    };
    const alone = () =>
      withExtensions(
        context({
          diff: untouched,
          tracking: { load: untouched, save: untouched },
        }),
        async () => "the review",
        untouched,
      );
    setEnv("CM_EXTENSIONS_DISABLED", "1");
    const off = await alone();
    deleteEnv("CM_EXTENSIONS_DISABLED");
    await writeTextFile(
      `${dir}/config.json`,
      JSON.stringify({
        extensions: [{ name: "probe", command: OK, repos: "other/*" }],
      }),
    );
    const none = await alone();
    for (const result of [off, none]) {
      assert.equal(result.review, "the review");
      assert.equal(result.extensions, EMPTY_REPORT);
    }
    assert.equal(existsSync(extensionsRoot()), false);
  });
});

test("a run folder that cannot be opened fails the extensions, not the review", async () => {
  await withConfig(OK, async () => {
    await writeTextFile(extensionsRoot(), "a file where the folder goes");
    const log: string[] = [];
    let reviews = 0;
    const { review, extensions } = await withExtensions(
      context({ log: (message) => log.push(message) }),
      async () => ++reviews,
      () => ({}),
    );
    assert.equal(review, 1);
    assert.equal(reviews, 1);
    assert.equal(extensions.results[0]?.status, "failed");
    assert.match(
      extensions.results[0]?.reason ?? "",
      /^co-maintainer could not prepare the run: /,
    );
    assert.equal(log.length, 1);
  });
});

test(
  "a review that throws cancels the extensions and removes the folder",
  posixOnly,
  async () => {
    await withConfig("sleep 60", async () => {
      const failure = new Error("the model is down");
      const store = tracking();
      const started = Date.now();
      await assert.rejects(
        withExtensions(
          context({ tracking: store }),
          async () => {
            throw failure;
          },
          () => ({}),
        ),
        (error) => error === failure,
      );
      assert.ok(Date.now() - started < 30_000);
      assert.equal(store.saved, 0);
      assert.deepEqual(runFolders(), []);
    });
  },
);

test(
  "results that cannot be written keep the review and skip what waits for them",
  posixOnly,
  async () => {
    await withConfig("", async (dir) => {
      await writeTextFile(
        `${dir}/config.json`,
        JSON.stringify({
          extensions: [{ name: "probe", command: OK, parallelism: false }],
        }),
      );
      const log: string[] = [];
      const store = tracking();
      const { review, extensions } = await withExtensions(
        context({ tracking: store, log: (message) => log.push(message) }),
        async () => "the review",
        () => {
          throw new Error("no results");
        },
      );
      assert.equal(review, "the review");
      assert.equal(extensions.results[0]?.reason, "the review did not finish");
      assert.deepEqual(log, [
        "extensions: probe",
        "extensions: could not write the review results: Error: no results",
        "extension probe: failed (the review did not finish)",
      ]);
      assert.equal(store.saved, 1);
      assert.deepEqual(runFolders(), []);
    });
  },
);

test(
  "a tracking state that cannot be loaded or saved does not cost the review",
  posixOnly,
  async () => {
    await withConfig(OK, async () => {
      const log: string[] = [];
      const fail = async () => {
        throw new Error("store gone");
      };
      const { review, extensions } = await withExtensions(
        context({
          tracking: { load: fail, save: fail },
          log: (message) => log.push(message),
        }),
        async () => "the review",
        () => ({}),
      );
      assert.equal(review, "the review");
      assert.equal(extensions.results[0]?.status, "ok");
      assert.equal(
        log.at(-1),
        "could not save the extension findings for the next round: Error: store gone",
      );
      assert.deepEqual(runFolders(), []);
    });
  },
);

test(
  "the run details carry the shas the diff filled in and the tracked round",
  posixOnly,
  async () => {
    await withConfig("", async (dir) => {
      await writeTextFile(
        `${dir}/config.json`,
        JSON.stringify({
          extensions: [
            {
              name: "probe",
              // punctuation: code, a shell command line that the test runs
              command: `cat {{details_path}} > '${dir}/details'; ${OK}`,
            },
          ],
        }),
      );
      const review = context({
        tracking: tracking({
          load: async () => ({ round: 7, previous: [] }),
        }),
        diff: () => {
          review.headSha = "filled";
          return "";
        },
      });
      await withExtensions(
        review,
        async () => "done",
        () => ({}),
      );
      const details = JSON.parse(await readTextFile(`${dir}/details`));
      assert.equal(details.headSha, "filled");
      assert.equal(details.round, 7);
    });
  },
);

test(
  "a cancel before or during the review reaches the extensions",
  posixOnly,
  async () => {
    await withConfig("sleep 60", async () => {
      for (const early of [true, false]) {
        const controller = new AbortController();
        if (early) controller.abort();
        const { review, extensions } = await withExtensions(
          context({ signal: controller.signal }),
          async () => {
            controller.abort();
            return "the review";
          },
          () => ({}),
        );
        assert.equal(review, "the review");
        assert.equal(extensions.results[0]?.reason, "the review was cancelled");
        assert.deepEqual(runFolders(), []);
      }
    });
  },
);

test("a CLI review removes the folders of CLI runs whose process is gone", async () => {
  await withConfig("exit 0", async () => {
    await mkdirPath(extensionsRoot(), { recursive: true });
    const dead = await openRunFolder({
      runId: crypto.randomUUID(),
      owner: "cli",
      details: {
        schemaVersion: 1,
        reviewType: "pr",
        repo: "acme/widgets",
        prNumber: 1,
        branch: null,
        workdir: "",
        headSha: null,
        baseSha: null,
        scope: "whole-pr",
        sinceCommit: null,
        trigger: "opened",
        round: 1,
      },
      diff: "",
    });
    await writeTextFile(
      `${dead.dir}/owner.json`,
      JSON.stringify({
        tool: "co-maintainer-extension-run",
        pid: 2 ** 30,
        kind: "cli",
      }),
    );
    await withExtensions(
      context({ owner: "cli" }),
      async () => "done",
      () => ({}),
    );
    assert.deepEqual(runFolders(), []);
  });
});
