/** Only a token's hash ever reaches `store/sessions.ts`. The raw token is
 * handed back once, at login, and never stored. */
import { replaceLoginLink, spendLoginLink } from "../store/login_links.ts";
import { readConfig, writeUserConfig } from "../config.ts";
import { hashPassword, verifyPasswordHash } from "../util/password.ts";
import {
  deleteOtherSessions,
  deleteSession,
  getSession,
  insertSession,
  sessionNeedsRbac,
} from "../store/sessions.ts";

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LOCKOUT_THRESHOLD = 5;
const LOCKOUT_WINDOW_MS = 10 * 60 * 1000;
const LOCKOUT_DURATION_MS = 10 * 60 * 1000;

export const USERNAME = "admin";
export const CSRF_HEADER = "x-requested-with";
export const CSRF_VALUE = "co-maintainer";
export const SESSION_COOKIE = "cm";
export const OAUTH_STATE_COOKIE = "cm_oauth_state";
const SESSION_TTL_SEC = 7 * 24 * 60 * 60;
const OAUTH_STATE_TTL_SEC = 600;

/** Which sign-in methods a running `serve` accepts. Resolved once at
 * startup (CLI flag, falling back to config) and threaded through
 * `AppDeps`/`PageDeps`, every route reads the same resolved value. */
export type AuthMethods = { password: boolean; github: boolean };

async function sha256Hex(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** Hashing both sides to a fixed-length digest before comparing means the
 * XOR loop's timing depends on neither the password's length nor content,
 * closing the timing side-channel a plain `!==` leaves open. */
async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [ah, bh] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let index = 0; index < ah.length; index++) {
    diff |= ah.charCodeAt(index) ^ bh.charCodeAt(index);
  }
  return diff === 0;
}

export function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const MAX_FAILURE_ENTRIES = 10_000;

type Attempt = { failures: number; firstFailureAt: number };
type Lock = { firstFailureAt: number; lockedUntil: number };

// In memory, one entry per address, in one of two maps. A Map iterates in
// insertion order, so `attempts` is oldest first and `locks` is soonest to end
// first, and clearing the dead entries stops at the first live one.
const attempts = new Map<string, Attempt>();
const locks = new Map<string, Lock>();

export function recordAuthFailure(ip: string): void {
  recordFailure(ip);
}

export function isLockedOut(ip: string): boolean {
  const lock = locks.get(ip);
  if (!lock) return false;
  if (Date.now() >= lock.lockedUntil) {
    locks.delete(ip);
    return false;
  }
  return true;
}

function removeExpired(now: number): void {
  for (const [ip, attempt] of attempts) {
    if (now - attempt.firstFailureAt <= LOCKOUT_WINDOW_MS) break;
    attempts.delete(ip);
  }
  for (const [ip, lock] of locks) {
    if (now < lock.lockedUntil) break;
    locks.delete(ip);
  }
}

function lock(ip: string, firstFailureAt: number, now: number): void {
  attempts.delete(ip);
  // Deleted first so that a longer lock moves to the back of the order.
  locks.delete(ip);
  locks.set(ip, { firstFailureAt, lockedUntil: now + LOCKOUT_DURATION_MS });
}

function recordFailure(ip: string): void {
  const now = Date.now();
  removeExpired(now);
  const held = locks.get(ip);
  if (held) {
    // Inside the window a further failure pushes the end of the lock out.
    // After it the lock runs out as it stands.
    if (now - held.firstFailureAt <= LOCKOUT_WINDOW_MS) {
      lock(ip, held.firstFailureAt, now);
    }
    return;
  }
  const attempt = attempts.get(ip);
  if (attempt) {
    attempt.failures++;
    if (attempt.failures >= LOCKOUT_THRESHOLD) {
      lock(ip, attempt.firstFailureAt, now);
    }
    return;
  }
  if (attempts.size + locks.size >= MAX_FAILURE_ENTRIES) {
    const oldest = attempts.keys().next().value;
    // A list of nothing but locks has no room: none of them may be dropped.
    if (oldest === undefined) return;
    attempts.delete(oldest);
  }
  attempts.set(ip, { failures: 1, firstFailureAt: now });
}

function recordSuccess(ip: string): void {
  attempts.delete(ip);
  locks.delete(ip);
}

export function hasCsrfHeader(request: Request): boolean {
  return request.headers.get(CSRF_HEADER) === CSRF_VALUE;
}

export type LoginResult = {
  token: string;
  username: string;
  expiresAt: string;
};

export type PasswordStore = {
  verify(password: string): Promise<boolean>;
  set(password: string): Promise<void>;
};

/** Holds the password in memory only: what `createApp` uses when `serve` did
 * not hand it a config-backed store. */
export function memoryPasswordStore(initial: string): PasswordStore {
  let current = initial;
  return {
    verify: async (password) =>
      current !== "" && (await constantTimeEqual(password, current)),
    set: async (password) => {
      current = password;
    },
  };
}

/** Reads the hash on every check, so a change made from the dashboard or
 * `co-maintainer set` applies without restarting `serve`. */
export function configPasswordStore(): PasswordStore {
  return {
    verify: async (password) => {
      const stored = readConfig().dashboardPasswordHash;
      return stored ? await verifyPasswordHash(password, stored) : false;
    },
    set: async (password) => {
      await writeUserConfig({
        dashboardPasswordHash: await hashPassword(password),
      });
    },
  };
}

/** A locked-out attempt is indistinguishable from a wrong password to the
 * caller, so a probe gains nothing either way. */
