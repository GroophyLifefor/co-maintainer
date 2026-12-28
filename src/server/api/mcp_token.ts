/** The signed in user's own MCP token (the enterprise `rbac` module):
 * `POST /api/account/mcp-token` makes one in place of the one they had and
 * answers with it, the only time it is shown. `DELETE` revokes it. */
import { removeMcpToken, saveMcpToken } from "../../../ee/rbac/mcp_token.ts";
import { readConfig } from "../../config.ts";
import { audit } from "../../services/audit.ts";
import {
  generateUserMcpToken,
  hashRemoteBearerToken,
} from "../../services/remote_tokens.ts";
import { errorResponse } from "../errors.ts";

export const MCP_OFF = "MCP is turned off on this server. Ask an admin.";

export async function handleMcpTokenRoute(
  request: Request,
  userId: number,
): Promise<Response | undefined> {
  if (request.method === "POST") {
    if (readConfig().coMaintainerMcpAccess !== true) {
      return errorResponse(403, "mcp_off", MCP_OFF);
    }
    const token = generateUserMcpToken();
    saveMcpToken(userId, await hashRemoteBearerToken(token));
    audit("token", "Created their own MCP token");
    return Response.json({ token }, { status: 201 });
  }
  if (request.method === "DELETE") {
    if (removeMcpToken(userId)) audit("token", "Revoked their own MCP token");
    return new Response(null, { status: 204 });
  }
  return undefined;
}
