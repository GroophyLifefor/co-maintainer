/** Calls made through `gh` follow `CM_GITHUB_API_URL` too. `gh` is replaced by
 * a script that answers with the arguments it was given. */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { bindLicense, readInstallId } from "../../ee/license/bind.ts";
import { LICENSE_KEYS } from "../../ee/license/keys.ts";
import { makeTestSigner } from "../../ee/simulate/license_signer.ts";
import { closeAppDb, getAppDb, openAppDb } from "../store/app_db.ts";
import { isolateTestFile, setEnvFor } from "../testing/locations.ts";
import { runtimeExecPath } from "../testing/runtime.ts";
import { makeTempDir, remove } from "../util/runtime.ts";
import { GhClient } from "./gh.ts";

isolateTestFile();

const ADDRESS = "https://github.example.com/api/v3";

test("gh reads and writes go to the configured address", async () => {
  const signer = makeTestSigner();
  const dir = await makeTempDir({ prefix: "cm-gh-address-" });
  let restore = () => {};
  try {
    Object.assign(LICENSE_KEYS, signer.keys);
    const script = join(dir, "gh.mjs");
    restore = setEnvFor({
      CM_APP_DB: join(dir, "app.db"),
      CM_GH_BIN: runtimeExecPath(),
      CM_GH_SCRIPT: script,
      CM_GITHUB_API_URL: `${ADDRESS}/`,
    });
    await writeFile(
      script,
      "console.log(JSON.stringify(process.argv.slice(2)));\n",
    );
    await openAppDb();
    const bound = bindLicense(
      getAppDb(),
      signer.sign({
        install_id: readInstallId(getAppDb()),
        issued_at: "2020-01-01T00:00:00Z",
        not_before: "2020-01-01T00:00:00Z",
        expires_at: "2099-01-01T00:00:00Z",
      }),
      Date.now(),
      signer.keys,
    );
    assert.ok(bound.ok, `the test license did not load`);
    const client = new GhClient();
    assert.deepEqual(await client.request("repos/acme/widgets"), [
      "api",
      `${ADDRESS}/repos/acme/widgets`,
      "--include",
    ]);
    assert.deepEqual(await client.write("repos/acme/widgets/issues", {}), [
      "api",
      "-X",
      "POST",
      `${ADDRESS}/repos/acme/widgets/issues`,
      "--input",
      "-",
      "--include",
    ]);
  } finally {
    try {
      await closeAppDb();
    } finally {
      restore();
      for (const id of Object.keys(signer.keys))
        delete (LICENSE_KEYS as Record<string, unknown>)[id];
      await remove(dir, { recursive: true });
    }
  }
});
