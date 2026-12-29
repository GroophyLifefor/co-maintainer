import { listReturnedRepos } from "../../store/repos.ts";
import { liveWebhookUrl } from "../webhook_url.ts";
import { type AuthOverrides, liveAuth } from "../live_auth.ts";
import {
  clearOauthStateCookieHeader,
  clearSessionCookieHeader,
  createSession,
  login,
  loginWithLink,
  recordAuthFailure,
  logout,
  oauthStateCookieHeader,
  randomToken,
  readOauthState,
  readSessionToken,
  sessionCookieHeader,
  USERNAME,
  verifySession,
} from "../auth.ts";
import type { AuthMethods, PasswordStore } from "../auth.ts";
import {
  type GithubClientCredentials,
  githubAuthorizeUrl,
  githubUserFromCode,
} from "../../github/oauth.ts";
import {
  githubClient,
  githubLinkOf,
  linkGithub,
  linkingUser,
  passwordRefused,
  rbacOpen,
  ROLES_REFUSAL,
  rolesOff,
} from "../../services/github_account.ts";
import {
  admitUser,
  hasUsers,
  isAdminAccount,
  listUserDetails,
  type ListedUser,
  restorePasswordAdmin,
} from "../../../ee/rbac/users.ts";
import { deleteSessionsOf } from "../../store/sessions.ts";
import { allows } from "../allows.ts";
import { renderUsers } from "./users.ts";
import { renderTeam, renderTeams } from "./teams.ts";
import { listTeams, type Team } from "../../../ee/rbac/teams.ts";
import { repoView } from "../../util/repo_scope.ts";
import { refreshRepoAccess } from "../../services/repo_access.ts";
import { LINK_ERRORS, type LinkError, renderAccount } from "./account.ts";
import { mcpTokenCreatedAt } from "../../../ee/rbac/mcp_token.ts";
import { readBoundedUtf8 } from "../../remote/server/body.ts";
import { handleClient, handleLogo, handleStyles } from "../assets.ts";
import {
  activityFeed,
  findingsList,
  listReposForHome,
  prDetail,
  repoKnowledge,
  RepoNotFound,
  repoOverview,
  repoPulls,
  repoPushes,
  repoRemoteReviews,
  runningJobs,
  skippedDeliveries,
  statsForRange,
  usageExportRows,
} from "../../services/dashboard.ts";
import { escapeHtml, html, notFound } from "./layout.ts";
import { formatCostTotal } from "./cost.ts";
import { readConfig, writeUserConfig } from "../../config.ts";
import {
  audit,
  setAuditActor,
  settingChanges,
  settingsSnapshot,
} from "../../services/audit.ts";
import { type UserConfig } from "../../config.ts";
import {
  appNameProblem,
  beginManifestState,
  buildAppManifest,
  consumeManifestState,
  convertManifest,
} from "../../github/app_manifest.ts";
import {
  LOGIN_LINK_HEADERS,
  renderHome,
  renderMemberHome,
  renderLogin,
  renderLoginLink,
} from "./home.ts";
import { renderSetup } from "./setup.ts";
import { renderAddRepo } from "./add_repo.ts";
import { renderRepo } from "./repo.ts";
import { renderRoles } from "./roles.ts";
import { RBAC_MODULE } from "../../../ee/rbac/users.ts";
import { renderRepoPulls } from "./repo_prs.ts";
import { renderRepoRemote } from "./repo_remote.ts";
import {
  commitWatchCard,
  commitWatchStatus,
  renderRepoPushes,
} from "./repo_pushes.ts";
import { watchStatus } from "../../services/watch_status.ts";
import { defaultBranchForRepo } from "../../remote/server/routes.ts";
import { renderPr } from "./pr.ts";
import {
  FINDINGS_PER_PAGE,
  findingFilter,
  parseFindingQuery,
  renderFindings,
} from "./findings.ts";
import { daysAgoIso } from "../../util/time.ts";
import { renderKnowledge } from "./knowledge.ts";
import { renderRepoSettings } from "./repo_settings.ts";
import { renderJob } from "./activity.ts";
import { renderActivity } from "./activity_list.ts";
import {
  ACTIVITY_PER_PAGE,
  activityStoreFilter,
  parseActivityQuery,
} from "./activity_query.ts";
import { renderAnalytics } from "./analytics.ts";
import { parseUsageQuery } from "./usage_query.ts";
import { renderLicense } from "./license.ts";
import { getAppDb } from "../../store/app_db.ts";
import {
  peekLicenseState,
  readInstallId,
  readLicenseState,
} from "../../../ee/license/bind.ts";
import { licenseView } from "../../../ee/license/view.ts";
import { readEeNote } from "../../../ee/license/ee_check.ts";
import {
  AUDIT_PER_PAGE,
  parseAuditQuery,
  renderAudit,
  renderAuditClosed,
} from "./audit.ts";
import { requireModule } from "../../../ee/license/gate.ts";
import { auditActors, listAudit } from "../../store/audit.ts";
import { usageCsv } from "./usage_csv.ts";
import { renderSettings, renderSettingsPage } from "./settings.ts";
import type { SettingsSection } from "./settings.ts";
import { renderCatalog } from "./catalog.ts";
import {
  getRepo,
  listActiveRepos,
  listVisibleRepos,
} from "../../store/repos.ts";
import { activityStamp } from "../../store/activity.ts";
import { cacheGet } from "../../store/cache_db.ts";
import { getJob } from "../../store/jobs.ts";
import { getLogsSince } from "../../services/jobs.ts";
import { listInstallationsWithRepos } from "../../github/app.ts";
import {
  cachedOpenPulls,
  cachedOpenPullTitle,
  fetchPullTitle,
} from "../../github/open_pulls_cache.ts";
import { getPullTitle, rememberPullTitle } from "../../store/pull_titles.ts";
import type { OpenPull } from "../../github/app.ts";
import { setupChecklist } from "../../services/setup_checklist.ts";
import {
  appReady,
  filterRepoList,
  repoState,
} from "../../services/repo_list.ts";

