// Fails when a panel page shows an empty state where the sample panel has data for it. Not a design rule: it keeps the
// other audits honest, an empty page passes all of them.
//
//   node scripts/ds/empty_states.mjs --root=<address> paths ...
import { pageUrl, allPageList, finish, launch, sleep } from "./chrome-cdp.mjs";

/** Empty states that no sample data can fill, by page path and title. */
const EXPECTED = [
  // The component gallery shows what an empty state looks like.
  { page: "/__ui" },
  // The 404 page is one.
  { page: "/this-page-does-not-exist" },
  // A remote review has no pull request, so no author filter matches one.
  {
    page: "/usage?range=90d&repo=acme%2Fwidgets&author=octocat",
    title: "No remote reviews yet",
  },
];

const AUDIT = `[...document.querySelectorAll('.empty, .log-empty')]
  .filter((el) => el.checkVisibility() && !el.closest('dialog:not([open]),details:not([open])'))
  .map((el) => (el.querySelector('.empty-t, h2, .t') || el).textContent.trim().slice(0, 80))`;

const pages = allPageList();
const { send, close } = await launch({ tag: "empty" });
const problems = [];
try {
  for (const page of pages) {
    await send("Page.navigate", { url: pageUrl(page) });
    await sleep(700);
    const res = await send("Runtime.evaluate", {
      expression: AUDIT,
      returnByValue: true,
    });
    if (res.result?.exceptionDetails) throw new Error(`could not read ${page}`);
    for (const title of res.result.result.value)
      if (
        !EXPECTED.some(
          (e) => e.page === page && (!e.title || e.title === title),
        )
      )
        problems.push(`${page}: shows the empty state "${title}"`);
  }
} finally {
  await close();
}
finish("empty-states", pages.length, problems);
