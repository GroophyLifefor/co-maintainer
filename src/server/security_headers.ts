/** The headers every dashboard response carries. There is no `script-src` or
 * `style-src` rule: pages use inline scripts and styles. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  // punctuation: code, a Content-Security-Policy separates its directives with semicolons
  "content-security-policy":
    "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
};

/** A copy of `response` with the security headers it does not set itself.
 * A copy, because the headers of `Response.redirect` cannot be changed. */
export function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
