import { errorResponse } from "../errors.ts";
import { RepoNotFound } from "../../services/dashboard.ts";
import {
  addRepo,
  changeRepoSettings,
  clearKnowledge,
  listPulls,
  listRepos,
  previewPolicy,
  previewRepo,
  readKnowledge,
  readPull,
  readRepo,
  remakeKnowledge,
  removeRepo,
  resumeReviews,
  reviewPull,
  type GithubAppKey,
} from "./repos_routes.ts";

const REPO =
  /^\/api\/repos\/([^/]+)\/([^/]+)(?:\/(remake|resume|knowledge|pulls)(?:\/(\d+)(?:\/(review))?)?)?$/;

export async function handleReposRoute(
  request: Request,
  url: URL,
  githubApp?: GithubAppKey,
): Promise<Response> {
  const { pathname } = url;
  const { method } = request;
  if (pathname === "/api/repos" && method === "GET") return listRepos(url);
  if (pathname === "/api/repos/policy-preview" && method === "POST") {
    return previewPolicy(request);
  }
  if (pathname === "/api/repos/preview" && method === "POST") {
    return previewRepo(request, githubApp);
  }
  if (pathname === "/api/repos" && method === "POST") {
    return addRepo(request, githubApp);
  }

  const match = REPO.exec(pathname);
  if (!match) {
    return errorResponse(404, "not_found", `no route for ${pathname}`);
  }
  const fullName = `${decodeURIComponent(match[1])}/${decodeURIComponent(match[2])}`;
  const sub = match[3];
  const pr = match[4] ? Number(match[4]) : undefined;
  const action = match[5];

  // Awaited here, so a handler's error is answered by the catch below.
  try {
    if (!sub && method === "GET") return readRepo(fullName);
    if (!sub && method === "PATCH") {
      return await changeRepoSettings(request, fullName);
    }
    if (!sub && method === "DELETE") return removeRepo(fullName);
    if (sub === "resume" && method === "POST") return resumeReviews(fullName);
    if (sub === "remake" && method === "POST") return remakeKnowledge(fullName);
    if (sub === "knowledge" && method === "GET") {
      return await readKnowledge(fullName);
    }
    if (sub === "knowledge" && method === "DELETE") {
      return await clearKnowledge(fullName, url);
    }
    if (sub === "pulls" && pr && action === "review" && method === "POST") {
      return await reviewPull(request, fullName, pr);
    }
    if (sub === "pulls" && pr && method === "GET") {
      return readPull(fullName, pr);
    }
    if (sub === "pulls" && method === "GET") return listPulls(fullName, url);
  } catch (error) {
    if (error instanceof RepoNotFound) {
      return errorResponse(404, "not_found", error.message);
    }
    return errorResponse(422, "setup_incomplete", String(error));
  }

  return errorResponse(404, "not_found", `no route for ${pathname}`);
}