export type PageDeps = {
  licenseKeys?: import("../../../ee/license/format.ts").PublicKeys;
  eeManifest?: import("../../../ee/license/ee_check.ts").EeManifestSource;
  passwordStore: PasswordStore;
  webhookUrl?: string;
  webhookUrlOverride?: string;
  webhookUrlOverrideName?: string;
  secureCookie?: boolean;
  githubApp?: { appId: string; privateKeyPem: string };
  auth?: AuthMethods;
  githubOAuth?: { clientId: string; clientSecret: string; allowedUser: string };
  authOverrides?: AuthOverrides;
  /** Behind a reverse proxy this process trusts, absolute URLs are built
   * from `x-forwarded-host` and `x-forwarded-proto`. */
  trustProxy?: boolean;
  /** The port `serve` is listening on, shown on the Server page. */
  port?: number;
  /** `CM_LOGIN_HINT`, shown on the sign-in page in place of the default
   * "printed when serve started" line. */
  loginHint?: string;
  /** `serve --debug` / `CM_DEBUG=1`: exposes the internal `/__ui` component
   * gallery. Off by default so a normal server never serves it. */
  debug?: boolean;
};

/** The address a CI step reaches this server at: the saved webhook URL's
 * origin, otherwise the address this page was opened at. */
function serverOrigin(webhookUrl: string, url: URL): string {
  try {
    if (webhookUrl) return new URL(webhookUrl).origin;
  } catch {
    // fall through to the page's own origin
  }
  return url.origin;
}

const REPO =
  /^\/repos\/([^/]+)\/([^/]+)(?:\/(pulls|findings|knowledge|settings|remote|pushes)(?:\/(\d+))?)?$/;

/** Matches a repository page URL. Only `pulls` is keyed by a number, so a stray
 * suffix such as `/repos/o/r/remote/7` must fall through to a 404 rather than
 * render the listing and silently drop the number. */
function matchRepo(pathname: string): RegExpExecArray | null {
  const match = REPO.exec(pathname);
  if (match && match[4] && match[3] !== "pulls") return null;
  return match;
}

export async function handlePageRequest(
  request: Request,
  deps: PageDeps,
  ip: string,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const file = await handleStaticFile(request, url);
  if (file) return file;
  if (url.pathname === "/dashboard") {
    return Response.redirect(`${url.origin}/`, 303);
  }

  const live = liveAuth(deps);
  const open = await handlePublicPage(request, url, deps, ip, live);
  if (open) return open;

  const session = await sessionOf(request);
  if (!session) return redirectToLogin(url);

  const username = session.username;
  setAuditActor(username);
  try {
    return await handleSignedInPage({ request, url, deps, live, username });
  } catch (error) {
    if (error instanceof RepoNotFound) {
      return notFound(
        username,
        `That repository is not on this server.`,
        undefined,
      );
    }
    throw error;
  }
}

async function handleStaticFile(
  request: Request,
  url: URL,
): Promise<Response | undefined> {
  if (url.pathname === "/styles.css" && request.method === "GET") {
    return await handleStyles();
  }
  if (url.pathname === "/client.js" && request.method === "GET") {
    return await handleClient();
  }
  if (url.pathname === "/logo.png" && request.method === "GET") {
    return await handleLogo();
  }
  return undefined;
}

/** The pages served without a session. `undefined` means the path is not one
 * of them. */
async function handlePublicPage(
  request: Request,
  url: URL,
  deps: PageDeps,
  ip: string,
  live: ReturnType<typeof liveAuth>,
): Promise<Response | undefined> {
  const auth = live.auth;
  const githubOAuth = live.githubOAuth;

  if (url.pathname === "/login" && request.method === "GET") {
    return await handleLoginPage(request, url, deps, auth);
  }
  if (url.pathname === "/login" && request.method === "POST") {
    return await handleLoginForm(request, deps, ip, auth);
  }
  if (url.pathname === "/login/link" && request.method === "GET") {
    return renderLoginLink();
  }
  if (url.pathname === "/login/link" && request.method === "POST") {
    return await handleLoginLink(request, url, deps, ip);
  }
  if (url.pathname === "/auth/github" && request.method === "GET") {
    return beginGithubSignIn(request, url, deps, auth, githubOAuth);
  }
  if (url.pathname === "/auth/github/link" && request.method === "GET") {
    return await beginGithubLink(request, url, deps, githubOAuth);
  }
  if (url.pathname === "/auth/github/callback" && request.method === "GET") {
    return await handleGithubReturn(request, url, deps, auth, githubOAuth);
  }
  if (url.pathname === "/logout" && request.method === "POST") {
    return await handleLogout(request, deps);
  }
  return undefined;
}

async function handleLoginPage(
  request: Request,
  url: URL,
  deps: PageDeps,
  auth: AuthMethods,
): Promise<Response> {
  const session = await sessionOf(request);
  if (session) return Response.redirect(`${url.origin}/`, 303);
  return renderLogin({
    next: safeNext(url.searchParams.get("next")),
    error: url.searchParams.get("error") ?? undefined,
    showPassword: auth.password,
    showGithub: auth.github,
    adminsOnly: rolesOff(deps.licenseKeys),
    hint: deps.loginHint,
  });
}

function githubSignInDisabled(): Response {
  return new Response("GitHub sign-in is not enabled.", { status: 404 });
}

function beginGithubSignIn(
  request: Request,
  url: URL,
  deps: PageDeps,
  auth: AuthMethods,
  githubOAuth: GithubClientCredentials | undefined,
): Response {
  if (!auth.github || !githubOAuth) return githubSignInDisabled();
  const next = safeNext(url.searchParams.get("next"));
  const state = randomToken();
  const authorizeUrl = githubAuthorizeUrl(
    githubOAuth.clientId,
    githubCallbackUrl(request, url, deps),
    state,
  );
  return new Response(null, {
    status: 303,
    headers: {
      location: authorizeUrl,
      "set-cookie": oauthStateCookieHeader(
        state,
        next,
        Boolean(deps.secureCookie),
      ),
    },
  });
}

