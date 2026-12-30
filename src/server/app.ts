/** `createApp(deps).fetch(request)`, no port, no sockets, so it is testable
 * with a plain `Request`. */
import { VERSION } from "../version.ts";
import { errorResponse } from "./errors.ts";
import { withSecurityHeaders } from "./security_headers.ts";
import { notFoundFocus } from "./pages/layout.ts";
import { readBoundedJson } from "../remote/server/body.ts";
import {
  hasCsrfHeader,
  login,
  logout,
  readSessionToken,
  sessionCookieHeader,
  verifySession,
} from "./auth.ts";
import { memoryPasswordStore } from "./auth.ts";
import { type AuthOverrides, liveAuth } from "./live_auth.ts";
import {
  clientAddress,
  forwardedHttps,
  warnUntrustedProxy,
} from "./proxy_headers.ts";
import type { AuthMethods, PasswordStore } from "./auth.ts";
import {
  aiConfigured,
  githubAccessConfigured,
  readConfig,
  resolveAppPrivateKey,
} from "../config.ts";
import { getAppDb } from "../store/app_db.ts";
import { listJobs } from "../store/jobs.ts";
import { handleJobsRoute } from "./api/jobs.ts";
import { handleReposRoute } from "./api/repos.ts";
import { searchAll } from "../services/search.ts";
import { allowsPage } from "./allows.ts";
import { navCounts } from "../services/nav_counts.ts";
import {
  setLicenseBannerSource,
  setNavSource,
  setOpenModulesSource,
} from "./pages/layout.ts";
import type { PublicKeys } from "../../ee/license/format.ts";
import { peekLicenseState } from "../../ee/license/bind.ts";
import { licenseView } from "../../ee/license/view.ts";
import { handleKnowledgeRoute } from "./api/knowledge.ts";
import { handleInstallationsRoute } from "./api/installations.ts";
import { handleSettingsRoute } from "./api/settings.ts";
import { handleUsersRoute } from "./api/users.ts";
import { handleTeamsRoute } from "./api/teams.ts";
import { handleMcpTokenRoute } from "./api/mcp_token.ts";
import { rbacOpen } from "../services/github_account.ts";
import { handleActivityRoute } from "./api/activity.ts";
import { handleAnalyticsRoute } from "./api/analytics.ts";
import { handleRemoteTokensRoute } from "./api/remote_tokens.ts";
import { handleUpdateRoute } from "./api/update.ts";
import { handleLicenseRoute } from "./api/license.ts";
import type { EeManifestSource } from "../../ee/license/ee_check.ts";
import { handleExtensionsRoute } from "./api/extensions.ts";
import { handleFindingsRoute } from "./api/findings.ts";
import { handleRemoteRoute } from "../remote/server/routes.ts";
import { handleWebhookRequest } from "./webhook/index.ts";
import { handlePageRequest } from "./pages/router.ts";
import { audit, inAuditScope, setAuditActor } from "../services/audit.ts";
import type { Sees } from "../../ee/rbac/can.ts";
import { authorize, userSeesRepo } from "./permit.ts";
import { inPermitScope } from "./allows.ts";
import {
  linkingUser,
  passwordRefused,
  ROLES_REFUSAL,
  unlinkGithub,
} from "../services/github_account.ts";
import { createPublicRepos } from "../services/repo_access.ts";

/** `password` seeds an in-memory store. `serve` passes `passwordStore` so the
 * password lives in config.json instead. */
export type AppDeps = {
  password: string;
  passwordStore?: PasswordStore;
  webhookUrl?: string;
  /** `--webhook-url` or `CM_WEBHOOK_URL`, which win over the saved value. */
  webhookUrlOverride?: string;
  webhookUrlOverrideName?: string;
  secureCookie?: boolean;
  /** The port `serve` is listening on, shown on the Server page. */
  port?: number;
  /** Behind a reverse proxy this process trusts, the client address and the
   * scheme come from `x-forwarded-for` and `x-forwarded-proto`. */
  trustProxy?: boolean;
  /** `CM_LOGIN_HINT`, shown on the sign-in page in place of the default
   * "printed when serve started" line. */
  loginHint?: string;
  inject500?: boolean;
  /** Exposes the internal `/__ui` component gallery. `serve --debug` /
   * `CM_DEBUG=1` sets it. */
  debug?: boolean;
  /** Defaults to password-only when omitted, matching every caller that
   * pre-dates GitHub sign-in. */
  auth?: AuthMethods;
  githubOAuth?: { clientId: string; clientSecret: string; allowedUser: string };
  /** Set by `serve`: sign-in methods are read from config.json on every
   * request, with these flag values winning. */
  authOverrides?: AuthOverrides;
  /** Tests only: the keys license files are checked against. `serve` never
   * sets it, so a running server trusts the keys built into it. */
  licenseKeys?: PublicKeys;
  /** Tests only: where `ee/` and its manifest key come from. */
  eeManifest?: EeManifestSource;
  /** Tests only: with the `rbac` module, whether a user can see a repository.
   * Defaults to what GitHub lets their linked account access. */
  sees?: Sees;
  /** Tests only: stands in for the read of `app.db` behind `/api/health`. */
  healthRead?: () => Promise<unknown>;
};

