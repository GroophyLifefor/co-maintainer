/** The Action installs the reviewer while the remote token is in its
 * environment. A package's install script (its own or a dependency's) would
 * run with that token in scope, so the install step must keep npm's
 * `--ignore-scripts`. The script runs for real against a fake `npm` that
 * behaves like npm here: it runs the package's install script unless it is
 * told not to. */
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDirSync } from "../src/testing/runtime.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const script = join(here, "action_run.sh");

test("the Action installs the reviewer without running install scripts", (t) => {
  const bin = tempDirSync();
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const runnerTemp = tempDirSync();
  t.after(() => rmSync(runnerTemp, { recursive: true, force: true }));
  const ran = join(bin, "install-script-ran");
  const argv = join(bin, "npm-argv");
  const npm = join(bin, "npm");
  // punctuation: code, a shell script the test writes
  writeFileSync(
    npm,
    `#!/usr/bin/env bash
printf '%s\\n' "$@" > '${argv}'
dest=""
prev=""
scripts=1
for a in "$@"; do
  if [ "$prev" = "--prefix" ]; then dest="$a"; fi
  if [ "$a" = "--ignore-scripts" ]; then scripts=0; fi
  prev="$a"
done
mkdir -p "$dest/node_modules/co-maintainer/dist"
echo 'process.exit(0);' > "$dest/node_modules/co-maintainer/dist/main.js"
# The package's postinstall, which sees the step's environment.
if [ "$scripts" = 1 ]; then
  echo "token=\${CM_REMOTE_TOKEN}" > '${ran}'
fi
exit 0
`,
  );
  chmodSync(npm, 0o755);
  // punctuation: code, the PATH separator on Windows is a semicolon
  const sep = process.platform === "win32" ? ";" : ":";
  const result = spawnSync("bash", [script], {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: `${bin}${sep}${process.env.PATH ?? ""}`,
      HOME: process.env.HOME ?? "",
      SYSTEMROOT: process.env.SYSTEMROOT ?? "",
      RUNNER_TEMP: runnerTemp,
      REMOTE_HOST: "https://review.example.com",
      REMOTE_TOKEN: "cmr_secret_token",
      ACTION_PATH: root,
      VERSION: "0.5.1",
    },
  });
  if (result.status !== 0) {
    throw new Error(`exit ${result.status}\n${result.stdout}${result.stderr}`);
  }
  if (!existsSync(argv)) throw new Error("npm install never ran");
  const args = readFileSync(argv, "utf8").split("\n");
  if (args[0] !== "install") throw new Error(`npm ${args.join(" ")}`);
  if (existsSync(ran)) {
    throw new Error(
      `an install script ran during the install: ${readFileSync(ran, "utf8")}`,
    );
  }
});
