# Design system audits

These audits keep the site pages on the design system. `npm run site:build` copies `site/` to `site-dist/`, and
`npm run ds:audit` runs every audit against it. CI does both in the `design` job. A red audit is a red job.

```
node scripts/ds/run_all.mjs --root=site-dist          # every audit
node scripts/ds/check-ds.mjs --root=site-dist --only=pricing
node scripts/ds/check-ds.mjs --root=http://127.0.0.1:4400 / /repos
```

`--root` (or `SITE_ROOT`) is a folder, or the address of a running server. A folder is searched for every `.html`
page. For an address, the pages are the paths given as arguments (the panel started with sample data, for example).
Chrome is `google-chrome`, or the program in `CHROME_BIN`.

Every audit ends with `<name>: <n> pages checked`. Zero pages is red, because an audit that looked at nothing proves
nothing. `node scripts/ds/selftest.mjs` shows the audits can fail: a page with an edge bar, a page with a raw color
and an empty folder must all turn them red.

- `check-tokens.mjs`: `site/tokens.css` is a copy of the design system's `tokens.css`. Its first line holds the
  sha256 of the source, and the rest of the file must hash to it. To update, copy the source and put its hash in the
  first line.
- `check-ds.mjs`: computed styles of every element against the rules (type, space, radius, shadow, color, icons,
  controls, floating layers, focus, hover, motion), at 1280 and 375 px, light and dark. `--only=` and `--max=`.
- `check-mocks.mjs`: raw colors and fonts, edge bars, dead file links, sideways scroll and hidden scroll.
- `check-spacing.mjs`: block spacing, scattered controls and torn button groups.
- `check-icons.mjs`: an icon sitting lower than its text.
- `check-wrap.mjs`: text that wraps where it should not.
- `check-dead.mjs`: clicks every control and lists those that do nothing. A link to `foss/`, `demo/` or `/demo/`, which are not published, is red.
- `shot375.mjs`: a phone screenshot of one page: `node scripts/ds/shot375.mjs <url> <out.png> <height>`.
- `chrome-cdp.mjs`: the shared helper (page finder, headless Chrome, `finish()`), not run on its own.