/** Linking comes back to the same address as signing in, the only one the
 * GitHub App lists. Its `state` says which of the two this is. */
async function handleGithubReturn(
  request: Request,
  url: URL,
  deps: PageDeps,
  auth: AuthMethods,
  githubOAuth: PageDeps["githubOAuth"],
): Promise<Response> {
  if (url.searchParams.get("state")?.startsWith(LINK_STATE)) {
    return await finishGithubLink(request, url, deps, githubOAuth);
  }
  if (!auth.github || !githubOAuth) return githubSignInDisabled();
  return await handleGithubCallback(request, url, githubOAuth, deps);
}

async function handleLogout(
  request: Request,
  deps: PageDeps,
): Promise<Response> {
  const token = readSessionToken(request);
  if (token) await logout(token);
  return new Response(null, {
    status: 303,
    headers: {
      location: "/login",
      "set-cookie": clearSessionCookieHeader(Boolean(deps.secureCookie)),
    },
  });
}

/** What a request without a session gets: a page sends it to sign in, any
 * other path is left to the caller. */
function redirectToLogin(url: URL): Response | undefined {
  if (!isPagePath(url.pathname)) return undefined;
  const next = encodeURIComponent(url.pathname + url.search);
  return Response.redirect(`${url.origin}/login?next=${next}`, 303);
}

type SignedInPage = {
  request: Request;
  url: URL;
  deps: PageDeps;
  live: ReturnType<typeof liveAuth>;
  username: string;
};

async function handleSignedInPage(
  page: SignedInPage,
): Promise<Response | undefined> {
  const { request, url } = page;
  const path = url.pathname;
  const get = request.method === "GET";

  if (path === "/__ui" && get) return handleCatalogPage(page);
  if (path === "/" && get) return handleHomePage(page);
  if (path === "/setup" && get) return handleSetupPage(page);
  if (path === "/repos/new" && get) return await handleAddRepoPage(page);
  if (path === "/github/app-manifest" && request.method === "POST") {
    return await beginAppManifest(request, url, page.deps);
  }
  if (path === "/github/app-manifest/callback" && get) {
    return await finishAppManifest(request, url);
  }
  if (path === "/activity" && get) return handleActivityPage(page);
  const jobMatch = /^\/activity\/([^/]+)$/.exec(path);
  if (jobMatch && get) return handleJobPage(page, jobMatch[1]);
  if (path === "/findings" && get) return handleFindingsPage(page);
  if (path === "/analytics" && get) {
    return Response.redirect(`${url.origin}/usage${url.search}`, 303);
  }
  if (path === "/usage" && get) return handleUsagePage(page);
  if (path === "/usage/export.csv" && get) return handleUsageExport(page);
  if (path === "/settings" && get) return handleSettingsHome(page);
  if (path === "/settings/license" && get) return handleLicensePage(page);
  if (path === "/settings/audit" && get) return handleAuditPage(page);
  if (path === "/settings/users" && get) return handleUsersPage(page);
  const teamPath = /^\/settings\/teams(?:\/(\d+))?$/.exec(path);
  if (teamPath && get) {
    return teamsPage(page.username, path, teamPath[1], page.deps.licenseKeys);
  }
  if (path === "/settings/account" && get) return await handleAccountPage(page);
  if (path === "/settings/roles" && get) return handleRolesPage(page);
  const settingsMatch = /^\/settings\/([a-z-]+)$/.exec(path);
  if (settingsMatch && get) {
    return handleSettingsSection(page, settingsMatch[1] as SettingsSection);
  }

  const match = matchRepo(path);
  if (match && get) return await handleRepoPage(page, match);
  return unknownPath(page);
}

/** The answer for a path no page takes. API paths are left to the caller. */
function unknownPath({ url, username }: SignedInPage): Response | undefined {
  if (url.pathname.startsWith("/api/")) return undefined;
  return nothingAt(username, url.pathname);
}

function nothingAt(username: string, pathname: string): Response {
  return notFound(username, `Nothing is at ${pathname}.`, undefined);
}

function handleCatalogPage({ deps }: SignedInPage): Response | undefined {
  if (!deps.debug) return undefined;
  return renderCatalog();
}

function handleHomePage({ url, deps, username }: SignedInPage): Response {
  const config = readConfig();
  const all = listReposForHome();
  const ready = appReady();
  const q = url.searchParams.get("q") ?? "";
  const view = repoView();
  if (view) {
    // Without a working link there is no list to show: the Account page
    // is where the user links one.
    if (!view.linked) {
      return new Response(null, {
        status: 303,
        headers: { location: `${url.origin}/settings/account` },
      });
    }
    const needle = q.trim().toLowerCase();
    return renderMemberHome(
      username,
      all
        .filter((item) => item.repo.full_name.toLowerCase().includes(needle))
        .map((item) => ({
          fullName: item.repo.full_name,
          reviews: String(item.stats.completed),
          failed: item.openFailures,
          role: view.led.has(item.repo.full_name.toLowerCase())
            ? "Lead"
            : "Member",
        })),
      { q, total: all.length },
    );
  }
  const status = url.searchParams.get("status") ?? "all";
  return renderHome(
    username,
    filterRepoList(all, { q, status }, ready).map((item) =>
      toHomeRow(item, ready),
    ),
    setupChecklist(liveWebhookUrl(config, deps)),
    {
      q,
      status,
      total: all.length,
      reviewing: all.filter((item) => repoState(item, ready) === "reviewing")
        .length,
    },
    listReturnedRepos().map((row) => row.full_name),
  );
}

function handleSetupPage({ url, deps, username }: SignedInPage): Response {
  const config = readConfig();
  return renderSetup(username, setupChecklist(liveWebhookUrl(config, deps)), {
    step: url.searchParams.get("step") ?? undefined,
    blocking: config.reviewBlocking,
  });
}

