/** The blog: the rules every post follows, and the pages the build wrote.
 *
 * The committed pages under docs/blog/ are read the way the other hand
 * written pages are, so a post whose page was never rebuilt fails here. */
import { test } from "node:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkPost,
  faqJsonLd,
  faqPairs,
  INSTALL_EVENT,
  parseFrontMatter,
  parsePost,
} from "./build_blog.ts";
import { SITE_ORIGIN } from "./build_docs.ts";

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
    const title = /<title>([^<]*)<\/title>/.exec(html)?.[1] ?? "";
    if (!title.endsWith(" · co-maintainer") || title.length > 60) {
      throw new Error(`${slug}: <title> "${title}" breaks the rule`);
    }
    const description =
      /<meta name="description" content="([^"]*)"/.exec(html)?.[1] ?? "";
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

test("blog pages share the landing page's header and footer links", () => {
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
  const landing = readFileSync(join(docs, "index.html"), "utf8");
  const pages = [
    "blog/index.html",
    ...posts.map((p) => `blog/${p.replace(/\.md$/, ".html")}`),
  ];
  for (const page of pages) {
    const html = readFileSync(join(docs, page), "utf8");
    for (const tag of ["header", "footer"]) {
      const want = nav(landing, tag, "index.html");
      const got = nav(html, tag, page);
      if (JSON.stringify(got) !== JSON.stringify(want)) {
        throw new Error(
          `${page} ${tag} links differ from the landing page.\n` +
            `landing: ${want.join(" | ")}\n${page}: ${got.join(" | ")}`,
        );
      }
    }
  }
});
