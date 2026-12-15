/** Path globs for `review --exclude=GLOB` and the repository's saved
 * `reviewExcludeGlobs`. A glob is matched against the whole repo-relative
 * path with `/` separators.
 *
 * - `*` any characters except `/`
 * - `?` one character except `/`
 * - `**` any characters including `/`, and `**` followed by `/` also matches
 *   no directory at all, so `**` + `/x.json` matches `x.json` too
 *
 * There is no brace or bracket syntax, so a comma is never part of a glob and
 * can separate a saved list. */

/** Why a glob cannot be used, or undefined when it can. */
export function globError(glob: string): string | undefined {
  if (glob.trim() === "") return "A glob cannot be empty.";
  if (/[{}[\]]/.test(glob)) {
    return `The glob ${glob} uses { } or [ ], which are not supported. Pass one --exclude per pattern.`;
  }
  if (glob.startsWith("/") || glob.startsWith("../")) {
    return `The glob ${glob} must be relative to the repository root.`;
  }
  return undefined;
}

export function globToRegExp(glob: string): RegExp {
  const pattern = glob.replace(/^\.\//, "");
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          source += "(?:.*/)?";
          i += 2;
        } else {
          source += ".*";
          i += 1;
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

/** Splits a saved comma list into globs, dropping blanks. */
export function splitGlobs(list: string): string[] {
  return list
    .split(",")
    .map((glob) => glob.trim())
    .filter(Boolean);
}

/** The globs that match `path`, in the order given. */
export function matchingGlobs(path: string, globs: string[]): string[] {
  return globs.filter((glob) => globToRegExp(glob).test(path));
}
