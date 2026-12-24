/** Text the model wrote is posted to GitHub with its mentions broken, so a
 * prompt injection in a diff or a comment cannot make the App ping a person
 * or a team. Code is left as it is, GitHub does not mention from it. Where
 * the Markdown is unclear the mention is broken: an extra invisible
 * character costs nothing, a missed one pings someone. */

/** A backslash escape, a code span or a web link (the first group, kept), or
 * an `@` that starts a mention, also written as an HTML entity. A letter or a
 * digit right before it makes an e-mail address. A web link is kept whole, so
 * it still leads where it did. It ends at whitespace, `<`, `>`, `)`, `]`, or
 * before a backtick or a backslash, which may belong to code. A span counts
 * only on one line: across lines, a list item or a table can end it before its
 * closing backtick. */
const TOKEN =
  /(\\[\\`]|(?<!`)(`+)(?!`).*?(?<!`)\2(?!`)|`+|(?<![^\s(<])https?:\/\/[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+(?::\d+)?[/?#][^\s<>)\]`\\]*)|(?<![\p{L}\p{N}])(?:@|&#0*64;|&#[xX]0*40;|&commat;)(?=[\p{L}\p{N}-])/gu;
const QUOTE = /^(?: {0,3}> ?)*/;
const LIST_ITEM = /^ *(?:[-+*]|\d{1,9}[.)]) {1,4}/;
const FENCE_OPEN = /^( *)(`{3,}(?=[^`]*$)|~{3,})/;
const FENCE_CLOSE = /^ *(`{3,}|~{3,})[ \t]*\r?$/;
// The line under a table's header. It has a pipe, which the caller checks.
const DELIMITER_ROW = /^ *\|? *:?-+:? *(\| *:?-+:? *)*\|? *\r?$/;

// Built from its code: the formatter rewrites a `\u` escape into the
// character itself, which is invisible.
const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);

function breakLine(line: string): string {
  return line.replace(TOKEN, (token: string, kept: string | undefined) =>
    kept === undefined ? `${token}${ZERO_WIDTH_SPACE}` : token,
  );
}

/** `text` with a zero-width space after every `@` outside code that GitHub
 * could read as a mention. */
export function breakMentions(text: string): string {
  let fence: { mark: string; quotes: number; indent: number } | undefined;
  // Where the current list item's text starts, 0 outside a list.
  let listIndent = 0;
  // Inside a table, whose rows need no leading pipe. It ends at a blank line.
  let table = false;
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
      const item = LIST_ITEM.exec(rest)?.[0];
      if (item) listIndent = item.length;
      else if (rest.trim() && indent < listIndent) listIndent = 0;
      const open = FENCE_OPEN.exec(rest.slice(item?.length ?? 0));
      // Further in than this, backticks are not a fence.
      if (
        open &&
        (item ? open[1]!.length : indent) <= (item ? 0 : listIndent) + 3
      ) {
        fence = { mark: open[2]!, quotes, indent: listIndent };
        return line;
      }
      const next = lines[index + 1]?.replace(QUOTE, "") ?? "";
      if (!rest.trim()) table = false;
      else if (next.includes("|") && DELIMITER_ROW.test(next)) table = true;
      // A table cell ends a code span too.
      return table || rest.trimStart().startsWith("|")
        ? quote +
            rest
              .split(/(?<!\\)\|/)
              .map(breakLine)
              .join("|")
        : breakLine(line);
    })
    .join("\n");
}
