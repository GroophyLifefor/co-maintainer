import { createApp } from "./app.ts";
import { closeAppDb, openAppDb } from "../store/app_db.ts";
import { deleteEnv, getEnv, setEnv, tempDirSync } from "../testing/runtime.ts";
import { test } from "node:test";
import { isolateTestFile } from "../testing/locations.ts";

// These tests resolve the config or cache directory. Keep both in a temp
// home of this file's own, never the developer's real ones.
isolateTestFile();

const PASSWORD = "correct-horse";

async function withTempDb(fn: () => Promise<void>): Promise<void> {
  const original = getEnv("CM_APP_DB");
  setEnv("CM_APP_DB", `${tempDirSync()}/app.db`);
  try {
    await openAppDb();
    await fn();
  } finally {
    await closeAppDb();
    if (original === undefined) deleteEnv("CM_APP_DB");
    else setEnv("CM_APP_DB", original);
  }
}

function postJson(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function withCsrf(headers: Record<string, string> = {}) {
  return { "x-requested-with": "co-maintainer", ...headers };
}

test("GET /api/health reports ok and a version, no auth needed", async () => {
  await withTempDb(async () => {
    const app = createApp({ password: PASSWORD });
    const response = await app.fetch(
      new Request("http://localhost/api/health"),
    );
    if (response.status !== 200) throw new Error(`status ${response.status}`);
    const body = await response.json();
    if (body.ok !== true) throw new Error("health did not report ok");
    if (!body.version) throw new Error("health did not report a version");
  });
});

test("an unknown route returns the shared error envelope", async () => {
  const app = createApp({ password: PASSWORD });
  const response = await app.fetch(
    new Request("http://localhost/nothing-here"),
  );
  if (response.status !== 404) throw new Error(`status ${response.status}`);
  const body = await response.json();
  if (typeof body.error?.code !== "string") {
    throw new Error("error envelope missing code");
  }
  if (typeof body.error?.message !== "string") {
    throw new Error("error envelope missing message");
  }
  if (typeof body.error?.requestId !== "string") {
    throw new Error("error envelope missing requestId");
  }
});

test("/api/* without a session returns 401", async () => {
  await withTempDb(async () => {
    const app = createApp({ password: PASSWORD });
    const response = await app.fetch(
      new Request("http://localhost/api/me", { headers: withCsrf() }),
    );
    if (response.status !== 401) throw new Error(`status ${response.status}`);
  });
});

test("a mutating request with no CSRF header is rejected before auth", async () => {
  await withTempDb(async () => {
    const app = createApp({ password: PASSWORD });
    const response = await app.fetch(postJson("/api/logout", {}));
    if (response.status !== 403) throw new Error(`status ${response.status}`);
  });
});

test("login, /api/me, logout, then the old token is rejected", async () => {
  await withTempDb(async () => {
    const app = createApp({ password: PASSWORD });
    const loginResponse = await app.fetch(
      postJson("/api/login", { password: PASSWORD }, withCsrf()),
    );
    if (loginResponse.status !== 200) {
      throw new Error(`login status ${loginResponse.status}`);
    }
    const { token, username, expiresAt } = await loginResponse.json();
    if (!token || username !== "admin" || !expiresAt) {
      throw new Error("login did not return a usable session");
    }

    const meResponse = await app.fetch(
      new Request("http://localhost/api/me", {
        headers: { ...withCsrf(), authorization: `Bearer ${token}` },
      }),
    );
    if (meResponse.status !== 200) {
      throw new Error(`/api/me status ${meResponse.status}`);
    }
    const me = await meResponse.json();
    if (me.username !== "admin") throw new Error("wrong username from /api/me");
    if (typeof me.setup?.ai !== "boolean") {
      throw new Error("/api/me did not report setup status");
    }
    if (!Array.isArray(me.missing)) {
      throw new Error("/api/me did not report what is missing");
    }

    const logoutResponse = await app.fetch(
      postJson(
        "/api/logout",
        {},
        {
          ...withCsrf(),
          authorization: `Bearer ${token}`,
        },
      ),
    );
    if (logoutResponse.status !== 204) {
      throw new Error(`logout status ${logoutResponse.status}`);
    }

    const afterLogout = await app.fetch(
      new Request("http://localhost/api/me", {
        headers: { ...withCsrf(), authorization: `Bearer ${token}` },
      }),
    );
    if (afterLogout.status !== 401) {
      throw new Error("a logged-out token was still accepted");
    }
  });
});

test("a wrong password never creates a session", async () => {
  await withTempDb(async () => {
    const app = createApp({ password: PASSWORD });
    const response = await app.fetch(
      postJson("/api/login", { password: "nope" }, withCsrf()),
    );
    if (response.status !== 401) throw new Error(`status ${response.status}`);
  });
});

test("five wrong passwords lock out the sixth attempt, even the right one", async () => {
  await withTempDb(async () => {
    const app = createApp({ password: PASSWORD });
    const ip = "203.0.113.1";
    for (let i = 0; i < 5; i++) {
      const response = await app.fetch(
        postJson("/api/login", { password: "nope" }, withCsrf()),
        ip,
      );
      if (response.status !== 401) {
        throw new Error(`attempt ${i + 1} status ${response.status}`);
      }
    }
    const sixth = await app.fetch(
      postJson("/api/login", { password: PASSWORD }, withCsrf()),
      ip,
    );
    if (sixth.status !== 401) {
      throw new Error(
        `the sixth attempt with the correct password was not blocked, got ${sixth.status}`,
      );
    }
    const otherIp = await app.fetch(
      postJson("/api/login", { password: PASSWORD }, withCsrf()),
      "203.0.113.2",
    );
    if (otherIp.status !== 200) {
      throw new Error("a different IP was blocked by someone else's lockout");
    }
  });
});

test("the lockout ends after ten minutes", async (t) => {
  await withTempDb(async () => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const app = createApp({ password: PASSWORD });
    const ip = "203.0.113.3";
    const login = (password: string) =>
      app.fetch(postJson("/api/login", { password }, withCsrf()), ip);
    for (let i = 0; i < 5; i++) await login("nope");
    const locked = await login(PASSWORD);
    if (locked.status !== 401) {
      throw new Error(`the address was not locked out, got ${locked.status}`);
    }
    t.mock.timers.tick(10 * 60 * 1000);
    const later = await login(PASSWORD);
    if (later.status !== 200) {
      throw new Error(`still locked after ten minutes, got ${later.status}`);
    }
  });
});