async function handleAddRepoPage({
  deps,
  username,
}: SignedInPage): Promise<Response> {
  return renderAddRepo(username, await repoPicker(deps.githubApp));
}

function handleActivityPage({ url, username }: SignedInPage): Response {
  const query = parseActivityQuery(url.searchParams);
  // Read before the list, so a change made while the page renders moves
  // the stamp past this one and the next poll picks it up.
  const stamp = activityStamp();
  return renderActivity(
    username,
    runningJobs(),
    activityFeed(query.page, ACTIVITY_PER_PAGE, activityStoreFilter(query)),
    skippedDeliveries(query.repo),
    query,
    listVisibleRepos().map((repo) => repo.full_name),
    stamp,
  );
}

function handleJobPage({ username }: SignedInPage, jobId: string): Response {
  const job = getJob(jobId);
  if (!job) {
    return notFound(username, "That job is not on this server.", "/activity");
  }
  return renderJob(username, job, getLogsSince(job.id));
}

function handleFindingsPage({ url, username }: SignedInPage): Response {
  const query = parseFindingQuery(url.searchParams);
  return renderFindings(username, {
    query,
    ...findingsList(
      findingFilter(query, query.repo, daysAgoIso),
      query.page,
      FINDINGS_PER_PAGE,
      true,
    ),
  });
}

function handleUsagePage({ url, username }: SignedInPage): Response {
  const query = parseUsageQuery(url.searchParams);
  return renderAnalytics(username, query, statsForRange(query.range, query));
}

function handleUsageExport({ url }: SignedInPage): Response {
  const query = parseUsageQuery(url.searchParams);
  const name = [
    "co-maintainer-usage",
    query.range,
    query.repo?.replace(/[^A-Za-z0-9._-]+/g, "-"),
    query.author?.replace(/[^A-Za-z0-9._-]+/g, "-"),
  ]
    .filter(Boolean)
    .join("-");
  return new Response(usageCsv(usageExportRows(query.range, query)), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      // punctuation: code, the Content-Disposition header separates its parts with a semicolon
      "content-disposition": `attachment; filename="${name}.csv"`,
      "cache-control": "no-store",
    },
  });
}

/** What the Settings pages show about this `serve` process. */
function serverFacts(deps: PageDeps) {
  return {
    port: deps.port,
    trustProxy: Boolean(deps.trustProxy),
    rolesOff: rolesOff(deps.licenseKeys),
    webhookLockedBy: deps.webhookUrlOverride
      ? (deps.webhookUrlOverrideName ?? "--webhook-url")
      : undefined,
  };
}

function handleSettingsHome({
  request,
  url,
  deps,
  username,
}: SignedInPage): Response {
  const config = readConfig();
  return renderSettings(
    username,
    config,
    liveWebhookUrl(config, deps),
    requestBaseUrl(request, url, Boolean(deps.trustProxy)),
    serverFacts(deps),
  );
}

function handleSettingsSection(
  { request, url, deps, username }: SignedInPage,
  section: SettingsSection,
): Response {
  const config = readConfig();
  const page = renderSettingsPage(
    username,
    config,
    liveWebhookUrl(config, deps),
    requestBaseUrl(request, url, Boolean(deps.trustProxy)),
    section,
    serverFacts(deps),
  );
  if (!page) {
    return notFound(
      username,
      `There is no settings page called ${section}.`,
      undefined,
    );
  }
  return page;
}

function handleLicensePage({ deps, username }: SignedInPage): Response {
  const db = getAppDb();
  const state = readLicenseState(db, Date.now(), deps.licenseKeys);
  return renderLicense(
    username,
    licenseView(state, readEeNote(state, deps.eeManifest)),
    readInstallId(db),
    rolesOff(deps.licenseKeys),
  );
}

function handleAuditPage({ url, deps, username }: SignedInPage): Response {
  const licensed = peekLicenseState(getAppDb(), Date.now(), deps.licenseKeys);
  if (!requireModule(licensed, "audit")) return renderAuditClosed(username);
  const query = parseAuditQuery(url.searchParams);
  return renderAudit(username, query, {
    ...listAudit(
      { kind: query.kind, actor: query.actor },
      AUDIT_PER_PAGE,
      (query.page - 1) * AUDIT_PER_PAGE,
    ),
    actors: auditActors(),
  });
}

function handleUsersPage({
  url,
  deps,
  live,
  username,
}: SignedInPage): Response {
  if (!rbacOpen(deps.licenseKeys)) return nothingAt(username, url.pathname);
  let users: ReturnType<typeof listUserDetails> | undefined;
  try {
    users = listUserDetails();
  } catch (error) {
    console.error(
      "[users] Could not load the users:",
      error instanceof Error ? error.message : String(error),
    );
  }
  return renderUsers(username, users, live.auth);
}

async function handleAccountPage({
  url,
  deps,
  live,
  username,
}: SignedInPage): Promise<Response> {
  const userId = linkingUser(username, deps.licenseKeys);
  if (userId === undefined) return nothingAt(username, url.pathname);
  const client = githubClient(live.githubOAuth);
  const error = url.searchParams.get("error") ?? "";
  return renderAccount(username, await githubLinkOf(userId, client), {
    canLink: client !== undefined,
    mcp: {
      createdAt: mcpTokenCreatedAt(userId),
      off: readConfig().coMaintainerMcpAccess !== true,
    },
    error: Object.hasOwn(LINK_ERRORS, error) ? (error as LinkError) : undefined,
  });
}

function handleRolesPage({ url, deps, username }: SignedInPage): Response {
  const state = peekLicenseState(getAppDb(), Date.now(), deps.licenseKeys);
  if (!requireModule(state, RBAC_MODULE)) {
    return nothingAt(username, url.pathname);
  }
  return renderRoles(username);
}

