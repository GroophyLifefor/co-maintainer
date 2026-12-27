/** The key that seals the GitHub user tokens in `app.db`. It is a file beside
 * the database, so a copy of the database alone gives no token away. */
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { appDbPath } from "./app_db.ts";
import { readTextFile, writeTextFile } from "../util/runtime.ts";

export async function tokenKey(): Promise<Buffer> {
  const path = `${dirname(appDbPath())}/token.key`;
  try {
    await writeTextFile(path, randomBytes(32).toString("base64"), {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if ((error as { code?: string }).code !== "EEXIST") throw error;
  }
  return Buffer.from((await readTextFile(path)).trim(), "base64");
}