test("password sign-in disabled by auth.password rejects /api/login", async () => {
  await withTempDb(async () => {
    const app = createApp({
      password: PASSWORD,
      auth: { password: false, github: true },
    });
    const response = await app.fetch(
      postJson("/api/login", { password: PASSWORD }, withCsrf()),
    );
    if (response.status !== 403) throw new Error(`status ${response.status}`);
  });
});

test("GET /auth/github 404s when GitHub sign-in is not enabled", async () => {
  const app = createApp({ password: PASSWORD });
  const response = await app.fetch(new Request("http://localhost/auth/github"));
  if (response.status !== 404) throw new Error(`status ${response.status}`);
});

test("GET /auth/github redirects to GitHub with a state cookie", async () => {
  const app = createApp({
    password: PASSWORD,
    auth: { password: true, github: true },
    githubOAuth: {
      clientId: "client-id",
      clientSecret: "client-secret",
      allowedUser: "octocat",
    },
  });
  const response = await app.fetch(
    new Request("http://localhost/auth/github", { redirect: "manual" }),
  );
  if (response.status !== 303) throw new Error(`status ${response.status}`);
  const location = response.headers.get("location") ?? "";
  if (!location.startsWith("https://github.com/login/oauth/authorize")) {
    throw new Error(`unexpected redirect target: ${location}`);
  }
  if (!response.headers.get("set-cookie")?.includes("cm_oauth_state=")) {
    throw new Error("expected an oauth state cookie");
  }
});

test("GET /auth/github/callback rejects a forged state", async () => {
  const app = createApp({
    password: PASSWORD,
    auth: { password: true, github: true },
    githubOAuth: {
      clientId: "client-id",
      clientSecret: "client-secret",
      allowedUser: "octocat",
    },
  });
  const response = await app.fetch(
    new Request(
      "http://localhost/auth/github/callback?code=abc&state=attacker-guessed",
      {
        headers: { cookie: "cm_oauth_state=real-state:%2F" },
        redirect: "manual",
      },
    ),
  );
  if (response.status !== 303) throw new Error(`status ${response.status}`);
  const location = response.headers.get("location") ?? "";
  if (!location.startsWith("http://localhost/login?error=")) {
    throw new Error(`expected a redirect back to /login, got ${location}`);
  }
  if (response.headers.get("set-cookie")?.includes("cm=")) {
    throw new Error("a forged state must never create a session cookie");
  }
});

test("GET /auth/github/callback fails gracefully on a malformed state cookie", async () => {
  const app = createApp({
    password: PASSWORD,
    auth: { password: true, github: true },
    githubOAuth: {
      clientId: "client-id",
      clientSecret: "client-secret",
      allowedUser: "octocat",
    },
  });
  const response = await app.fetch(
    new Request(
      "http://localhost/auth/github/callback?code=abc&state=real-state",
      {
        headers: { cookie: "cm_oauth_state=real-state:%E0%A4%A" },
        redirect: "manual",
      },
    ),
  );
  if (response.status !== 303) throw new Error(`status ${response.status}`);
  const location = response.headers.get("location") ?? "";
  if (!location.startsWith("http://localhost/login?error=")) {
    throw new Error(`expected a redirect back to /login, got ${location}`);
  }
});