async function handleRepoPage(
  page: SignedInPage,
  match: RegExpExecArray,
): Promise<Response> {
  const fullName = `${decodeURIComponent(match[1])}/${decodeURIComponent(match[2])}`;
  // Every tab asks this first: an unknown repository is a 404 on all of them.
  const row = requireRepo(fullName);
  const sub = match[3];
  const pr = match[4] ? Number(match[4]) : undefined;
  if (sub === "findings") return handleRepoFindingsPage(page, fullName);
  if (sub === "pushes") return await handleRepoPushesPage(page, fullName);
  if (sub === "pulls" && pr) return await handlePullPage(page, fullName, pr);
  if (sub === "pulls") return await handleRepoPullsPage(page, fullName);
  if (sub === "remote") return handleRepoRemotePage(page, fullName);
  if (sub === "knowledge") return await handleKnowledgePage(page, fullName);
  if (sub === "settings") {
    return await handleRepoSettingsPage(page, row, fullName);
  }
  // `matchRepo` admits no other tab, so what is left is the overview.
  return await handleRepoOverviewPage(page, fullName);
}

async function handleRepoOverviewPage(
  { deps, username }: SignedInPage,
  fullName: string,
): Promise<Response> {
  const config = readConfig();
  const webhookUrl = liveWebhookUrl(config, deps);
  return renderRepo(
    username,
    repoOverview(fullName),
    webhookUrl,
    commitWatchStatus(fullName, await watchStatus(fullName)),
  );
}

function handleRepoFindingsPage(
  { url, username }: SignedInPage,
  fullName: string,
): Response {
  const query = parseFindingQuery(url.searchParams);
  return renderFindings(username, {
    repo: fullName,
    query: { ...query, repo: undefined },
    ...findingsList(
      findingFilter(query, fullName, daysAgoIso),
      query.page,
      FINDINGS_PER_PAGE,
    ),
  });
}

async function handleRepoPushesPage(
  { url, deps, username }: SignedInPage,
  fullName: string,
): Promise<Response> {
  const config = readConfig();
  const webhookUrl = liveWebhookUrl(config, deps);
  const status = await watchStatus(fullName);
  return renderRepoPushes(
    username,
    fullName,
    repoPushes(fullName),
    status,
    commitWatchCard(
      status,
      serverOrigin(webhookUrl, url),
      (await defaultBranchForRepo(fullName)) ?? "main",
    ),
  );
}

async function handlePullPage(
  { deps, username }: SignedInPage,
  fullName: string,
  pr: number,
): Promise<Response> {
  return renderPr(
    username,
    fullName,
    prDetail(fullName, pr),
    await pullTitleFor(fullName, pr, deps.githubApp),
  );
}

async function handleRepoPullsPage(
  { url, deps, username }: SignedInPage,
  fullName: string,
): Promise<Response> {
  const page = Number(url.searchParams.get("page") ?? 1);
  return renderRepoPulls(
    username,
    fullName,
    repoPulls(fullName, page, 20),
    await openPullsFor(fullName, deps.githubApp),
  );
}

function handleRepoRemotePage(
  { username }: SignedInPage,
  fullName: string,
): Response {
  return renderRepoRemote(username, fullName, repoRemoteReviews(fullName));
}

async function handleKnowledgePage(
  { url, username }: SignedInPage,
  fullName: string,
): Promise<Response> {
  const knowledge = await repoKnowledge(fullName);
  const viewId = url.searchParams.get("view") ?? undefined;
  const doc = viewId
    ? knowledge.docs.find((item) => item.id === viewId)
    : undefined;
  if (viewId && !doc) {
    return notFound(
      username,
      "That document is not on this server.",
      `/repos/${fullName}/knowledge`,
    );
  }
  if (doc && url.searchParams.get("download") === "1") {
    return new Response(doc.text, {
      status: 200,
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        // punctuation: code, the Content-Disposition header separates its parts with a semicolon
        "content-disposition": `attachment; filename="${doc.file}"`,
      },
    });
  }
  return renderKnowledge(username, knowledge, viewId);
}

async function handleRepoSettingsPage(
  { username }: SignedInPage,
  row: ReturnType<typeof requireRepo>,
  fullName: string,
): Promise<Response> {
  const config = readConfig();
  let probeReport: Record<string, unknown> | undefined;
  try {
    const raw = await cacheGet("probe", fullName);
    const parsed = raw ? JSON.parse(raw) : undefined;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      probeReport = parsed as Record<string, unknown>;
    }
  } catch {
    // A missing or unreadable probe cache simply means no recommendation.
  }
  return renderRepoSettings(
    username,
    row,
    config.repos?.[fullName] ?? {},
    probeReport,
  );
}

function toHomeRow(
  item: ReturnType<typeof listReposForHome>[number],
  ready: boolean,
) {
  let knowledge = "Not built";
  let knowledgeAt: string | undefined;
  if (item.repo.knowledge_built_at) {
    knowledge =
      (item.drift?.prs_since ?? 0) > 0 ? "Needs update" : "Up to date";
    knowledgeAt = item.repo.knowledge_built_at;
  }
  return {
    fullName: item.repo.full_name,
    state: repoState(item, ready),
    autoOn: item.repo.auto_review === 1,
    fromCli: item.repo.added_from === "cli",
    knowledge,
    knowledgeAt,
    reviews: String(item.stats.completed),
    failed: item.openFailures,
    cost: formatCostTotal(item.stats),
  };
}