export async function checkPassword(
  password: string,
  store: PasswordStore,
  ip: string,
): Promise<boolean> {
  if (isLockedOut(ip) || !(await store.verify(password))) {
    recordFailure(ip);
    return false;
  }
  recordSuccess(ip);
  return true;
}

export async function login(
  password: string,
  store: PasswordStore,
  ip: string,
): Promise<LoginResult | undefined> {
  if (!(await checkPassword(password, store, ip))) return undefined;
  return await createSession();
}

/** How long a sign-in link from `co-maintainer login-link` lives. */
export const LOGIN_LINK_TTL_MS = 5 * 60 * 1000;

/** A one-time sign-in link's token for `host`, 256 random bits. Only its
 * hash is stored, and it replaces any older link. */
export async function createLoginLink(host: string): Promise<string> {
  const token = randomToken();
  const expiresAt = new Date(Date.now() + LOGIN_LINK_TTL_MS).toISOString();
  replaceLoginLink(await sha256Hex(token), host.toLowerCase(), expiresAt);
  return token;
}

/** Spends a sign-in link and opens a session. A locked out address is
 * refused before the link is touched, so it cannot burn it, and a wrong
 * link counts toward the same lockout as a wrong password. */
export async function loginWithLink(
  token: string,
  host: string,
  ip: string,
): Promise<LoginResult | undefined> {
  if (
    isLockedOut(ip) ||
    !spendLoginLink(
      await sha256Hex(token),
      host.toLowerCase(),
      readConfig().credentialsChangedAt,
    )
  ) {
    recordFailure(ip);
    return undefined;
  }
  recordSuccess(ip);
  return await createSession();
}

export async function revokeOtherSessions(keepToken: string): Promise<void> {
  deleteOtherSessions(await sha256Hex(keepToken));
}

/** Issues a session for the one dashboard identity, bypassing the password
 * check, used after GitHub OAuth has already verified the caller. A GitHub
 * sign-in passes the login, so the session names the person. */
export async function createSession(
  username: string = USERNAME,
  needsRbac = false,
): Promise<LoginResult> {
  const token = randomToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  insertSession(await sha256Hex(token), username, expiresAt, needsRbac);
  return { token, username, expiresAt };
}

export async function verifySession(
  token: string,
): Promise<{ username: string } | undefined> {
  const session = getSession(await sha256Hex(token));
  if (!session) return undefined;
  // Read per check, like the password hash, so a credential changed with
  // `co-maintainer set` signs everyone out without restarting `serve`.
  const changedAt = readConfig().credentialsChangedAt;
  if (changedAt && session.created_at < changedAt) return undefined;
  return { username: session.username };
}

/** Ends a session that only the list of users allowed, for when the module
 * that holds the list is closed: a user added there would otherwise keep a
 * dashboard where nothing is asked. */
export async function endListOnlySession(token: string): Promise<void> {
  const hash = await sha256Hex(token);
  if (sessionNeedsRbac(hash)) deleteSession(hash);
}

export async function logout(token: string): Promise<void> {
  deleteSession(await sha256Hex(token));
}

function readCookie(request: Request, name: string): string | undefined {
  const cookie = request.headers.get("cookie") ?? "";
  // punctuation: code, a Cookie header value is split at its semicolons
  for (const part of cookie.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    if (trimmed.slice(0, eq) === name) return trimmed.slice(eq + 1);
  }
}

export function readBearerToken(request: Request): string | undefined {
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return undefined;
  const token = header.slice("Bearer ".length).trim();
  return token || undefined;
}

export function readSessionToken(request: Request): string | undefined {
  const bearer = readBearerToken(request);
  if (bearer) return bearer;
  return readCookie(request, SESSION_COOKIE);
}

export function sessionCookieHeader(token: string, secure: boolean): string {
  const flags = [
    `${SESSION_COOKIE}=${token}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${SESSION_TTL_SEC}`,
  ];
  if (secure) flags.push("Secure");
  // punctuation: code, the Cookie header joins its attributes with a semicolon
  return flags.join("; ");
}

export function clearSessionCookieHeader(secure: boolean): string {
  const flags = [
    `${SESSION_COOKIE}=`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0",
  ];
  if (secure) flags.push("Secure");
  // punctuation: code, the Cookie header joins its attributes with a semicolon
  return flags.join("; ");
}

/** The GitHub OAuth `state` param, plus the post-login `next` path,
 * round-tripped through an HttpOnly cookie instead of server memory, one
 * admin, one in-flight login at a time, so a cookie is all this needs. */
export function readOauthState(
  request: Request,
): { state: string; next: string } | undefined {
  const value = readCookie(request, OAUTH_STATE_COOKIE);
  if (!value) return undefined;
  const sep = value.indexOf(":");
  if (sep === -1) return { state: value, next: "/" };
  try {
    return {
      state: value.slice(0, sep),
      next: decodeURIComponent(value.slice(sep + 1)),
    };
  } catch {
    return undefined;
  }
}

export function oauthStateCookieHeader(
  state: string,
  next: string,
  secure: boolean,
): string {
  const flags = [
    `${OAUTH_STATE_COOKIE}=${state}:${encodeURIComponent(next)}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${OAUTH_STATE_TTL_SEC}`,
  ];
  if (secure) flags.push("Secure");
  // punctuation: code, the Cookie header joins its attributes with a semicolon
  return flags.join("; ");
}

export function clearOauthStateCookieHeader(secure: boolean): string {
  const flags = [
    `${OAUTH_STATE_COOKIE}=`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0",
  ];
  if (secure) flags.push("Secure");
  // punctuation: code, the Cookie header joins its attributes with a semicolon
  return flags.join("; ");
}
