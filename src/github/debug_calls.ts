/** `--debug` prints every call the `gh` and token clients make, one line each
 * on stderr, so a user can count them against `gh api rate_limit`. The switch
 * is process wide because a retry or a quota read makes calls the caller
 * never sees. */
let enabled = false;
let printed = 0;

export function setDebugCalls(on: boolean): void {
  enabled = on;
  printed = 0;
}

/** How many call lines `--debug` printed since it was switched on. */
export function debugCallCount(): number {
  return printed;
}

/** The line for one call: `[gh] GET repos/o/r/commits?page=2`. */
export function debugCallLine(
  via: "gh" | "http",
  method: string,
  endpoint: string,
): string {
  return `[${via}] ${method} ${endpoint}`;
}

export function noteDebugCall(
  via: "gh" | "http",
  method: string,
  endpoint: string,
): void {
  if (!enabled) return;
  printed++;
  console.error(debugCallLine(via, method, endpoint));
}

/** `gh api` options that take the next argument as their value. */
const VALUE_OPTIONS = new Set([
  "--input",
  "-F",
  "--field",
  "-f",
  "--raw-field",
  "-H",
  "--header",
  "-q",
  "--jq",
  "-t",
  "--template",
  "--cache",
  "--hostname",
]);

/** Method and endpoint of a `gh api` argument list, or undefined when it is
 * not an API call. */
export function ghArgsCall(
  args: string[],
): { method: string; endpoint: string } | undefined {
  if (args[0] !== "api") return undefined;
  let method = "GET";
  let endpoint: string | undefined;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-X" || arg === "--method") {
      method = args[++i] ?? method;
    } else if (arg.startsWith("--method=")) {
      method = arg.slice("--method=".length) || method;
    } else if (arg.startsWith("-X") && arg.length > 2) {
      method = arg.slice(2);
    } else if (VALUE_OPTIONS.has(arg)) {
      i++;
    } else if (!arg.startsWith("-") && endpoint === undefined) {
      endpoint = arg;
    }
  }
  return endpoint === undefined ? undefined : { method, endpoint };
}
