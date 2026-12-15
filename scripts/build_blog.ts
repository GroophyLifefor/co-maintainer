/**
 * The blog: one Markdown file per post in blog/, one static page per post
 * under docs/blog/, and a list page at docs/blog/index.html.
 *
 * `npm run docs:build` runs it, so the posts and the sitemap come from the
 * same pass. A post starts with a few front matter lines:
 *
 *   title:        the h1 of the page
 *   short_title:  optional, the text before the site name in <title>
 *   description:  120 to 160 characters, the reader's question comes first
 *   date:         the day it was published, YYYY-MM-DD
 *   faq:          optional, true when the "FAQ" section holds questions as h3
 *
 * The date a post changed comes from git (see `gitLastModified`), so the
 * sitemap and the JSON-LD never carry today's date for an untouched file.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { marked, type Token, type Tokens } from "marked";
import { readDir, readTextFile } from "../src/util/runtime.ts";

export type BlogPost = {
  slug: string;
  title: string;
  shortTitle: string;
  description: string;
  date: string;
  modified: string;
  faq: boolean;
  /** The Markdown after the front matter. */
  md: string;
};

const SUFFIX = " · co-maintainer";
const MAX_TITLE = 60;
const MIN_DESCRIPTION = 120;
const MAX_DESCRIPTION = 160;
export const INSTALL_EVENT = "blog-to-install";

function escape(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ] ?? c,
  );
}

