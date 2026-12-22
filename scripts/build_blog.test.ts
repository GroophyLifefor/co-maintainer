/** The blog: the rules every post follows, and the pages the build wrote.
 *
 * The committed pages under docs/blog/ are read the way the other hand
 * written pages are, so a post whose page was never rebuilt fails here. */
import { test } from "node:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  checkPost,
  faqJsonLd,
  faqPairs,
  INSTALL_EVENT,
  localizeLinks,
  parseFrontMatter,
  parsePost,
  readPosts,
  withoutCode,
} from "./build_blog.ts";
import { SITE_ORIGIN } from "./build_docs.ts";

/** The text a browser shows for an attribute or element value. */
function decode(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const docs = join(root, "docs");
const posts = readdirSync(join(root, "blog")).filter((f) => f.endsWith(".md"));

const goodBody = [
  "A direct answer first.",
  "",
  `See [probe](${SITE_ORIGIN}/docs/probe.html) and [serve](${SITE_ORIGIN}/docs/serve.html).`,
  "",
  `Read the [getting started guide](${SITE_ORIGIN}/docs/getting-started.html).`,
].join("\n");
const front = (extra = "") =>
  [
    "---",
    "title: A post",
    "description: " + "How do you run it on your own server? ".repeat(4).trim(),
    "date: 2026-12-02",
    extra,
    "---",
    "",
  ].join("\n");

test("front matter is split from the body", () => {
  const { fields, body } = parseFrontMatter(front() + goodBody, "x");
  if (fields["title"] !== "A post") throw new Error("title was not read");
  if (!body.startsWith("A direct answer")) throw new Error("body is wrong");
});

test("a post with a long title, a short description or an h1 is refused", () => {
  const long = front("short_title: " + "x".repeat(50)) + goodBody;
  for (const [name, text] of [
    ["long title", long],
    [
      "short description",
      long.replace(/description: .*/, "description: short"),
    ],
    ["h1 in body", front() + "# Another h1\n\n" + goodBody],
  ] as const) {
    let refused = false;
    try {
      parsePost(
        "a-post",
        name === "long title" ? text : text.replace(/short_title:.*\n/, ""),
        "2026-12-02",
      );
    } catch {
      refused = true;
    }
    if (!refused) throw new Error(`${name} was accepted`);
  }
});

test("a post needs two docs links, the install guide last, and a link to another post", () => {
  const ok = parsePost("a-post", front() + goodBody, "2026-12-02");
  checkPost(ok, [ok], SITE_ORIGIN);
  const oneDoc = parsePost(
    "a-post",
    front() + `Only [guide](${SITE_ORIGIN}/docs/getting-started.html).`,
    "2026-12-02",
  );
  let refused = false;
  try {
    checkPost(oneDoc, [oneDoc], SITE_ORIGIN);
  } catch {
    refused = true;
  }
  if (!refused) throw new Error("a post with one docs link was accepted");
  const other = parsePost("other-post", front() + goodBody, "2026-12-02");
  refused = false;
  try {
    checkPost(ok, [ok, other], SITE_ORIGIN);
  } catch {
    refused = true;
  }
  if (!refused)
    throw new Error("a post without a link to another post was accepted");
});

test("faq questions become FAQPage JSON-LD", () => {
  const html =
    "<h2>FAQ</h2><h3>Is it free?</h3><p>Yes, <code>MIT</code>.</p><h3>Where?</h3><p>Your server.</p><h2>Next</h2>";
  const pairs = faqPairs(html);
  if (pairs.length !== 2 || pairs[0]!.a !== "Yes, MIT.") {
    throw new Error(JSON.stringify(pairs));
  }
  const ld = faqJsonLd(pairs) as { "@type": string; mainEntity: unknown[] };
  if (ld["@type"] !== "FAQPage" || ld.mainEntity.length !== 2) {
    throw new Error("bad FAQPage");
  }
});

test("every built post page has the head, JSON-LD and links the blog promises", () => {
  if (posts.length === 0) throw new Error("no posts in blog/");
  const sitemap = readFileSync(join(docs, "sitemap.xml"), "utf8");
  if (!sitemap.includes(`${SITE_ORIGIN}/blog/</loc>`)) {
    throw new Error("sitemap lacks the blog list page");
  }
  for (const file of posts) {
    const slug = file.replace(/\.md$/, "");
    const page = join(docs, "blog", `${slug}.html`);
    if (!existsSync(page)) {
      throw new Error(
        `docs/blog/${slug}.html is missing, run npm run docs:build`,
      );
    }
    const html = readFileSync(page, "utf8");
    const url = `${SITE_ORIGIN}/blog/${slug}.html`;
    if (!sitemap.includes(`<loc>${url}</loc>`)) {
      throw new Error(`sitemap lacks ${url}`);
    }
    if (!html.includes(`<link rel="canonical" href="${url}">`)) {
      throw new Error(`${slug}: canonical is not ${url}`);
    }
    const title = decode(/<title>([^<]*)<\/title>/.exec(html)?.[1] ?? "");
    if (!title.endsWith(" · co-maintainer") || title.length > 60) {
      throw new Error(`${slug}: <title> "${title}" breaks the rule`);
    }
    const description = decode(
      /<meta name="description" content="([^"]*)"/.exec(html)?.[1] ?? "",
    );
    if (description.length < 120 || description.length > 160) {
      throw new Error(
        `${slug}: description is ${description.length} characters`,
      );
    }
    if ((html.match(/<h1[\s>]/g) ?? []).length !== 1) {
      throw new Error(`${slug}: wanted exactly one h1`);
    }
    for (const prop of ["og:title", "og:description"]) {
      if (!html.includes(`property="${prop}"`))
        throw new Error(`${slug}: no ${prop}`);
    }
    const blocks = [
      ...html.matchAll(
        /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g,
      ),
    ].map((m) => JSON.parse(m[1]!) as Record<string, unknown>);
    const article = blocks.find((b) => b["@type"] === "Article");
    for (const key of ["headline", "datePublished", "dateModified", "author"]) {
      if (!article?.[key])
        throw new Error(`${slug}: Article JSON-LD lacks ${key}`);
    }
    if (!html.includes(`data-umami-event="${INSTALL_EVENT}"`)) {
      throw new Error(`${slug}: no ${INSTALL_EVENT} event on the install link`);
    }
    const docsLinks = new Set(
      [...html.matchAll(/href="\.\.\/docs\/([^"?#]+)/g)].map((m) => m[1]),
    );
    docsLinks.delete("getting-started.html");
    if (docsLinks.size < 1) {
      throw new Error(
        `${slug}: links the install guide but no other docs page`,
      );
    }
  }
});

test("blog pages share the comparison page's header and footer links", () => {
  const nav = (html: string, tag: string, page: string) => {
    const block =
      new RegExp(`<${tag}[\\s>][\\s\\S]*?</${tag}>`).exec(html)?.[0] ?? "";
    const inner = /<nav>([\s\S]*?)<\/nav>/.exec(block)?.[1] ?? "";
    return [
      ...inner.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g),
    ].map(
      ([, href, text]) =>
        `${text!.replace(/<[^>]+>/g, "").trim()} -> ${new URL(href!, `${SITE_ORIGIN}/${page}`).href}`,
    );
  };
  const reference = "vs/coderabbit.html";
  const want = readFileSync(join(docs, reference), "utf8");
  const pages = [
    "blog/index.html",
    ...posts.map((p) => `blog/${p.replace(/\.md$/, ".html")}`),
  ];
  for (const page of pages) {
    const html = readFileSync(join(docs, page), "utf8");
    for (const tag of ["header", "footer"]) {
      const expected = nav(want, tag, reference);
      const got = nav(html, tag, page);
      if (expected.length === 0) {
        throw new Error(`${reference} has no ${tag} links`);
      }
      if (JSON.stringify(got) !== JSON.stringify(expected)) {
        throw new Error(
          `${page} ${tag} links differ from ${reference}.\n` +
            `${reference}: ${expected.join(" | ")}\n${page}: ${got.join(" | ")}`,
        );
      }
    }
  }
});