test("inject500 returns 500 on mutating api except login", async () => {
  await withTempDb(async () => {
    const app = createApp({ password: PASSWORD, inject500: true });
    const login = await app.fetch(
      postJson("/api/login", { password: PASSWORD }, withCsrf()),
    );
    if (login.status !== 200) throw new Error(`login ${login.status}`);
    const { token } = await login.json();
    const me = await app.fetch(
      new Request("http://localhost/api/me", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    if (me.status !== 200) throw new Error(`GET still worked as ${me.status}`);
    const patch = await app.fetch(
      new Request("http://localhost/api/repos/acme/widgets", {
        method: "PATCH",
        headers: {
          ...withCsrf(),
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ autoReview: true }),
      }),
    );
    if (patch.status !== 500) throw new Error(`status ${patch.status}`);
    const body = await patch.json();
    if (body.error?.message !== "The request failed.") {
      throw new Error(JSON.stringify(body));
    }
  });
});

async function failFiveTimes(
  app: ReturnType<typeof createApp>,
  socket: string,
  forwardedFor: (attempt: number) => string | undefined,
): Promise<void> {
  for (let i = 0; i < 5; i++) {
    const headers: Record<string, string> = withCsrf();
    const forwarded = forwardedFor(i);
    if (forwarded) headers["x-forwarded-for"] = forwarded;
    const response = await app.fetch(
      postJson("/api/login", { password: "nope" }, headers),
      socket,
    );
    if (response.status !== 401) throw new Error(`status ${response.status}`);
  }
}

function loginFrom(
  app: ReturnType<typeof createApp>,
  socket: string,
  forwardedFor?: string,
) {
  const headers: Record<string, string> = withCsrf();
  if (forwardedFor) headers["x-forwarded-for"] = forwardedFor;
  return app.fetch(
    postJson("/api/login", { password: PASSWORD }, headers),
    socket,
  );
}

test("behind a trusted proxy the lockout follows the visitor, not the proxy", async () => {
  await withTempDb(async () => {
    const app = createApp({ password: PASSWORD, trustProxy: true });
    await failFiveTimes(app, "10.9.0.1", () => "198.51.100.10");
    if ((await loginFrom(app, "10.9.0.1", "198.51.100.10")).status !== 401) {
      throw new Error("the attacking visitor was not locked out");
    }
    const other = await loginFrom(app, "10.9.0.1", "198.51.100.11");
    if (other.status !== 200) {
      throw new Error(`another visitor behind the proxy got ${other.status}`);
    }
  });
});

test("a visitor cannot dodge the lockout by forging the left of x-forwarded-for", async () => {
  await withTempDb(async () => {
    const app = createApp({ password: PASSWORD, trustProxy: true });
    await failFiveTimes(app, "10.9.0.2", (i) => `192.0.2.${i}, 198.51.100.20`);
    const locked = await loginFrom(
      app,
      "10.9.0.2",
      "192.0.2.99, 198.51.100.20",
    );
    if (locked.status !== 401) {
      throw new Error(
        `forged left entries reset the lockout: ${locked.status}`,
      );
    }
  });
});

test("without trustProxy x-forwarded-for is ignored", async () => {
  await withTempDb(async () => {
    const app = createApp({ password: PASSWORD });
    await failFiveTimes(app, "198.51.100.30", (i) => `192.0.2.${i}`);
    const locked = await loginFrom(app, "198.51.100.30", "192.0.2.200");
    if (locked.status !== 401) {
      throw new Error(`a spoofed header escaped the lockout: ${locked.status}`);
    }
  });
});

test("an unusable x-forwarded-for falls back to the socket address", async () => {
  await withTempDb(async () => {
    const app = createApp({ password: PASSWORD, trustProxy: true });
    await failFiveTimes(app, "198.51.100.40", () => "not-an-address");
    const locked = await loginFrom(app, "198.51.100.40", "not-an-address");
    if (locked.status !== 401) throw new Error(`status ${locked.status}`);
  });
});

test("the session cookie is Secure only when a trusted proxy says https", async () => {
  await withTempDb(async () => {
    const cookieFor = async (
      deps: Parameters<typeof createApp>[0],
      proto?: string,
    ) => {
      const headers: Record<string, string> = withCsrf();
      if (proto) headers["x-forwarded-proto"] = proto;
      const response = await createApp(deps).fetch(
        postJson("/api/login", { password: PASSWORD }, headers),
        `198.51.100.${Math.floor(Math.random() * 200) + 50}`,
      );
      return response.headers.get("set-cookie") ?? "";
    };
    const trusted = { password: PASSWORD, trustProxy: true };
    if (!(await cookieFor(trusted, "https")).includes("Secure")) {
      throw new Error("no Secure flag behind an https proxy");
    }
    if (!(await cookieFor(trusted, "http, https")).includes("Secure")) {
      throw new Error("the last hop was not honored");
    }
    if ((await cookieFor(trusted, "http")).includes("Secure")) {
      throw new Error("Secure was set for plain http");
    }
    if ((await cookieFor(trusted)).includes("Secure")) {
      throw new Error("Secure was set with no forwarded scheme");
    }
    if ((await cookieFor({ password: PASSWORD }, "https")).includes("Secure")) {
      throw new Error("an untrusted header set the Secure flag");
    }
    const forced = { password: PASSWORD, secureCookie: true };
    if (!(await cookieFor(forced)).includes("Secure")) {
      throw new Error("secureCookie did not force the flag");
    }
  });
});
