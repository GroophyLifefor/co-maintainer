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