test("code, in any fence or span, does not count as prose or links", () => {
  const link = `${SITE_ORIGIN}/docs/probe.html`;
  const text = [
    "Prose.",
    "",
    "~~~",
    `[a](${link})`,
    "~~~",
    "",
    "````md",
    "```",
    `[b](${link})`,
    "```",
    "````",
    "",
    `Inline \`[c](${link})\` stays code.`,
    "",
    "Then an indented block:",
    "",
    `    [e](${link})`,
    "",
    `    [f](${link})`,
    "",
    "> Quoted fence:",
    "> ```",
    `> [g](${link})`,
    "> ```",
    "",
    "> Quoted tilde fence:",
    "> ~~~",
    `> [h](${link})`,
    "> ~~~",
  ].join("\n");
  if (withoutCode(text).includes(link)) {
    throw new Error("a link inside code was counted");
  }
  const real = `[d](${link})`;
  if (!withoutCode(`${text}\n\n${real}`).includes(link)) {
    throw new Error("a link outside code was dropped");
  }
});

test("an indented h1 and an impossible date are refused", () => {
  for (const [name, source] of [
    ["indented h1", front() + "   # Another\n\n" + goodBody],
    ["raw html h1", front() + "<h1>Another</h1>\n\n" + goodBody],
    ["setext h1", front() + "Another\n=======\n\n" + goodBody],
    ["h1 in a quote", front() + "> # Another\n\n" + goodBody],
    ["february 30", front().replace("2026-12-02", "2026-02-30") + goodBody],
    ["month 13", front().replace("2026-12-02", "2026-13-01") + goodBody],
  ] as const) {
    let refused = false;
    try {
      parsePost("a-post", source, "2026-12-02");
    } catch {
      refused = true;
    }
    if (!refused) throw new Error(`${name} was accepted`);
  }
  parsePost("a-post", front() + goodBody, "2026-12-02");
});