export type App = {
  fetch(request: Request, remoteAddr?: string): Promise<Response>;
};

/** The requests that sign in, each counted by the lockout. */
const LOGIN_PATHS = ["/api/login", "/login", "/login/link"];

function setupStatus() {
  const config = readConfig();
  const ai = aiConfigured(config);
  const github = githubAccessConfigured(config);
  const app = Boolean(config.githubAppId && resolveAppPrivateKey(config));
  const missing = [
    !ai && "ai",
    !github && "github",
    !app && "github app",
  ].filter((item): item is string => Boolean(item));
  return { setup: { ai, github, app }, missing };
}

async function requireSession(
  request: Request,
): Promise<{ username: string } | undefined> {
  const token = readSessionToken(request);
  if (!token) return undefined;
  return await verifySession(token);
}

async function handleLogin(
  request: Request,
  deps: AppDeps,
  passwords: PasswordStore,
  ip: string,
): Promise<Response> {
  if (liveAuth(deps).auth.password === false) {
    return errorResponse(
      403,
      "password_disabled",
      "password sign-in is disabled",
    );
  }
  const parsed = await readBoundedJson(request, 64 * 1024);
  if (!parsed.ok) {
    return errorResponse(parsed.status, parsed.code, parsed.message);
  }
  const body = parsed.value as { password?: unknown };
  const result = await login(String(body.password ?? ""), passwords, ip);
  if (!result) return errorResponse(401, "unauthorized", "wrong password");
  if (passwordRefused(deps.licenseKeys)) {
    await logout(result.token);
    return errorResponse(403, "forbidden", ROLES_REFUSAL);
  }
  audit("sign-in", "Signed in with the password", { actor: result.username });
  return Response.json(result, {
    headers: {
      "set-cookie": sessionCookieHeader(
        result.token,
        Boolean(deps.secureCookie),
      ),
    },
  });
}

async function handleLogout(request: Request): Promise<Response> {
  const token = readSessionToken(request);
  if (token) await logout(token);
  return new Response(null, { status: 204 });
}

const HEALTH_LIMIT_MS = 2_000;

/** One row from `app.db`. The call is synchronous, so no timer can cut it
 * short: the wait for a lock is what gets the limit. */
async function readAppDb(): Promise<void> {
  const db = getAppDb();
  const previous = db.prepare<{ timeout: number }>("PRAGMA busy_timeout").get();
  db.exec(`PRAGMA busy_timeout = ${HEALTH_LIMIT_MS}`);
  try {
    db.prepare("SELECT 1 FROM jobs LIMIT 1").get();
  } finally {
    db.exec(`PRAGMA busy_timeout = ${previous?.timeout ?? 0}`);
  }
}

/** 503 when the database cannot be read, so the Docker health check, which
 * looks only at the status, fails. The driver's error text stays out of the
 * body: the route needs no sign-in. */
