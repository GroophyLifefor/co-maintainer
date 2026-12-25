import { isIP } from "node:net";

/** The rightmost entry is the one the nearest trusted proxy appended, so a
 * client cannot forge it the way it can the entries to its left. */
export function clientAddress(request: Request, socketAddress: string): string {
  const last = request.headers.get("x-forwarded-for")?.split(",").pop()?.trim();
  return last && isIP(last) ? last : socketAddress;
}

let proxyWarned = false;

/** For a login request to a server that does not trust a proxy: says once per
 * process that the lockout is counting the proxy's address. */
export function warnUntrustedProxy(request: Request): void {
  if (proxyWarned || !request.headers.has("x-forwarded-for")) return;
  proxyWarned = true;
  console.warn(
    "[serve] Login requests carry X-Forwarded-For but trustProxy is off: every client shares the proxy address, so one client's wrong passwords lock out everyone. Turn on trustProxy if a proxy you control sits in front.",
  );
}

export function forwardedHttps(request: Request): boolean {
  const last = request.headers
    .get("x-forwarded-proto")
    ?.split(",")
    .pop()
    ?.trim()
    .toLowerCase();
  return last === "https";
}