function teamsPage(
  username: string,
  pathname: string,
  id: string | undefined,
  licenseKeys: PageDeps["licenseKeys"],
): Response {
  const missing = () =>
    notFound(username, `Nothing is at ${pathname}.`, undefined);
  if (!rbacOpen(licenseKeys)) return missing();
  let data: { teams: Team[]; users: ListedUser[] } | undefined;
  try {
    data = { teams: listTeams(), users: listUserDetails() };
  } catch (error) {
    console.error(
      "[teams] Could not load the teams:",
      error instanceof Error ? error.message : String(error),
    );
  }
  const manage = allows("teams.manage");
  if (id === undefined || !data) {
    const teams = data?.teams.filter((row) =>
      allows("team.members", undefined, row.id),
    );
    return renderTeams(username, teams, manage);
  }
  const team = data.teams.find((row) => row.id === Number(id));
  if (!team) return missing();
  return renderTeam(
    username,
    team,
    {
      repos: listActiveRepos().map((row) => row.full_name),
      users: data.users.map((user) => ({
        id: user.id,
        login: user.githubLogin,
      })),
    },
    manage,
  );
}

function requireRepo(fullName: string) {
  const row = getRepo(fullName);
  if (!row || row.active !== 1) throw new RepoNotFound(fullName);
  return row;
}

async function repoPicker(githubApp: PageDeps["githubApp"]): Promise<{
  repos: { fullName: string; account: string; alreadyActive: boolean }[];
  error?: string;
  errorLink?: string;
}> {
  if (!githubApp) {
    return {
      repos: [],
      error: "Configure the GitHub App in Settings first.",
      errorLink: "/settings/github",
    };
  }
  try {
    const installations = await listInstallationsWithRepos(
      githubApp.appId,
      githubApp.privateKeyPem,
    );
    return {
      repos: installations.flatMap(({ installation, repos }) =>
        repos
          .filter((repo) => repo.fullName)
          .map((repo) => ({
            fullName: repo.fullName,
            account: installation.account?.login ?? "unknown",
            alreadyActive: Boolean(getRepo(repo.fullName)?.active),
          })),
      ),
    };
  } catch (error) {
    console.error(
      "[dashboard] Could not list repositories from GitHub:",
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    );
    return {
      repos: [],
      error: "Could not list repositories from GitHub.",
    };
  }
}

function isPagePath(pathname: string): boolean {
  return (
    pathname === "/" ||
    pathname === "/setup" ||
    pathname === "/__ui" ||
    pathname === "/activity" ||
    pathname.startsWith("/activity/") ||
    pathname === "/analytics" ||
    pathname === "/usage" ||
    pathname === "/usage/export.csv" ||
    pathname === "/findings" ||
    pathname === "/settings" ||
    pathname.startsWith("/settings/") ||
    pathname === "/repos/new" ||
    pathname.startsWith("/repos/")
  );
}

/** Open pull requests for the Pull requests tab, or `undefined` when the App
 * is not configured or cannot see the repo. A GitHub failure degrades to
 * `undefined` (the tab still works by number) rather than blanking the page. */
async function openPullsFor(
  fullName: string,
  githubApp: PageDeps["githubApp"],
): Promise<{ pulls: OpenPull[] | undefined; appConfigured: boolean }> {
  if (!githubApp) return { pulls: undefined, appConfigured: false };
  try {
    const pulls = await cachedOpenPulls(
      githubApp.appId,
      githubApp.privateKeyPem,
      fullName,
    );
    return { pulls, appConfigured: true };
  } catch (error) {
    console.error(
      "[dashboard] Could not list open pull requests:",
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    );
    return { pulls: undefined, appConfigured: true };
  }
}

/** A pull request's title: the one a review stored, then one from an open
 * list fetched in the last minute, then GitHub once, stored for next time. */
async function pullTitleFor(
  fullName: string,
  prNumber: number,
  githubApp: PageDeps["githubApp"],
): Promise<string | undefined> {
  const stored = getPullTitle(fullName, prNumber);
  if (stored) return stored;
  const title =
    cachedOpenPullTitle(fullName, prNumber) ??
    (githubApp
      ? await fetchPullTitle(
          githubApp.appId,
          githubApp.privateKeyPem,
          fullName,
          prNumber,
        )
      : undefined);
  if (title) rememberPullTitle(fullName, prNumber, title);
  return title;
}

async function sessionOf(request: Request) {
  const token = readSessionToken(request);
  if (!token) return undefined;
  return await verifySession(token);
}

function safeNext(value: string | null): string {
  // A path-only redirect. It must start with a single "/", and may not hold a
  // backslash (browsers read "/\host" as "//host") or a control character (a
  // tab or newline is stripped, turning "/\t/host" into "//host"), both would
  // send the browser to another origin.
  if (!value || !value.startsWith("/") || value.startsWith("//")) return "/";
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) <= 0x1f || value[i] === "\\") return "/";
  }
  return value;
}

/** The externally visible origin. Behind a trusted proxy the browser reached
 * `x-forwarded-host`/`-proto`, which is what GitHub must be told for the
 * callback and webhook URLs. Without the flag, `new URL(request.url).origin`
 * is the socket's own view and a spoofed header is ignored. */
function requestBaseUrl(
  request: Request,
  url: URL,
  trustProxy: boolean,
): string {
  if (!trustProxy) return url.origin;
  const last = (name: string) =>
    request.headers.get(name)?.split(",").pop()?.trim();
  const host = last("x-forwarded-host");
  if (!host) return url.origin;
  const proto = last("x-forwarded-proto");
  const scheme =
    proto === "https" || proto === "http"
      ? proto
      : url.protocol.replace(":", "");
  return `${scheme}://${host}`;
}

/** Where GitHub sends the browser back. The sign-in start, the token exchange
 * and account linking must all name the same address. */
function githubCallbackUrl(request: Request, url: URL, deps: PageDeps): string {
  const base = requestBaseUrl(request, url, Boolean(deps.trustProxy));
  return `${base}/auth/github/callback`;
}

/** Step one of the App manifest flow: build the manifest from the posted
 * name and auto-submit it to GitHub. The `state` is kept server-side (ten
 * minutes, single use) so a forged callback cannot write credentials. */
