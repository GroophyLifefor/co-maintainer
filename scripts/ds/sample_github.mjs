/** The GitHub the sample panel talks to. `serve` loads this with `--import`, so
 * the pages that need the GitHub App have something to show and no request
 * leaves the machine. Every other address is fetched as usual. */
const API = "https://api.github.com/";
const real = globalThis.fetch;

const day = (back) => new Date(Date.now() - back * 86_400_000).toISOString();

const pull = (number, title, author, ref, back) => ({
  number,
  title,
  draft: false,
  user: { login: author },
  head: { ref },
  updated_at: day(back),
});

const ANSWERS = {
  "app/installations": [
    {
      id: 9,
      account: { login: "acme", type: "Organization" },
      suspended_at: null,
      permissions: { contents: "read", pull_requests: "write" },
      events: ["pull_request", "push"],
    },
  ],
  "app/installations/9/access_tokens": {
    token: "sample-token",
    expires_at: day(-1),
  },
  "installation/repositories": {
    repositories: [
      { full_name: "acme/widgets", private: false },
      { full_name: "acme/gadgets", private: true },
    ],
  },
  "repos/acme/widgets": {
    full_name: "acme/widgets",
    default_branch: "main",
  },
  // The startup check of serve asks about the reviewed pull request.
  "repos/acme/widgets/pulls/7": { number: 7, state: "closed" },
  "repos/acme/widgets/pulls": [
    pull(12, "Cache the widget list between requests", "octocat", "cache", 1),
    pull(11, "Show the owner of each widget", "hubot", "owners", 2),
  ],
};

globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith(API)) return real(input, init);
  const path = url.slice(API.length).split("?")[0];
  const found = Object.hasOwn(ANSWERS, path);
  return Response.json(found ? ANSWERS[path] : { message: "Not Found" }, {
    status: found ? 200 : 404,
  });
};
