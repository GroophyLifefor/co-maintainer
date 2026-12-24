import { githubApiUrl } from "./api_url.ts";
import { githubFetch, httpError, paginate } from "./client.ts";
import type { GitHubClient } from "../types.ts";
import { noteDebugCall, setDebugCalls } from "./debug_calls.ts";

export class PatClient implements GitHubClient {
  private readonly token: string;

  constructor(token: string, debug = false) {
    if (!token) throw new Error("PAT mode requires GITHUB_TOKEN or GH_TOKEN");
    this.token = token;
    // Refuses another GitHub address without a license before any work.
    githubApiUrl();
    if (debug) setDebugCalls(true);
  }

  async request<T>(endpoint: string): Promise<T> {
    noteDebugCall("http", "GET", endpoint);
    const response = await githubFetch(`${githubApiUrl()}/${endpoint}`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!response.ok) {
      throw await httpError(response, "GET", endpoint, "token");
    }
    return (await response.json()) as T;
  }

  async write<T>(endpoint: string, body: unknown): Promise<T> {
    noteDebugCall("http", "POST", endpoint);
    const response = await githubFetch(`${githubApiUrl()}/${endpoint}`, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      throw await httpError(response, "POST", endpoint, "token");
    }
    return (await response.json()) as T;
  }

  async createCheckRun<T>(endpoint: string, body: unknown): Promise<T> {
    return await this.write<T>(endpoint, body);
  }

  async updateCheckRun<T>(endpoint: string, body: unknown): Promise<T> {
    noteDebugCall("http", "PATCH", endpoint);
    const response = await githubFetch(`${githubApiUrl()}/${endpoint}`, {
      method: "PATCH",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      throw await httpError(response, "PATCH", endpoint, "token");
    }
    return (await response.json()) as T;
  }

  pages<T>(
    endpoint: string,
    limit?: number,
    progress?: (page: number, fetched: number) => void,
  ): Promise<T[]> {
    return paginate((e) => this.request<T[]>(e), endpoint, limit, progress);
  }
}
