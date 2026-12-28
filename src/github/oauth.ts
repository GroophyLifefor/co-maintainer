/** The user-to-server side of a GitHub App's OAuth flow, "Sign in with
 * GitHub", reusing the App's own client ID/secret. No separate OAuth App
 * is needed. */
import { githubApiUrl } from "./api_url.ts";
import { githubFetch } from "./client.ts";
import type { RefreshResult, UserTokens } from "../../ee/rbac/github_link.ts";

export function githubAuthorizeUrl(
  clientId: string,
  redirectUri: string,
  state: string,
): string {
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  return url.toString();
}

type TokenBody = {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  error?: string;
};

export type GithubClientCredentials = {
  clientId: string;
  clientSecret: string;
};

/** A request to GitHub's token endpoint, or `undefined` when it gave no
 * readable answer. */
async function tokenRequest(
  client: GithubClientCredentials,
  fields: Record<string, string>,
): Promise<TokenBody | undefined> {
  const response = await githubFetch(
    "https://github.com/login/oauth/access_token",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        client_id: client.clientId,
        client_secret: client.clientSecret,
        ...fields,
      }),
    },
  );
  if (!response.ok) return undefined;
  return (await response.json()) as TokenBody;
}

function userTokens(body: TokenBody | undefined): UserTokens | undefined {
  if (!body?.access_token) return undefined;
  return {
    accessToken: body.access_token,
    expiresIn: body.expires_in,
    refreshToken: body.refresh_token,
    refreshExpiresIn: body.refresh_token_expires_in,
  };
}

/** Exchanges a refresh token for a new pair. Only GitHub refusing the token
 * itself is `rejected`: a network error or a wrong client secret says nothing
 * about the user's link. */
export async function refreshUserTokens(
  client: GithubClientCredentials,
  refreshToken: string,
): Promise<RefreshResult> {
  try {
    const body = await tokenRequest(client, {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
    if (body?.error === "bad_refresh_token") return { kind: "rejected" };
    const tokens = userTokens(body);
    return tokens ? { kind: "ok", tokens } : { kind: "failed" };
  } catch {
    return { kind: "failed" };
  }
}

async function githubUser(
  accessToken: string,
): Promise<{ id?: number; login?: string } | undefined> {
  const response = await githubFetch(`${githubApiUrl()}/user`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${accessToken}`,
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!response.ok) return undefined;
  return (await response.json()) as { id?: number; login?: string };
}

/** Exchanges an authorization `code` for the GitHub user it belongs to and
 * their tokens, or `undefined` if the exchange or the `/user` lookup fails. */
export async function githubUserFromCode(
  opts: GithubClientCredentials & { code: string; redirectUri: string },
): Promise<
  { login: string; id: number | undefined; tokens: UserTokens } | undefined
> {
  const tokens = userTokens(
    await tokenRequest(opts, {
      code: opts.code,
      redirect_uri: opts.redirectUri,
    }),
  );
  if (!tokens) return undefined;
  const user = await githubUser(tokens.accessToken);
  if (!user?.login) return undefined;
  return { login: user.login, id: user.id, tokens };
}

/** The GitHub user with this name, or `undefined` when there is none. An
 * organization is not a user. Throws when GitHub gives no usable answer. */
export async function githubAccountNamed(
  name: string,
  token?: string,
): Promise<{ id: number; login: string } | undefined> {
  if (!/^[a-z\d](?:[a-z\d-]{0,38})$/i.test(name)) return undefined;
  const response = await githubFetch(`${githubApiUrl()}/users/${name}`, {
    headers: {
      Accept: "application/vnd.github+json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
  const user = (await response.json()) as {
    id?: number;
    login?: string;
    type?: string;
  };
  if (!user.id || !user.login || user.type !== "User") return undefined;
  return { id: user.id, login: user.login };
}
