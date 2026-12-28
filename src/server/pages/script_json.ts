/** JSON for a `<script>` element: `<`, `>`, `&`, U+2028 and U+2029 are written
 * as `\u` escapes, so a value can neither close the element nor break a line of
 * the script. The value read back is the same. */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
