# Design system audits

These audits keep pages on the design system. The co-maintainer.com site and its build live in the private
co-maintainer-website repository. Here CI runs the docs audit's self test in the `design` job. A red audit is a red job.

```
node scripts/ds/run_all.mjs --root=site-dist          # every audit
node scripts/ds/check-ds.mjs --root=site-dist --only=pricing
node scripts/ds/check-ds.mjs --root=http://127.0.0.1:4400 / /repos
```

## The panel

```
npm run ds:panel
```

Runs every audit on every page of the panel and needs no running server. It starts the sample panel the dashboard smoke
uses (`scripts/sample_panel.ts`, which also holds the page list), signs in, runs `run_all.mjs` on it, and on the
sign-in page signed out, then stops the server and deletes its folder. It exits 1 when an audit is red, looked at no
page, or the panel did not start. It needs `npm ci` and Chrome, takes several minutes, and is the `panel-design` job in CI.
A new panel page goes into a list in `sample_panel.ts`.

Every listed page shows content. `empty_states.mjs` runs first and fails on a visible empty state, so a new page needs
its data in `sample_panel.ts` too. Its `EXPECTED` list names the empty states no data can fill. The sample panel's
`serve` gets its GitHub App answers from `sample_github.mjs`, so no request reaches GitHub.

On a pull request, `panel-design` runs only when it changes `src/server/pages/`, `scripts/ds/`, `scripts/ds_panel.ts`,
`scripts/sample_panel.ts`, `package.json`, `package-lock.json` or `.github/workflows/ci.yml`, and `docs-design` only when
it changes `docs/`, `scripts/ds/`, `package.json`, `package-lock.json` or the workflow. The `changes` job decides. On a
pull request into `main`, on a push and on a manual run, both always run, and they also run when `changes` fails.

## Other roots

`--root` (or `SITE_ROOT`) is a folder, or the address of a running server. A folder is searched for every `.html`
page. For an address, the pages are the paths given as arguments (the panel started with sample data, for example).
Chrome is `google-chrome`, or the program in `CHROME_BIN`. A signed-in panel is audited with the session cookie in
`AUDIT_COOKIE=cm=<token>` (the `cm` cookie the sign-in answers with).

Every audit ends with `<name>: <n> pages checked`. Zero pages is red, because an audit that looked at nothing proves
nothing. `node scripts/ds/selftest.mjs` (a CI step in the `design` job) shows the audits can fail: each broken page in
`fixtures/layout/` must be red on its rule and its fixed copy green, and an empty folder must turn `check-layout`,
`check-ds`, `check-mocks` and `check-docs-source` red. With a `site/` folder it also runs the site cases: a page with an
edge bar and a page with a raw color must turn their audits red.

- `check-tokens.mjs`: `site/tokens.css` is a copy of the design system's `tokens.css`. Its first line holds the
  sha256 of the source, and the rest of the file must hash to it. To update, copy the source and put its hash in the
  first line.
- `check-ds.mjs`: computed styles of every element against the rules (type, space, radius, shadow, color, icons,
  controls, floating layers, focus, hover, motion), at 1280 and 375 px, light and dark. `--only=` and `--max=`.
- `check-mocks.mjs`: raw colors and fonts, edge bars, dead file links, sideways scroll and hidden scroll. At 768, 1280
  and 1440px it also fails on a box with overflow hidden or clip that is narrower than its content, tables included
  (`check-cut.mjs`), and names the page, the width, the heading above and the pixels cut off. A cut that is meant goes
  into `ALLOWED` in `check-cut.mjs`, by selector and with its reason.
- `check-spacing.mjs`: block spacing, scattered controls and torn button groups.
- `check-icons.mjs`: an icon sitting lower than its text.
- `check-wrap.mjs`: text that wraps where it should not.
- `check-layout.mjs`: five layout shapes, at 1280 and 375 px, light and dark: `card-edge` (a button, field or text
  less than 8px inside a `.card`), `overlap` (two labels, buttons or fields cover each other), `select-value` (the
  selected value of a select or combobox is cut or not visible), `bar-baseline` (the bars of one chart, an svg,
  `.chart` or `.bars`, do not end on one line) and `wrap-fragments` (a sentence with links or code in a box over 200px
  has a line of one word or under 12 characters. One word of 12 or more that is too long to share a line with the word
  before or after it, such as a long code name, is not counted). Every line starts with its rule. What the panel already had is in
  `ALLOWED` in the file, by page, rule, selector and task number (`new` when there is none). A line that no longer
  matches is printed: take it out. `fixtures/layout/` has a broken and a fixed page for each rule.
- `check-dead.mjs`: clicks every control and lists those that do nothing. A link to `foss/`, `demo/` or `/demo/`, which are not published, is red. On a running server a write (anything but GET) is answered by the audit and never reaches it, so one click does not change what the next page shows.
- `shot375.mjs`: a phone screenshot of one page: `node scripts/ds/shot375.mjs <url> <out.png> <height>`.
- `chrome-cdp.mjs`: the shared helper (page finder, headless Chrome, `finish()`), not run on its own.
- `check-docs.mjs`: the docs rules (Docs and Enterprise Docs pages), measured in Chrome: the page does not scroll and only
  the content area does, the navbar, left menu and On this page stay put, the navbar holds only Docs, Enterprise Docs and
  the Ctrl K search at 56px, edges 24px (16px below 544px), no footer, top space 32px (24px on a phone), the left menu
  scrolls on its own with its bar only on hover and a fade toward what it can still scroll to, section names 13/20 600,
  24px between sections, every diagram (`figure.dc-mermaid`) drawn Mermaid in token colors and font, no request to another site but the page view analytics
  (`https://umami.ordu.dev/`), Mermaid and fonts from `assets/`, and for Enterprise Docs `data-edition="enterprise"`, 4px corners, no shadow, a 20% line on opened layers.
  `node scripts/ds/check-docs.mjs --root=<folder of docs pages>` runs it, `--list` prints the rules, and every problem line starts
  with its rule, `[nav-height] docs/enterprise.html: ...`. A page that only redirects (`<meta http-equiv="refresh">`) is not a page and is not checked.
- `run_docs.mjs` (`npm run ds:docs`, the `docs-design` job in CI): `check-docs.mjs` and every audit of `run_all.mjs` but `check-layout.mjs` (a panel audit) on the built docs, with
  `--root=docs --only=docs/`: the pages under `docs/docs/` and the style sheets and scripts they load. Every audit prints 28 pages
  (check-tokens reads `site/tokens.css`, one file). With `--only`, an audit leaves the old pages and styles beside the docs alone.
- `selftest-docs.mjs` (`npm run ds:selftest:docs`, a CI step in the `design` job): the two mock pages in
  `fixtures/docs/` must be green, each of the 36 broken pages built from them must be red on the rule it breaks, an
  empty folder must be red, the cut table in `fixtures/cut/hidden` must be red and the scrolling one green, and a rule without a broken page turns it red.