/** Splits `key: value` lines between two `---` lines from the body. */
export function parseFrontMatter(
  source: string,
  name: string,
): { fields: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(source);
  if (!match) throw new Error(`${name}: no front matter`);
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const colon = line.indexOf(":");
    if (colon === -1)
      throw new Error(`${name}: bad front matter line "${line}"`);
    fields[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return { fields, body: match[2]!.trim() + "\n" };
}

/** A real calendar day: 2026-02-30 and 2026-13-01 are not. */
function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

/** Markdown with what renders as code taken out: fenced blocks with ``` or
 * ~~~ (any length of three or more, up to three spaces of indent, closed by
 * the same mark at least as long, or by the end of the text), indented code
 * blocks, fences inside a blockquote and inline code spans. What is left is the text that renders as prose and links. */
export function withoutCode(md: string): string {
  const kept: string[] = [];
  let fence: { mark: string; size: number } | undefined;
  let blockBefore = true;
  let indented = false;
  for (const line of md.split("\n")) {
    // Inside a blockquote the "> " marks come off first, so the rules below
    // read the line the way a quoted block does.
    const inner = line.replace(/^(?: {0,3}> ?)+/, "");
    const blank = inner.trim() === "";
    // A line indented four spaces or a tab, after a blank line, is an
    // indented code block. It goes on over blank lines until text that is not
    // indented.
    if (
      !fence &&
      /^(?: {4}|\t)/.test(inner) &&
      !blank &&
      (blockBefore || indented)
    ) {
      indented = true;
      blockBefore = false;
      continue;
    }
    if (!blank) indented = false;
    blockBefore = blank;
    // A fence inside a blockquote opens after the "> " marks.
    const found = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(inner);
    if (fence) {
      if (
        found &&
        found[1]![0] === fence.mark &&
        found[1]!.length >= fence.size &&
        found[2]!.trim() === ""
      ) {
        fence = undefined;
      }
      continue;
    }
    if (found && !(found[1]![0] === "`" && found[2]!.includes("`"))) {
      fence = { mark: found[1]![0]!, size: found[1]!.length };
      continue;
    }
    kept.push(line);
  }
  return kept
    .join("\n")
    .replace(/<(pre|code)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, " ")
    .replace(/(`+)[\s\S]*?[^`]\1(?!`)/g, " ");
}

/** Reads one post and refuses one that breaks the rules of the blog. */
export function parsePost(
  slug: string,
  source: string,
  modified: string,
): BlogPost {
  const name = `blog/${slug}.md`;
  const { fields, body } = parseFrontMatter(source, name);
  const need = (key: string): string => {
    const value = fields[key];
    if (!value) throw new Error(`${name}: front matter has no "${key}"`);
    return value;
  };
  const title = need("title");
  const shortTitle = fields["short_title"] || title;
  const description = need("description");
  const date = need("date");
  if (!isCalendarDate(date)) {
    throw new Error(`${name}: date "${date}" is not a YYYY-MM-DD date`);
  }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw new Error(`${name}: the file name is not a slug`);
  }
  const pageTitle = shortTitle + SUFFIX;
  if (pageTitle.length > MAX_TITLE) {
    throw new Error(
      `${name}: <title> is ${pageTitle.length} characters, the limit is ${MAX_TITLE}. Set short_title.`,
    );
  }
  if (
    description.length < MIN_DESCRIPTION ||
    description.length > MAX_DESCRIPTION
  ) {
    throw new Error(
      `${name}: description is ${description.length} characters, wanted ${MIN_DESCRIPTION} to ${MAX_DESCRIPTION}`,
    );
  }
  const prose = withoutCode(body);
  if (
    /<h1[\s>\/]/i.test(prose) ||
    /^(?: {0,3}> ?)* {0,3}#(?:[ \t]|$)/m.test(prose) ||
    /^(?: {0,3}> ?)* {0,3}\S[^\n]*\n(?: {0,3}> ?)* {0,3}=+[ \t]*$/m.test(prose)
  ) {
    throw new Error(`${name}: the body has an h1, the title is the only one`);
  }
  return {
    slug,
    title,
    shortTitle,
    description,
    date,
    modified: modified < date ? date : modified,
    faq: fields["faq"] === "true",
    md: body,
  };
}

/** Every link in a Markdown body, as written. */
function linksOf(md: string): string[] {
  return hrefsOf(marked.lexer(md));
}

/** The address of every rendered link in some tokens. Inline, reference and
 * autolinks all come out the same, an image is not a link, and a link that
 * wraps an image keeps its own address. Code never holds a link token. */
function hrefsOf(tokens: readonly Token[]): string[] {
  const out: string[] = [];
  const walk = (list: readonly Token[]): void => {
    for (const token of list) {
      if (token.type === "link") out.push((token as Tokens.Link).href);
      if (token.type === "html") {
        const visible = token.raw.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
        for (const m of visible.matchAll(
          /<a\s[^>]*?href\s*=\s*(?:"([^"\s]+)"|'([^'\s]+)'|([^\s"'>]+))/gi,
        )) {
          out.push((m[1] ?? m[2] ?? m[3])!);
        }
      }
      const inner = (token as { tokens?: Token[] }).tokens;
      if (inner) walk(inner);
      const items = (token as { items?: Token[] }).items;
      if (items) walk(items);
    }
  };
  walk(tokens);
  return out;
}

/** The last block a reader sees: the final token of the post, looking inside
 * a blockquote or a list item, with blank space left out. */
function lastBlockOf(tokens: readonly Token[]): Token | undefined {
  const real = tokens.filter((t) => t.type !== "space");
  const last = real[real.length - 1];
  if (!last) return undefined;
  const inner = (last as { tokens?: Token[] }).tokens;
  const items = (last as { items?: Token[] }).items;
  if (last.type === "blockquote" && inner) return lastBlockOf(inner) ?? last;
  if (last.type === "list" && items) return lastBlockOf(items) ?? last;
  if (last.type === "list_item" && inner) return lastBlockOf(inner) ?? last;
  return last;
}

function pathOf(href: string, origin: string): string | undefined {
  if (href.startsWith(`${origin}/`)) return href.slice(origin.length);
  return undefined;
}

/** Like pathOf, and a root-relative link such as /docs/probe.html counts as
 * a link to this site too. */
function sitePathOf(href: string, origin: string): string | undefined {
  if (/^\/(?!\/)/.test(href)) return href;
  return pathOf(href, origin);
}

/** The rules a post follows to be found and cited: two docs pages, a link to
 * another post once there is one, the install guide at the end, and anchor
 * text that says where the link goes. */
export function checkPost(
  post: BlogPost,
  all: readonly BlogPost[],
  origin: string,
): void {
  const name = `blog/${post.slug}.md`;
  const hrefs = linksOf(post.md);
  const paths = hrefs
    .map((h) => sitePathOf(h, origin))
    .filter(Boolean) as string[];
  const docs = new Set(
    paths.filter((p) => p.startsWith("/docs/")).map((p) => p.split(/[?#]/)[0]),
  );
  if (docs.size < 2) {
    throw new Error(
      `${name}: links ${docs.size} docs pages, wanted at least 2`,
    );
  }
  const lastBlock = lastBlockOf(marked.lexer(post.md));
  if (
    lastBlock &&
    (lastBlock.type === "code" ||
      (lastBlock.type === "html" && /^\s*<(pre|code)\b/i.test(lastBlock.raw)))
  ) {
    throw new Error(
      `${name}: the post ends with a code block, it must end with the install guide link`,
    );
  }
  if (
    !hrefsOf(lastBlock ? [lastBlock] : []).some(
      (href) =>
        sitePathOf(href, origin)?.split(/[?#]/)[0] ===
        "/docs/getting-started.html",
    )
  ) {
    throw new Error(
      `${name}: the last paragraph does not link the install guide`,
    );
  }
  if (all.length > 1) {
    const others = all.filter((p) => p.slug !== post.slug);
    const linked = paths.some((p) =>
      others.some((o) => p.split(/[?#]/)[0] === `/blog/${o.slug}.html`),
    );
    if (!linked) throw new Error(`${name}: links no other post`);
  }
  const bare = /\[\s*(here|this|link|click here|read more)\s*\]\(/i.exec(
    withoutCode(post.md),
  );
  if (bare)
    throw new Error(`${name}: the anchor text "${bare[1]}" says nothing`);
}

/** Absolute links to this site become relative, the way the other hand
 * written pages link. The install guide link also gets its Umami event. */
export function localizeLinks(html: string, origin: string): string {
  return html.replace(
    /(<a\s[^>]*?href\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi,
    (whole, head: string, dq?: string, sq?: string, bare?: string) => {
      const href = (dq ?? sq ?? bare ?? "").replace(/&amp;/g, "&");
      const path = sitePathOf(href, origin);
      if (path === undefined) return whole;
      const target = path === "/" ? "/index.html" : path;
      const relative = `..${target}`.replace(/&/g, "&amp;");
      const event = /^\/docs\/getting-started\.html(?:[?#]|$)/.test(target)
        ? ` data-umami-event="${INSTALL_EVENT}"`
        : "";
      return `${head}"${relative}"${event}`;
    },
  );
}

const BIRD = `<svg width="0" height="0" style="position:absolute" aria-hidden="true">
  <symbol id="mark" viewBox="0 0 100 100">
    <path d="M78 28 A37 37 0 1 0 78 72" fill="none" stroke="currentColor" stroke-width="12" stroke-linecap="round"/>
    <path fill="currentColor" fill-rule="evenodd" d="M35 50 a15 15 0 1 0 30 0 a15 15 0 1 0 -30 0 Z M48.5 46 a3.5 3.5 0 1 0 7 0 a3.5 3.5 0 1 0 -7 0 Z"/>
    <path fill="currentColor" d="M60 43 L90 50 L60 57 Z"/>
  </symbol>
</svg>`;

const HEADER = `<header class="w top">
  <a class="home" href="../index.html"><svg class="bird ink" width="30" height="30"><use href="#mark"/></svg><b>co-maintainer</b></a>
  <nav><a href="../docs/getting-started.html">Docs</a><a href="https://buttondown.com/murat" data-umami-event="newsletter-click">Newsletter</a><a class="gh" href="https://github.com/GroophyLifefor/co-maintainer" data-umami-event="click-github">GitHub</a></nav>
</header>`;

const FOOTER = `<footer>
  <div class="w">
    <svg class="bird ink" width="22" height="22"><use href="#mark"/></svg>
    <span>Made by <a href="https://muratkirazkaya.com" target="_blank" rel="noopener">Murat Kirazkaya</a></span>
    <nav><a href="../vs/coderabbit.html">vs CodeRabbit</a><a href="../privacy.html">Privacy</a><a href="../trust.html">Trust</a><a href="https://github.com/GroophyLifefor/co-maintainer/blob/main/LICENSE">MIT License</a></nav>
  </div>
</footer>`;

/** The scrolled-header rule, the same few lines the landing page uses. */
const SCROLL = `<script>
  const bar = document.querySelector(".top")
  const mark = () => bar.classList.toggle("scrolled", window.scrollY > 4)
  addEventListener("scroll", mark, { passive: true })
  mark()
</script>`;

function shell(options: {
  title: string;
  description: string;
  canonical: string;
  ogType: string;
  jsonLd: unknown[];
  main: string;
}): string {
  const ld = options.jsonLd
    .map(
      (data) =>
        `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>`,
    )
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(options.title)}</title>
<meta name="description" content="${escape(options.description)}">
<link rel="icon" href="../assets/logo.png" type="image/png">
<link rel="canonical" href="${options.canonical}">
<meta property="og:title" content="${escape(options.title)}">
<meta property="og:description" content="${escape(options.description)}">
<meta property="og:type" content="${options.ogType}">
<meta property="og:url" content="${options.canonical}">
<meta property="og:image" content="${options.canonical.split("/").slice(0, 3).join("/")}/assets/og.png">
<meta name="twitter:card" content="summary_large_image">
<link rel="stylesheet" href="../assets/blog.css">
${ld}
<script defer src="https://umami.ordu.dev/script.js" data-website-id="5c8e6df5-063d-4031-9eb6-f43138e09e2d" data-domains="co-maintainer.com"></script>
</head>
<body>
${BIRD}
${HEADER}
<main>
${options.main}
</main>
${FOOTER}
${SCROLL}
</body>
</html>
`;
}

function dateLabel(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}

/** Question and answer pairs from the h3 headings under the "FAQ" h2. */
export function faqPairs(html: string): Array<{ q: string; a: string }> {
  const section = /<h2[^>]*>\s*FAQ\s*<\/h2>([\s\S]*?)(?=<h2[\s>]|$)/i.exec(
    html,
  );
  if (!section) return [];
  const parts = section[1]!.split(/<h3[^>]*>/i).slice(1);
  return parts.map((part) => {
    const [question, ...rest] = part.split(/<\/h3>/i);
    const strip = (s: string) =>
      s
        .replace(/<[^>]+>/g, "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/\s+/g, " ")
        .trim();
    return { q: strip(question!), a: strip(rest.join("")) };
  });
}

export function articleJsonLd(post: BlogPost, origin: string): object {
  const url = `${origin}/blog/${post.slug}.html`;
  return {
    "@context": "https://schema.org",
    "@type": "Article",
    headline: post.title,
    description: post.description,
    datePublished: post.date,
    dateModified: post.modified,
    mainEntityOfPage: url,
    author: {
      "@type": "Organization",
      name: "co-maintainer",
      url: `${origin}/`,
    },
    publisher: {
      "@type": "Organization",
      name: "co-maintainer",
      url: `${origin}/`,
    },
  };
}

export function faqJsonLd(
  pairs: ReadonlyArray<{ q: string; a: string }>,
): object {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: pairs.map(({ q, a }) => ({
      "@type": "Question",
      name: q,
      acceptedAnswer: { "@type": "Answer", text: a },
    })),
  };
}

export async function postHtml(
  post: BlogPost,
  origin: string,
): Promise<string> {
  const body = localizeLinks(String(await marked.parse(post.md)), origin);
  const jsonLd: unknown[] = [articleJsonLd(post, origin)];
  if (post.faq) {
    const pairs = faqPairs(body);
    if (pairs.length === 0) {
      throw new Error(
        `blog/${post.slug}.md: faq is on but the FAQ section has no questions`,
      );
    }
    jsonLd.push(faqJsonLd(pairs));
  }
  const updated =
    post.modified !== post.date
      ? ` · Updated <time datetime="${post.modified}">${dateLabel(post.modified)}</time>`
      : "";
  const main = `<article class="post"><div class="w">
<div class="label"><a href="index.html">Blog</a></div>
<h1>${escape(post.title)}</h1>
<p class="meta"><time datetime="${post.date}">${dateLabel(post.date)}</time>${updated}</p>
${body}</div></article>`;
  return shell({
    title: post.shortTitle + SUFFIX,
    description: post.description,
    canonical: `${origin}/blog/${post.slug}.html`,
    ogType: "article",
    jsonLd,
    main,
  });
}

export function indexHtml(posts: readonly BlogPost[], origin: string): string {
  const items = posts
    .map(
      (
        post,
      ) => `<li><a class="t" href="${post.slug}.html">${escape(post.title)}</a>
<span class="meta"><time datetime="${post.date}">${dateLabel(post.date)}</time></span>
<p>${escape(post.description)}</p></li>`,
    )
    .join("\n");
  const description =
    "Guides on running co-maintainer, the open source AI pull request reviewer you host yourself, from install to the first review.";
  const main = `<section class="post list"><div class="w">
<div class="label">Blog</div>
<h1>Guides and answers</h1>
<ul class="posts">
${items}
</ul></div></section>`;
  return shell({
    title: "Blog" + SUFFIX,
    description,
    canonical: `${origin}/blog/`,
    ogType: "website",
    jsonLd: [
      {
        "@context": "https://schema.org",
        "@type": "CollectionPage",
        name: "co-maintainer blog",
        url: `${origin}/blog/`,
        hasPart: posts.map((post) => ({
          "@type": "Article",
          headline: post.title,
          url: `${origin}/blog/${post.slug}.html`,
          datePublished: post.date,
        })),
      },
    ],
    main,
  });
}

/** The posts in blog/, newest first. `modified` says when a post's file last
 * changed, by its path under the repository root. */
export async function readPosts(
  dir: URL,
  modified: (source: string) => string | undefined,
  origin: string,
): Promise<BlogPost[]> {
  const files: string[] = [];
  try {
    for await (const entry of readDir(dir)) {
      if (entry.isFile && entry.name.endsWith(".md")) files.push(entry.name);
    }
  } catch (error) {
    // No blog folder is a site without a blog. Any other failure stops the
    // build, so a half-read folder never publishes an incomplete blog.
    // Windows also says ENOENT for a file read as a folder, so a path that
    // exists is never "no blog".
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" &&
      !existsSync(fileURLToPath(dir))
    ) {
      return [];
    }
    throw error;
  }
  const posts: BlogPost[] = [];
  for (const file of files.sort()) {
    const slug = file.replace(/\.md$/, "");
    const text = await readTextFile(new URL(file, dir));
    const date = /^date:\s*(\S+)/m.exec(text)?.[1] ?? "";
    posts.push(parsePost(slug, text, modified(`blog/${file}`) ?? date));
  }
  posts.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  for (const post of posts) checkPost(post, posts, origin);
  return posts;
}