async function health(read: () => Promise<unknown>): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("health read timed out")),
          HEALTH_LIMIT_MS,
        );
      }),
    ]);
    const queue = {
      queued: listJobs({ status: "queued" }).length,
      running: listJobs({ status: "running" }).length,
    };
    return Response.json({ ok: true, version: VERSION, queue, db: "ok" });
  } catch {
    return Response.json(
      { ok: false, reason: "database unavailable" },
      { status: 503 },
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Read per request so credentials saved from the dashboard take effect
 * without restarting `serve`. */
function liveGithubConfig() {
  const config = readConfig();
  const privateKeyPem = resolveAppPrivateKey(config);
  return {
    githubApp:
      config.githubAppId && privateKeyPem
        ? {
            appId: config.githubAppId,
            privateKeyPem,
          }
        : undefined,
    webhookSecret: config.githubWebhookSecret,
  };
}

/** What `createApp` builds once and every request reads. */
type AppContext = {
  deps: AppDeps;
  passwords: PasswordStore;
  publicRepos: ReturnType<typeof createPublicRepos>;
};

type GithubApp = ReturnType<typeof liveGithubConfig>["githubApp"];

/** What the steps below read off one request before any route is chosen. A
 * login that shows a proxy this process does not trust is named here. */
function requestFacts(deps: AppDeps, request: Request, socketAddress: string) {
  const url = new URL(request.url);
  const remoteAddr = deps.trustProxy
    ? clientAddress(request, socketAddress)
    : socketAddress;
  const secureCookie =
    Boolean(deps.secureCookie) ||
    (Boolean(deps.trustProxy) && forwardedHttps(request));
  const { githubApp, webhookSecret } = liveGithubConfig();
  const mutating = ["POST", "PATCH", "PUT", "DELETE"].includes(request.method);

  if (
    !deps.trustProxy &&
    request.method === "POST" &&
    LOGIN_PATHS.includes(url.pathname)
  ) {
    warnUntrustedProxy(request);
  }
  return {
    url,
    remoteAddr,
    secureCookie,
    githubApp,
    webhookSecret,
    mutating,
  };
}

type RequestFacts = ReturnType<typeof requestFacts>;

/** The routes that need no sign-in and no permission. */
async function openRoute(
  deps: AppDeps,
  request: Request,
  url: URL,
  webhookSecret: string | undefined,
): Promise<Response | undefined> {
  if (url.pathname === "/api/health" && request.method === "GET") {
    return await health(deps.healthRead ?? readAppDb);
  }

  if (url.pathname === "/github/webhook" && request.method === "POST") {
    return await handleWebhookRequest(request, webhookSecret);
  }
  return undefined;
}

/** With the rbac module, the route's permission is asked here, before any
 * handler runs (`./permit.ts`). */
async function permissionRefusal(
  context: AppContext,
  request: Request,
  url: URL,
  githubApp: GithubApp,
): Promise<Response | undefined> {
  return await authorize(
    request,
    url,
    async () => (await requireSession(request))?.username,
    { ...context.deps, githubApp, publicRepos: context.publicRepos },
  );
}

async function pageRoute(
  context: AppContext,
  request: Request,
  facts: RequestFacts,
) {
  const { deps, passwords } = context;
  return await handlePageRequest(
    request,
    {
      ...deps,
      githubApp: facts.githubApp,
      passwordStore: passwords,
      secureCookie: facts.secureCookie,
      trustProxy: deps.trustProxy,
    },
    facts.remoteAddr,
  );
}

async function remoteRoute(
  context: AppContext,
  request: Request,
  facts: RequestFacts,
): Promise<Response> {
  const { deps, publicRepos } = context;
  const { url, remoteAddr, githubApp } = facts;
  return await handleRemoteRoute(request, url, remoteAddr, {
    open: () => rbacOpen(deps.licenseKeys),
    sees: (userId, repo) =>
      userSeesRepo(userId, repo, { ...deps, githubApp, publicRepos }),
  });
}

/** The routes about the signed-in account, and the users and teams. */
async function accountRoute(
  deps: AppDeps,
  request: Request,
  url: URL,
  session: { username: string },
): Promise<Response | undefined> {
  if (url.pathname === "/api/logout" && request.method === "POST") {
    return await handleLogout(request);
  }
  if (url.pathname === "/api/me" && request.method === "GET") {
    return Response.json({
      username: session.username,
      ...setupStatus(),
    });
  }
  if (url.pathname === "/api/account/github" && request.method === "DELETE") {
    const userId = linkingUser(session.username, deps.licenseKeys);
    if (userId !== undefined) {
      unlinkGithub(userId);
      audit("sign-in", "Unlinked the GitHub account");
      return new Response(null, { status: 204 });
    }
  }
  if (url.pathname === "/api/account/mcp-token") {
    const userId = linkingUser(session.username, deps.licenseKeys);
    const handled =
      userId === undefined
        ? undefined
        : await handleMcpTokenRoute(request, userId);
    if (handled) return handled;
  }
  if (url.pathname.startsWith("/api/users") && rbacOpen(deps.licenseKeys)) {
    const handled = await handleUsersRoute(request, url, liveAuth(deps).auth);
    if (handled) return handled;
  }
  if (url.pathname.startsWith("/api/teams") && rbacOpen(deps.licenseKeys)) {
    const handled = await handleTeamsRoute(request, url);
    if (handled) return handled;
  }
  return undefined;
}

/** The routes over the product's data. Anything left is not a route. */
async function dataRoute(
  context: AppContext,
  request: Request,
  facts: RequestFacts,
): Promise<Response> {
  const { deps, passwords } = context;
  const { url, remoteAddr, githubApp } = facts;
  if (url.pathname === "/api/search" && request.method === "GET") {
    return Response.json(
      searchAll(url.searchParams.get("q") ?? "", allowsPage),
    );
  }
  if (url.pathname.startsWith("/api/jobs")) {
    return handleJobsRoute(request, url);
  }
  if (url.pathname.startsWith("/api/repos")) {
    return await handleReposRoute(request, url, githubApp);
  }
  if (url.pathname === "/api/knowledge") {
    return await handleKnowledgeRoute(request, url);
  }
  if (url.pathname === "/api/installations") {
    return await handleInstallationsRoute(request, githubApp);
  }
  if (url.pathname.startsWith("/api/findings/")) {
    const handled = await handleFindingsRoute(request, url);
    if (handled) return handled;
  }
  if (url.pathname.startsWith("/api/extensions")) {
    const handled = await handleExtensionsRoute(request, url);
    if (handled) return handled;
  }
  if (url.pathname.startsWith("/api/settings")) {
    return await handleSettingsRoute(
      request,
      url,
      deps,
      passwords,
      remoteAddr,
      deps,
    );
  }
  if (url.pathname.startsWith("/api/activity")) {
    return await handleActivityRoute(request, url);
  }
  if (url.pathname === "/api/analytics") {
    return handleAnalyticsRoute(request, url);
  }
  if (url.pathname.startsWith("/api/remote-tokens")) {
    return await handleRemoteTokensRoute(request, url);
  }
  if (url.pathname === "/api/license") {
    return await handleLicenseRoute(
      request,
      url,
      deps.licenseKeys,
      Date.now,
      deps.eeManifest,
    );
  }
  if (url.pathname === "/api/update" || url.pathname === "/api/whats-new") {
    return await handleUpdateRoute(request, url);
  }

  return errorResponse(404, "not_found", `no route for ${url.pathname}`);
}

/** `/api/`: the CSRF header for a change, then signing in, then a session for
 * everything else. */
async function apiRoute(
  context: AppContext,
  request: Request,
  facts: RequestFacts,
): Promise<Response> {
  const { deps, passwords } = context;
  const { url, remoteAddr, secureCookie, mutating } = facts;
  if (mutating && !hasCsrfHeader(request)) {
    return errorResponse(
      403,
      "csrf",
      `every mutating request needs the X-Requested-With header`,
    );
  }

  if (url.pathname === "/api/login" && request.method === "POST") {
    return await handleLogin(
      request,
      { ...deps, secureCookie },
      passwords,
      remoteAddr,
    );
  }

  const session = await requireSession(request);
  if (!session) {
    return errorResponse(401, "unauthorized", "sign in required");
  }
  setAuditActor(session.username);

  if (deps.inject500 && mutating && url.pathname !== "/api/login") {
    return errorResponse(500, "injected", "The request failed.");
  }

  const account = await accountRoute(deps, request, url, session);
  if (account) return account;
  return await dataRoute(context, request, facts);
}

function notFound(request: Request, url: URL): Response {
  if (request.headers.get("accept")?.includes("text/html")) {
    return notFoundFocus();
  }
  return errorResponse(404, "not_found", `no route for ${url.pathname}`);
}

/** One request, step by step. The first step that answers ends it. */
async function handleRequest(
  context: AppContext,
  request: Request,
  socketAddress = "unknown",
): Promise<Response> {
  const facts = requestFacts(context.deps, request, socketAddress);
  const { url, githubApp, webhookSecret } = facts;

  const open = await openRoute(context.deps, request, url, webhookSecret);
  if (open) return open;

  const refused = await permissionRefusal(context, request, url, githubApp);
  if (refused) return refused;

  const page = await pageRoute(context, request, facts);
  if (page) return page;

  if (url.pathname.startsWith("/api/remote/")) {
    return await remoteRoute(context, request, facts);
  }
  if (url.pathname.startsWith("/api/")) {
    return await apiRoute(context, request, facts);
  }
  return notFound(request, url);
}

export function createApp(deps: AppDeps): App {
  const passwords = deps.passwordStore ?? memoryPasswordStore(deps.password);
  setNavSource(() => navCounts(deps));
  setOpenModulesSource(
    () =>
      peekLicenseState(getAppDb(), Date.now(), deps.licenseKeys)?.modules ?? [],
  );
  setLicenseBannerSource(
    () =>
      licenseView(peekLicenseState(getAppDb(), Date.now(), deps.licenseKeys))
        .banner,
  );
  const publicRepos = createPublicRepos();
  const context: AppContext = { deps, passwords, publicRepos };
  // Each request has room for its signed-in user, so the audit log can name
  // who did what without passing the session to every handler.
  return {
    fetch: async (request, socketAddress) =>
      withSecurityHeaders(
        await inAuditScope(() =>
          inPermitScope(() => handleRequest(context, request, socketAddress)),
        ),
      ),
  };
}