test("a missing blog folder is no blog, an unreadable one stops the build", async () => {
  const base = mkdtempSync(join(tmpdir(), "cm-blog-"));
  try {
    const none = await readPosts(
      pathToFileURL(join(base, "missing") + "/"),
      () => undefined,
      SITE_ORIGIN,
    );
    if (none.length !== 0) throw new Error("expected no posts");
    const file = join(base, "not-a-folder");
    writeFileSync(file, "x");
    let failed = false;
    try {
      await readPosts(pathToFileURL(file + "/"), () => undefined, SITE_ORIGIN);
    } catch {
      failed = true;
    }
    if (!failed) throw new Error("a directory read failure was swallowed");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("an image to the install guide is not a link to it", () => {
  const guide = `${SITE_ORIGIN}/docs/getting-started.html`;
  const body = [
    "A direct answer first.",
    "",
    `See [probe](${SITE_ORIGIN}/docs/probe.html) and [serve](${SITE_ORIGIN}/docs/serve.html), also [the guide](${guide}).`,
    "",
    `![install](${guide})`,
  ].join("\n");
  const post = parsePost("a-post", front() + body, "2026-12-02");
  let refused = false;
  try {
    checkPost(post, [post], SITE_ORIGIN);
  } catch {
    refused = true;
  }
  if (!refused) throw new Error("an image ending the post was accepted");
});

test("code does not hide a bad anchor or stand in for the last paragraph", () => {
  const guide = `${SITE_ORIGIN}/docs/getting-started.html`;
  const withCode = parsePost(
    "a-post",
    front() +
      goodBody.replace(
        "A direct answer first.",
        "A direct answer first. Example: `[here](/x)`.",
      ),
    "2026-12-02",
  );
  checkPost(withCode, [withCode], SITE_ORIGIN);
  const endsInCode = parsePost(
    "a-post",
    front() + goodBody + "\n\n```sh\nnpm install -g co-maintainer\n```\n",
    "2026-12-02",
  );
  let refused = false;
  try {
    checkPost(endsInCode, [endsInCode], SITE_ORIGIN);
  } catch {
    refused = true;
  }
  if (!refused || !guide) throw new Error("a post ending in code was accepted");
});

test("root-relative docs links count, and raw html code blocks do not", () => {
  const relative = parsePost(
    "a-post",
    front() +
      "Read the [probe page](/docs/probe.html) and the [config page](/docs/config.html).\n\nStart with the [install guide](/docs/getting-started.html).",
    "2026-12-02",
  );
  checkPost(relative, [relative], SITE_ORIGIN);
  const html = withoutCode(
    "Prose.\n\n<pre><code>[a](/docs/a.html)</code></pre>\n\nAfter.",
  );
  if (html.includes("/docs/a.html"))
    throw new Error("a raw html code block was read as prose");
  const hidden = parsePost(
    "a-post",
    front() +
      "Prose with no links.\n\n<pre>[a](/docs/a.html) [b](/docs/b.html)</pre>\n\n<code>[g](/docs/getting-started.html)</code>",
    "2026-12-02",
  );
  let refused = false;
  try {
    checkPost(hidden, [hidden], SITE_ORIGIN);
  } catch {
    refused = true;
  }
  if (!refused) throw new Error("links inside raw html code were counted");
});

test("a root-relative install link gets the install event like an absolute one", () => {
  const html = localizeLinks(
    '<a href="/docs/getting-started.html">Install</a> <a href="/docs/probe.html">Probe</a>',
    SITE_ORIGIN,
  );
  if (
    !html.includes(
      `href="../docs/getting-started.html" data-umami-event="${INSTALL_EVENT}"`,
    )
  )
    throw new Error(`no install event: ${html}`);
  if (html.includes('probe.html" data-umami'))
    throw new Error(`another page got the event: ${html}`);
});

test("an indented code block inside a blockquote is code", () => {
  const out = withoutCode(
    "Prose.\n\n>\n>     [x](/docs/a.html)\n\n> A quoted [link](/docs/b.html).",
  );
  if (out.includes("/docs/a.html"))
    throw new Error("a quoted code block was read as prose");
  if (!out.includes("/docs/b.html"))
    throw new Error("a quoted link was dropped");
});

test("reference links count, and a post cannot end in an indented or quoted code block", () => {
  const links =
    "Read the [probe][p] and the [config page][c].\n\nStart with the [install guide][g].\n\n[p]: /docs/probe.html\n[c]: /docs/config.html\n[g]: /docs/getting-started.html\n";
  const refs = parsePost("a-post", front() + links, "2026-12-02");
  checkPost(refs, [refs], SITE_ORIGIN);
  const head =
    "Read the [probe page](/docs/probe.html) and the [config page](/docs/config.html).\n\nStart with the [install guide](/docs/getting-started.html).\n\n";
  for (const [label, tail] of [
    ["indented", "    npm install -g co-maintainer\n"],
    ["quoted fence", "> ```sh\n> npm install -g co-maintainer\n> ```\n"],
    ["quoted indented", ">\n>     npm install -g co-maintainer\n"],
  ] as const) {
    const post = parsePost("a-post", front() + head + tail, "2026-12-02");
    let refused = false;
    try {
      checkPost(post, [post], SITE_ORIGIN);
    } catch {
      refused = true;
    }
    if (!refused)
      throw new Error(`a post ending in ${label} code was accepted`);
  }
});

test("a link inside an html comment is not a link", () => {
  const body =
    "Read the [probe page](/docs/probe.html) and the [config page](/docs/config.html).\n\n" +
    'Start here <!-- <a href="/docs/getting-started.html">install guide</a> -->\n';
  const post = parsePost("a-post", front() + body, "2026-12-02");
  let refused = false;
  try {
    checkPost(post, [post], SITE_ORIGIN);
  } catch {
    refused = true;
  }
  if (!refused) throw new Error("a link hidden in a comment was counted");
});

test("an install anchor with attributes before href still gets the event and a relative link", () => {
  const out = localizeLinks(
    `<a class="x" href="${SITE_ORIGIN}/docs/getting-started.html">go</a>`,
    SITE_ORIGIN,
  );
  if (!/href="\.\.\/docs\/getting-started\.html"/.test(out))
    throw new Error("link was not made relative");
  if (!/data-umami-event=/.test(out)) throw new Error("event is missing");
});

test("single-quoted and unquoted install anchors get the event and a relative link", () => {
  for (const href of [
    `'${SITE_ORIGIN}/docs/getting-started.html'`,
    `${SITE_ORIGIN}/docs/getting-started.html`,
  ]) {
    const out = localizeLinks(`<a class=x href=${href}>go</a>`, SITE_ORIGIN);
    if (!/href="\.\.\/docs\/getting-started\.html"/.test(out))
      throw new Error(`link was not made relative: ${out}`);
    if (!/data-umami-event=/.test(out)) throw new Error("event is missing");
  }
});
