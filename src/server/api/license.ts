/** `/api/license`: the license page's state and the form that loads a file. */
import { errorResponse } from "../errors.ts";
import { readJsonObject } from "./json_body.ts";
import { getAppDb } from "../../store/app_db.ts";
import { audit } from "../../services/audit.ts";
import { bindLicense, readLicenseState } from "../../../ee/license/bind.ts";
import { describeReduction } from "../../../ee/license/reduction.ts";
import type { PublicKeys } from "../../../ee/license/format.ts";
import {
  readEeNote,
  type EeManifestSource,
} from "../../../ee/license/ee_check.ts";
import { licenseView } from "../../../ee/license/view.ts";
import { activateRbac } from "../../../ee/rbac/users.ts";

/** The most a pasted file may hold. A real file is a few hundred bytes. */
const MAX_LICENSE_CHARS = 64 * 1024;
/** The request body cap: the text, the confirm flag and JSON escaping. */
const MAX_BODY_BYTES = 4 * MAX_LICENSE_CHARS;

const REFUSED: Record<string, string> = {
  empty: "Paste the license file's text first.",
  malformed: "That is not a license file.",
  unknown_version:
    "That license was made for a newer version. Please upgrade first.",
  unknown_key: "That license was signed with a key this version does not know.",
  bad_signature: "That license's signature does not match.",
  bad_payload: "That license's contents are not complete.",
};

export async function handleLicenseRoute(
  request: Request,
  url: URL,
  keys?: PublicKeys,
  now: () => number = Date.now,
  ee?: EeManifestSource,
): Promise<Response> {
  if (url.pathname !== "/api/license") {
    return errorResponse(404, "not_found", `no route for ${url.pathname}`);
  }
  if (request.method === "GET") {
    const state = readLicenseState(getAppDb(), now(), keys);
    return Response.json(licenseView(state, readEeNote(state, ee)));
  }
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "use GET or POST");
  }
  const body = await readJsonObject(request, { maxBytes: MAX_BODY_BYTES });
  if (body instanceof Response) return body;
  if (typeof body.text !== "string") {
    return errorResponse(400, "bad_request", "text is required");
  }
  if (body.text.length > MAX_LICENSE_CHARS) {
    return errorResponse(413, "too_large", "That is too large for a license.");
  }
  const result = bindLicense(getAppDb(), body.text, now(), keys, {
    confirmReduction: body.confirm === true,
  });
  if (!result.ok && result.reason === "needs_confirmation") {
    return errorResponse(
      409,
      "needs_confirmation",
      "This license gives less than the one in use. Nothing was changed.",
      result.reductions.map(describeReduction),
    );
  }
  if (!result.ok) {
    return errorResponse(
      422,
      "license_refused",
      REFUSED[result.reason] ?? "That license could not be used.",
    );
  }
  audit(
    "license",
    result.replaced ? "Replaced the license" : "Loaded a license",
    {
      changes: result.reductions.map((item) => ({
        setting: "license",
        from: "in use",
        to: describeReduction(item),
      })),
    },
  );
  // A license that adds the rbac module opens it now, not at the next check.
  // A failure here must not refuse a license that was already bound.
  await activateRbac(result.state).catch((error) =>
    console.error(
      "[license] Could not open users and roles:",
      error instanceof Error ? error.message : String(error),
    ),
  );
  return Response.json(licenseView(result.state, readEeNote(result.state, ee)));
}
