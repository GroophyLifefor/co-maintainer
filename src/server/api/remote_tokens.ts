import { readJsonObject } from "./json_body.ts";
import { errorResponse } from "../errors.ts";
import { audit } from "../../services/audit.ts";
import {
  createRemoteToken,
  deleteRemoteToken,
  listRemoteTokens,
  setRemoteTokenActive,
} from "../../services/remote_tokens.ts";
import { cancelRemoteJobsForToken } from "../../services/remote_token_jobs.ts";
import { remoteTokenUsageSince } from "../../store/reviews.ts";
import { formatCostTotal } from "../pages/cost.ts";
import { getRemoteToken } from "../../store/remote_tokens.ts";
import { daysAgoIso } from "../../util/time.ts";

export async function handleRemoteTokensRoute(
  request: Request,
  url: URL,
): Promise<Response> {
  if (url.pathname === "/api/remote-tokens" && request.method === "GET") {
    const since = daysAgoIso(30);
    const items = listRemoteTokens().map((row) => {
      const usage = remoteTokenUsageSince(row.id, since);
      return {
        id: row.id,
        name: row.name,
        active: row.active === 1,
        mcpRead: row.mcp_read === 1,
        createdAt: row.created_at,
        lastUsedAt: row.last_used_at,
        reviews30d: usage.reviews,
        cost30d: usage.cost,
        cost30dLabel: formatCostTotal(usage),
      };
    });
    return Response.json(items);
  }

  if (url.pathname === "/api/remote-tokens" && request.method === "POST") {
    const body = await readJsonObject(request);
    if (body instanceof Response) return body;
    if (typeof body.name !== "string") {
      return errorResponse(400, "bad_request", "name is required");
    }
    if (body.mcpRead !== undefined && typeof body.mcpRead !== "boolean") {
      return errorResponse(400, "bad_request", "mcpRead must be a boolean");
    }
    const mcpRead = body.mcpRead === true;
    try {
      const created = await createRemoteToken(body.name, { mcpRead });
      audit(
        "token",
        mcpRead
          ? "Created a remote review token with mcp:read"
          : "Created a remote review token",
        { target: body.name.trim() },
      );
      return Response.json(created, { status: 201 });
    } catch (error) {
      const message = String(error);
      if (message.includes("name_taken")) {
        return errorResponse(409, "name_taken", "token name is already in use");
      }
      return errorResponse(400, "bad_request", message.replace(/^Error: /, ""));
    }
  }

  const itemMatch = /^\/api\/remote-tokens\/([^/]+)$/.exec(url.pathname);
  if (!itemMatch) {
    return errorResponse(404, "not_found", `no route for ${url.pathname}`);
  }
  const id = itemMatch[1];
  const row = getRemoteToken(id);
  if (!row) {
    return errorResponse(404, "not_found", "token not found");
  }

  if (request.method === "PATCH") {
    const body = await readJsonObject(request);
    if (body instanceof Response) return body;
    if (typeof body.active !== "boolean") {
      return errorResponse(400, "bad_request", "active must be a boolean");
    }
    setRemoteTokenActive(id, body.active);
    if (!body.active) cancelRemoteJobsForToken(id, "token_deactivated");
    audit(
      "token",
      body.active
        ? "Turned a remote review token on"
        : "Turned a remote review token off",
      { target: row.name },
    );
    return Response.json({ ok: true });
  }

  if (request.method === "DELETE") {
    cancelRemoteJobsForToken(id, "token_deleted");
    deleteRemoteToken(id);
    audit("token", "Deleted a remote review token", { target: row.name });
    return new Response(null, { status: 204 });
  }

  return errorResponse(404, "not_found", `no route for ${url.pathname}`);
}
