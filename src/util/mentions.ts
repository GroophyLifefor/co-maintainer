/** Text the model wrote is posted to GitHub with its mentions broken, so a
 * prompt injection in a diff or a comment cannot make the App ping a person
 * or a team. Code is left as it is, GitHub does not mention from it. Where
 * the Markdown is unclear the mention is broken: an extra invisible
 * character costs nothing, a missed one pings someone.
 *
 * Raw HTML and autolinks bind as tightly as code, so a backtick or a fence
 * inside them opens nothing. From a `<` that may start one, nothing counts as
 * code. Where it may run over several lines and a fence line turns up in it,
 * it is unknown which fences are real, and nothing after counts as code. */

// A web link is kept whole, so it still leads where it did. It ends at
// whitespace, `<`, `>`, `)`, `]`, or before a backtick or a backslash, which
// may belong to code.
const LINK =
  /(?<![^\s(<])https?:\/\/[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+(?::\d+)?[/?#][^\s<>)\]`\\]*/u
    .source;
// An `@` that starts a mention, also written as an HTML entity. A letter or a
// digit right before it makes an e-mail address.
const AT =
  /(?<![\p{L}\p{N}])(?:@|&#0*64;|&#[xX]0*40;|&commat;)(?=[\p{L}\p{N}-])/u
    .source;
// A `<` that may start raw HTML, a web autolink or an e-mail autolink.
const ANGLE = /<(?=[A-Za-z/!?]|[\w.!#$%&'*+/=?^`{|}~-]+@)/u.source;

/** A backslash escape or a web link (the first group, kept), a code span
 * (second, kept), a lone run of backticks (third), a `<` (fourth), or an `@`
 * to break. A span counts only on one line: across lines, a list item or a
 * table can end it before its closing backtick. */
const TOKEN = new RegExp(
  String.raw`(\\[\\\x60<]|${LINK})|((?<!\x60)(\x60+)(?!\x60).*?(?<!\x60)\3(?!\x60))|(\x60+)|(${ANGLE})|${AT}`,
  "gu",
);
// The same where nothing is code.
const RAW_TOKEN = new RegExp(`(${LINK})|${AT}`, "gu");
// A tag or an autolink that is complete on its line.
const COMPLETE_TAG =
  /^<(?:\/?[A-Za-z][A-Za-z0-9-]*(?:\s+[^\s"'=<>`]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?|[A-Za-z][A-Za-z0-9+.-]+:[^\s<>]*)>/;
// Raw HTML that a blank line does not end, with what ends it.
const LONG_HTML: [RegExp, RegExp][] = [
  [/^<!--/, /-->/],
  [
    /^<(?:pre|script|style|textarea)(?![\w-])/i,
    /<\/(?:pre|script|style|textarea)>/i,
  ],
  [/^<\?/, /\?>/],
  [/^<!\[CDATA\[/, /\]\]>/],
  [/^<![A-Za-z]/, />/],
];
const QUOTE = /^(?: {0,3}> ?)*/;
const LIST_ITEM = /^ *(?:[-+*]|\d{1,9}[.)]) {1,4}/;
const FENCE_OPEN = /^( *)(`{3,}(?=[^`]*$)|~{3,})/;
const FENCE_CLOSE = /^ *(`{3,}|~{3,})[ \t]*\r?$/;
// The line under a table's header. It has a pipe, which the caller checks.
const DELIMITER_ROW = /^ *\|? *:?-+:? *(\| *:?-+:? *)*\|? *\r?$/;

// Built from its code: the formatter rewrites a `\u` escape into the
// character itself, which is invisible.
const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);

function breakRaw(text: string): string {
  return text.replace(RAW_TOKEN, (token: string, link: string | undefined) =>
    link === undefined ? `${token}${ZERO_WIDTH_SPACE}` : token,
  );
}

/** `line` broken up to its first `<` as Markdown and from there as raw text,
 * with where that `<` is and whether backticks were left unpaired before it.
 * `spans` is false where a backtick may close a span from an earlier line. */
function breakLine(line: string, spans: boolean) {
  let angle: number | undefined;
  let unpaired = false;
  for (const match of line.matchAll(TOKEN)) {
    if (match[4] !== undefined) unpaired = true;
    if (match[5] !== undefined) {
      angle = match.index;
      break;
    }
  }
  const head = line.slice(0, angle);
  const text = spans
    ? head.replace(TOKEN, (token: string, ...groups: unknown[]) =>
        (groups[0] ?? groups[1] ?? groups[3])
          ? token
          : `${token}${ZERO_WIDTH_SPACE}`,
      )
    : breakRaw(head);
  return {
    text: text + (angle === undefined ? "" : breakRaw(line.slice(angle))),
    angle,
    unpaired,
  };
}

/** `text` with a zero-width space after every `@` outside code that GitHub
 * could read as a mention. */
export function breakMentions(text: string): string {
  let fence: { mark: string; quotes: number; indent: number } | undefined;
  // Where the current list item's text starts, 0 outside a list.
  let listIndent = 0;
  // Inside a table, whose rows need no leading pipe. It ends at a blank line.
  let table = false;
  // Raw HTML that may still be open: until a blank line, or until its end.
  let untilBlank = false;
  let ends: RegExp[] = [];
  // Set for good once it is unknown which fences are real.
  let lost = false;
  // False after unpaired backticks, up to the end of the paragraph.
  let spans = true;
  return text
    .split("\n")
    .map((line, index, lines) => {
      const quote = QUOTE.exec(line)![0];
      const quotes = quote.split(">").length - 1;
      const rest = line.slice(quote.length);
      const indent = rest.length - rest.trimStart().length;
      if (fence) {
        const left = rest.trim() !== "" && indent < fence.indent;
        if (quotes >= fence.quotes && !left) {
          const close = FENCE_CLOSE.exec(rest)?.[1];
          if (
            close?.startsWith(fence.mark) &&
            quotes === fence.quotes &&
            indent <= fence.indent + 3
          ) {
            fence = undefined;
          }
          return line;
        }
        // The quote or the list item holding the fence ended, and it with it.
        fence = undefined;
      }
      if (lost) return breakRaw(line);
      const item = LIST_ITEM.exec(rest)?.[0];
      if (item) listIndent = item.length;
      else if (rest.trim() && indent < listIndent) listIndent = 0;
      const open = FENCE_OPEN.exec(rest.slice(item?.length ?? 0));
      if (!rest.trim()) {
        untilBlank = false;
        spans = true;
      }
      const raw = untilBlank || ends.length > 0;
      if (raw && FENCE_OPEN.test(rest.slice(item?.length ?? 0))) {
        lost = true;
        return breakRaw(line);
      }
      // Further in than this, backticks are not a fence.
      if (
        open &&
        (item ? open[1]!.length : indent) <= (item ? 0 : listIndent) + 3
      ) {
        fence = { mark: open[2]!, quotes, indent: listIndent };
        spans = true;
        return line;
      }
      const next = lines[index + 1]?.replace(QUOTE, "") ?? "";
      if (!rest.trim()) table = false;
      else if (next.includes("|") && DELIMITER_ROW.test(next)) table = true;
      // A table cell ends a code span too.
      const cells =
        table || rest.trimStart().startsWith("|")
          ? rest.split(/(?<!\\)\|/)
          : [rest];
      let angle: number | undefined;
      let before = 0;
      const out = cells.map((cell) => {
        if (raw || angle !== undefined) {
          before += cell.length + 1;
          return breakRaw(cell);
        }
        const result = breakLine(cell, spans);
        if (result.angle !== undefined) angle = before + result.angle;
        if (result.unpaired && cells.length === 1) spans = false;
        before += cell.length + 1;
        return result.text;
      });
      // What this line leaves open.
      ends = ends.filter((end) => !end.test(rest));
      for (const match of rest.matchAll(new RegExp(ANGLE, "g"))) {
        // Before the first `<` outside code, a `<` is inside a code span.
        if (!raw && (angle === undefined || match.index < angle)) continue;
        const html = rest.slice(match.index);
        const long = LONG_HTML.find(([start]) => start.test(html));
        if (long) {
          if (!long[1].test(html.slice(2))) ends.push(long[1]);
        } else if (
          /^ *$/.test(rest.slice(item?.length ?? 0, match.index)) ||
          !COMPLETE_TAG.test(html)
        ) {
          untilBlank = true;
        }
      }
      return quote + out.join("|");
    })
    .join("\n");
}
