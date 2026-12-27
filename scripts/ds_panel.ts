/** Every design audit on every panel page.
 *
 *   npm run ds:panel
 *
 * Starts the sample panel (scripts/sample_panel.ts), signs in, runs
 * scripts/ds/run_all.mjs on the pages the dashboard smoke walks, after
 * scripts/ds/empty_states.mjs has seen that none of them is empty, then stops
 * the server and deletes its folder, whether the audits passed or not. It
 * needs `npm ci` and Chrome (`google-chrome`, or `CHROME_BIN`).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MISSING_PAGE,
  OTHER_PAGES,
  PAGES,
  PASSWORD,
  REPO_PAGES,
  SETTINGS_PAGES,
  createSamplePanel,
} from "./sample_panel.ts";

const PATHS = [...PAGES, ...REPO_PAGES, ...SETTINGS_PAGES, ...OTHER_PAGES];

/** The session cookie the sign-in form answers with. */
async function signIn(base: string): Promise<string> {
  const response = await fetch(`${base}/login`, {
    method: "POST",
    body: new URLSearchParams({ password: PASSWORD }),
    redirect: "manual",
  });
  const cookie = /^cm=[^\x3b]*/.exec(
    response.headers.getSetCookie()[0] ?? "",
  )?.[0];
  if (!cookie) {
    throw new Error(`sign-in failed with ${response.status}`);
  }
  return cookie;
}

/** A page that ends at the sign-in form, or at an error, would be audited in
 * the place of the real one and could pass. A redirect inside the panel
 * (`/analytics` to `/usage`) is followed, like a browser does. */
async function assertPagesAnswer(base: string, cookie: string): Promise<void> {
  const wrong: string[] = [];
  for (const path of PATHS) {
    const response = await fetch(`${base}${path}`, { headers: { cookie } });
    await response.arrayBuffer();
    const { pathname } = new URL(response.url);
    if (
      response.status !== (path === MISSING_PAGE ? 404 : 200) ||
      pathname === "/login"
    ) {
      wrong.push(`${path}: ${response.status} at ${pathname}`);
    }
  }
  if (wrong.length > 0) {
    throw new Error(`panel pages that do not answer:\n${wrong.join("\n")}`);
  }
}

const panel = await createSamplePanel("cm-ds-panel-");

let audits: ChildProcess | undefined;
/** The audits' temp folder. Every Chrome they start keeps its profile here, and
 * a Chrome child that writes late leaves it behind, so it is deleted here. */
let chromeTmp: string | undefined;

/** Stops what is left of the last audit run, Chrome included, then deletes the
 * temp folder. */
function cleanAudits(): void {
  if (audits?.pid && process.platform !== "win32") {
    try {
      process.kill(-audits.pid, "SIGKILL");
    } catch {
      // nothing left in the group
    }
  } else if (audits?.pid && audits.exitCode === null) {
    // Windows has no process groups, so the tree is ended by its root.
    spawnSync("taskkill", ["/pid", String(audits.pid), "/t", "/f"]);
  }
  if (chromeTmp) {
    rmSync(chromeTmp, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 100,
    });
  }
}

/** The panel is closed even when deleting the Chrome folder fails. */
async function closeAll(): Promise<void> {
  try {
    cleanAudits();
  } finally {
    await panel.close();
  }
}

/** Not `spawnSync`: this process reads the server's output meanwhile. */
function runAudits(
  base: string,
  paths: string[],
  cookie: string,
  script = "run_all.mjs",
): Promise<number> {
  return new Promise((resolve, reject) => {
    audits = spawn(
      process.execPath,
      [join(import.meta.dirname, "ds", script), `--root=${base}`, ...paths],
      {
        stdio: "inherit",
        env: {
          ...process.env,
          AUDIT_COOKIE: cookie,
          TMPDIR: chromeTmp,
          TEMP: chromeTmp,
          TMP: chromeTmp,
        },
        // Its own process group, so a stopped run takes the audit and its
        // Chrome along.
        detached: process.platform !== "win32",
      },
    );
    audits.once("error", reject);
    audits.once("exit", (code) => {
      // A Chrome that outlived its audit is in this run's group.
      try {
        if (process.platform !== "win32")
          process.kill(-audits!.pid!, "SIGKILL");
      } catch {
        // nothing left in the group
      }
      resolve(code ?? 1);
    });
  });
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void closeAll().finally(() => process.exit(1));
  });
}

try {
  chromeTmp = mkdtempSync(join(tmpdir(), "cm-ds-chrome-"));
  const base = await panel.start();
  console.log(`serve up on ${base}`);
  panel.insertRunningJob();
  // Signed out, because a session is sent on from the sign-in page.
  const signedOut = await runAudits(base, ["/login"], "");
  const cookie = await signIn(base);
  await assertPagesAnswer(base, cookie);
  // First, so an empty page is reported before the audits that would pass it.
  const empty = await runAudits(base, PATHS, cookie, "empty_states.mjs");
  const signedIn = await runAudits(base, PATHS, cookie);
  process.exitCode = signedOut || empty || signedIn;
  // A click that ended the session would have left the later pages unread.
  await assertPagesAnswer(base, cookie);
} catch (error) {
  console.error(error);
  const output = await panel.stop();
  if (output) {
    console.error(`--- serve stdout ---\n${output.stdout}`);
    console.error(`--- serve stderr ---\n${output.stderr}`);
  }
  process.exitCode = 1;
} finally {
  await closeAll();
}
