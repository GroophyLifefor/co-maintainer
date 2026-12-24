import assert from "node:assert/strict";
import { test } from "node:test";
import { breakMentions } from "./mentions.ts";

/** Reads better than the invisible character in the cases below. */
const broken = (text: string) =>
  breakMentions(text).replaceAll(String.fromCharCode(0x200b), "^");

test("code keeps its @, in every form of fence and span", () => {
  for (const text of [
    "``a ` @bob`` and `@carol`",
    "~~~\n@bob\n~~~",
    "````md\n```\n@bob\n```\n````",
    "- step:\n\n    ```ts\n    // @bob\n    ```",
    "- ```\n  @bob\n  ```",
    "> ```\n> @bob\n> ```",
    "```\n@bob, never closed",
    "| `@bob` | `@carol` |",
    "a | b\n--|--\n`@bob` | c",
    "run `a | @bob` now",
  ]) {
    assert.equal(broken(text), text);
  }
});

test("backticks that do not make code do not hide a mention", () => {
  for (const [text, expected] of [
    ["a ``` b\n\n@bob\n\n``` c", "a ``` b\n\n@^bob\n\n``` c"],
    ["- a `\n- @bob `", "- a `\n- @^bob `"],
    ["\\`@bob\\`", "\\`@^bob\\`"],
    ["``@bob`", "``@^bob`"],
    ["| ` | @bob ` |", "| ` | @^bob ` |"],
    ["  | ` | @bob ` |", "  | ` | @^bob ` |"],
    ["a | b\n--|--\n` | @bob `", "a | b\n--|--\n` | @^bob `"],
    ["> ` | @bob `\n> :-- | --:", "> ` | @^bob `\n> :-- | --:"],
    ["text\n\n    ```\n\n@bob", "text\n\n    ```\n\n@^bob"],
    ["> ```\n> code\n\n@bob", "> ```\n> code\n\n@^bob"],
    ["- ```\n  code\n\n@bob", "- ```\n  code\n\n@^bob"],
    ["```\ncode\n```\n@bob", "```\ncode\n```\n@^bob"],
  ]) {
    assert.equal(broken(text!), expected);
  }
});

test("an @ written as an entity is broken, an e-mail address is not", () => {
  assert.equal(
    broken("&#64;bob &#x40;bob &commat;bob josé@x.org \\@bob @@bob"),
    "&#64;^bob &#x40;^bob &commat;^bob josé@x.org \\@^bob @@^bob",
  );
});

test("a web link is left as is, wherever its @ is", () => {
  for (const text of [
    "https://www.npmjs.com/package/@types/node",
    "[post](https://medium.com/@bob/post)",
    "<https://example.com:8080/a?b=/@bob>",
    "https://example.com?user=@bob",
    "[list](https://example.com/list?a=1&@bob)",
    "https://example.com#@bob",
    "https://example.com?user=_@bob",
    "https://example.com#section,@bob",
    "https://example.com/a-@bob",
  ]) {
    assert.equal(broken(text), text);
  }
  for (const [text, expected] of [
    ["https://example.com/ /@bob", "https://example.com/ /@^bob"],
    ["https://example.com/`x @bob", "https://example.com/`x @^bob"],
    ["[a](https://example.com/),@bob", "[a](https://example.com/),@^bob"],
    ["https:///@bob", "https:///@^bob"],
    ["xhttps://example.com/@bob", "xhttps://example.com/@^bob"],
    ["see /@bob", "see /@^bob"],
    ["see ?user=@bob", "see ?user=@^bob"],
    ["https://example.com?a=1 b=@bob", "https://example.com?a=1 b=@^bob"],
  ]) {
    assert.equal(broken(text!), expected);
  }
});