async function beginAppManifest(
  request: Request,
  url: URL,
  deps: PageDeps,
): Promise<Response> {
  let name = "";
  try {
    const form = await request.formData();
    name = String(form.get("name") ?? "");
  } catch {
    return new Response("Expected a form post.", { status: 400 });
  }
  const problem = appNameProblem(name);
  if (problem) return new Response(problem, { status: 422 });
  const config = readConfig();
  const baseUrl = requestBaseUrl(request, url, Boolean(deps.trustProxy));
  const webhookUrl = liveWebhookUrl(config, deps);
  const manifest = buildAppManifest({ name, baseUrl, webhookUrl });
  const state = beginManifestState();
  return html(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Creating the GitHub App · co-maintainer</title></head>
<body>
<form id="manifest" action="https://github.com/settings/apps/new?state=${escapeHtml(
    state,
  )}" method="post">
<input type="hidden" name="manifest" value="${escapeHtml(
    JSON.stringify(manifest).replace(/</g, "\\u003c"),
  )}">
<noscript><button type="submit">Continue to GitHub</button></noscript>
</form>
<p>Taking you to GitHub to create the App.</p>
<script>document.getElementById("manifest").submit();</script>
</body></html>`);
}

/** Step three, after GitHub redirects back with a one-time `code`. The code
 * is converted into real credentials and written to the config keys the
 * manual fields already use, then the browser is sent to the install page. */
async function finishAppManifest(
  request: Request,
  url: URL,
): Promise<Response> {
  const state = url.searchParams.get("state") ?? "";
  if (!consumeManifestState(state)) {
    return new Response(
      "This App creation link is no longer valid. Start again from Settings.",
      { status: 400 },
    );
  }
  const code = url.searchParams.get("code") ?? "";
  if (!code) {
    return new Response("GitHub did not return a manifest code.", {
      status: 400,
    });
  }
  const config = readConfig();
  let conversion: Awaited<ReturnType<typeof convertManifest>>;
  try {
    conversion = await convertManifest(code);
  } catch (error) {
    console.error(
      "[dashboard] GitHub App manifest conversion failed:",
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    );
    return new Response(
      "Could not create the GitHub App. Try again from Settings.",
      { status: 502 },
    );
  }
  const patch: Partial<UserConfig> = {
    githubAppId: conversion.appId,
    githubAppPrivateKey: conversion.pem,
  };
  if (conversion.webhookSecret) {
    patch.githubWebhookSecret = conversion.webhookSecret;
  }
  if (conversion.clientId && !config.githubOAuthClientId) {
    patch.githubOAuthClientId = conversion.clientId;
  }
  if (conversion.clientSecret && !config.githubOAuthClientSecret) {
    patch.githubOAuthClientSecret = conversion.clientSecret;
  }
  const before = settingsSnapshot();
  await writeUserConfig(patch);
  audit("settings", "Created the GitHub App from Settings", {
    changes: settingChanges(before, settingsSnapshot()),
  });
  const installUrl = conversion.slug
    ? `https://github.com/apps/${encodeURIComponent(
        conversion.slug,
      )}/installations/new`
    : "https://github.com/settings/apps";
  return Response.redirect(installUrl, 303);
}

async function handleLoginForm(
  request: Request,
  deps: PageDeps,
  ip: string,
  auth: AuthMethods,
): Promise<Response> {
  const bounded = await readBoundedUtf8(request, 64 * 1024);
  const form = new URLSearchParams(bounded.ok ? bounded.text : "");
  const password = String(form.get("password") ?? "");
  const next = safeNext(String(form.get("next") ?? "/"));
  if (!auth.password) {
    return renderLogin({
      next,
      error: "Password sign-in is disabled.",
      showPassword: auth.password,
      showGithub: auth.github,
      adminsOnly: rolesOff(deps.licenseKeys),
      hint: deps.loginHint,
    });
  }
  const result = await login(password, deps.passwordStore, ip);
  if (!result) {
    return renderLogin({
      next,
      error: password ? "Wrong password." : "Enter the password.",
      status: 401,
      showPassword: auth.password,
      showGithub: auth.github,
      adminsOnly: rolesOff(deps.licenseKeys),
      hint: deps.loginHint,
    });
  }
  if (passwordRefused(deps.licenseKeys)) {
    await logout(result.token);
    return renderLogin({
      next,
      error: ROLES_REFUSAL,
      status: 403,
      showPassword: auth.password,
      showGithub: auth.github,
      adminsOnly: true,
      hint: deps.loginHint,
    });
  }
  audit("sign-in", "Signed in with the password", { actor: result.username });
  return new Response(null, {
    status: 303,
    headers: {
      location: next,
      "set-cookie": sessionCookieHeader(
        result.token,
        Boolean(deps.secureCookie),
      ),
    },
  });
}

/** Spends a sign-in link from `co-maintainer login-link`. It works whatever
 * sign-in methods are on: whoever made it already has the server. */
async function handleLoginLink(
  request: Request,
  url: URL,
  deps: PageDeps,
  ip: string,
): Promise<Response> {
  const bounded = await readBoundedUtf8(request, 4 * 1024);
  const form = new URLSearchParams(bounded.ok ? bounded.text : "");
  const token = String(form.get("token") ?? "");
  const forwarded = deps.trustProxy
    ? request.headers.get("x-forwarded-host")?.split(",")[0]?.trim()
    : undefined;
  const host = forwarded || url.host;
  const result = /^[0-9a-f]{64}$/.test(token)
    ? await loginWithLink(token, host, ip)
    : undefined;
  if (!result) {
    if (!/^[0-9a-f]{64}$/.test(token)) recordAuthFailure(ip);
    return renderLoginLink(
      "This link does not work. It may be used, older than 5 minutes, replaced by a newer one, or made for another address. Run co-maintainer login-link again.",
      401,
    );
  }
  audit("sign-in", "Signed in with a sign-in link", {
    actor: result.username,
  });
  // With roles off too: the password user must be an admin to get in.
  if ((rbacOpen(deps.licenseKeys) || hasUsers()) && restorePasswordAdmin()) {
    audit("user", "Restored the password sign-in as an admin", {
      actor: result.username,
      target: result.username,
    });
  }
  return new Response(null, {
    status: 303,
    headers: {
      location: "/",
      "set-cookie": sessionCookieHeader(
        result.token,
        Boolean(deps.secureCookie),
      ),
      ...LOGIN_LINK_HEADERS,
    },
  });
}

const LINK_STATE = "link.";

async function beginGithubLink(
  request: Request,
  url: URL,
  deps: PageDeps,
  githubOAuth: GithubClientCredentials | undefined,
): Promise<Response> {
  const session = await sessionOf(request);
  if (!session) {
    return Response.redirect(`${url.origin}/login?next=/settings/account`, 303);
  }
  const client = githubClient(githubOAuth);
  if (
    !client ||
    linkingUser(session.username, deps.licenseKeys) === undefined
  ) {
    return new Response("Linking a GitHub account is not available.", {
      status: 404,
    });
  }
  const state = `${LINK_STATE}${randomToken()}`;
  const authorizeUrl = new URL(
    githubAuthorizeUrl(
      client.clientId,
      githubCallbackUrl(request, url, deps),
      state,
    ),
  );
  // Without this GitHub returns the account the browser is signed in to
  // without asking, and Change could never pick another one.
  authorizeUrl.searchParams.set("prompt", "select_account");
  return new Response(null, {
    status: 303,
    headers: {
      location: authorizeUrl.href,
      "set-cookie": oauthStateCookieHeader(
        state,
        "/settings/account",
        Boolean(deps.secureCookie),
      ),
    },
  });
}

/** Stores the account GitHub confirmed for the signed in user. It opens no
 * session: the user stays signed in as before. */
async function finishGithubLink(
  request: Request,
  url: URL,
  deps: PageDeps,
  githubOAuth: GithubClientCredentials | undefined,
): Promise<Response> {
  const back = (error?: LinkError) =>
    new Response(null, {
      status: 303,
      headers: {
        location: `${url.origin}/settings/account${error ? `?error=${error}` : ""}`,
        "set-cookie": clearOauthStateCookieHeader(Boolean(deps.secureCookie)),
      },
    });
  const session = await sessionOf(request);
  if (!session) return back();
  setAuditActor(session.username);
  const userId = linkingUser(session.username, deps.licenseKeys);
  const client = githubClient(githubOAuth);
  const saved = readOauthState(request);
  const code = url.searchParams.get("code");
  if (
    userId === undefined ||
    !client ||
    !code ||
    saved?.state !== url.searchParams.get("state")
  ) {
    return back("unconfirmed");
  }
  let user: Awaited<ReturnType<typeof githubUserFromCode>>;
  try {
    user = await githubUserFromCode({
      ...client,
      code,
      redirectUri: githubCallbackUrl(request, url, deps),
    });
  } catch {
    return back("unconfirmed");
  }
  if (user?.id === undefined) return back("unconfirmed");
  const account = { id: user.id, login: user.login };
  if ((await linkGithub(userId, account, user.tokens)) === "taken") {
    return back("taken");
  }
  await refreshRepoAccess(userId);
  audit("sign-in", `Linked the GitHub account @${account.login}`);
  return back();
}

/** `state` round-trips through an HttpOnly cookie set by `/auth/github`
 * (see `oauthStateCookieHeader`), not server memory, comparing it against
 * the query param is what stops a forged callback from creating a session. */
async function handleGithubCallback(
  request: Request,
  url: URL,
  githubOAuth: NonNullable<PageDeps["githubOAuth"]>,
  deps: PageDeps,
): Promise<Response> {
  const clearState = clearOauthStateCookieHeader(Boolean(deps.secureCookie));
  const fail = (message: string) =>
    new Response(null, {
      status: 303,
      headers: {
        location: `${url.origin}/login?error=${encodeURIComponent(message)}`,
        "set-cookie": clearState,
      },
    });
  const saved = readOauthState(request);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!saved || !code || !state || saved.state !== state) {
    return fail("GitHub sign-in failed.");
  }
  const user = await githubUserFromCode({
    clientId: githubOAuth.clientId,
    clientSecret: githubOAuth.clientSecret,
    code,
    redirectUri: githubCallbackUrl(request, url, deps),
  });
  const login = user?.login;
  // With the rbac module the list of users decides. A server that lost it
  // lets in the admins on the list. One that never had it, the one allowed
  // account.
  const listed = rbacOpen(deps.licenseKeys);
  if (listed || hasUsers()) {
    const admitted =
      login &&
      user.id !== undefined &&
      login.toLowerCase() !== USERNAME &&
      (listed || isAdminAccount({ id: user.id, login })) &&
      admitUser({ id: user.id, login });
    if (!login || !admitted) {
      return fail(
        listed
          ? "Your GitHub account is not on this server. Ask an admin."
          : ROLES_REFUSAL,
      );
    }
    if (admitted.renamedFrom) deleteSessionsOf(admitted.renamedFrom);
  } else if (
    !login ||
    login.toLowerCase() !== githubOAuth.allowedUser.toLowerCase()
  ) {
    return fail("This GitHub account is not allowed to sign in.");
  }
  // The session carries the GitHub login, so the menu and the audit log
  // name the person.
  const result = await createSession(login);
  // The sign-in also links the account. Another user may already hold it,
  // and the sign-in goes on without the link then.
  const userId = linkingUser(login, deps.licenseKeys);
  if (userId !== undefined && user.id !== undefined) {
    await linkGithub(userId, { id: user.id, login }, user.tokens);
    // Not waited for: the first page says it is checking, and waits there.
    void refreshRepoAccess(userId);
  }
  audit("sign-in", "Signed in with GitHub", { actor: login });
  return new Response(null, {
    status: 303,
    headers: {
      location: safeNext(saved.next),
      "set-cookie": sessionCookieHeader(
        result.token,
        Boolean(deps.secureCookie),
      ),
    },
  });
}
