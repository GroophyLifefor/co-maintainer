// Written by landing/pages.js. The nav gets its line once the page scrolls, the Talk to us form checks its fields
// and opens the visitor's mail app with the message to cos@co-maintainer.com (nothing is sent from the page itself).
(function () {
  const nav = document.getElementById("nav");
  if (nav)
    addEventListener(
      "scroll",
      () => nav.classList.toggle("scrolled", scrollY > 8),
      { passive: true },
    );
  // "On this page" list on the long-form pages: marks the section being read (aria-current), a click marks its link at once and holds it while the scroll runs.
  const toc = document.querySelector(".pg-toc");
  if (toc) {
    const links = [...toc.querySelectorAll("a")];
    const heads = links.map((a) =>
      document.getElementById(a.getAttribute("href").slice(1)),
    );
    // a docs page scrolls only its content column ([data-scroll]), the other long pages scroll the window
    const sc = document.querySelector("[data-scroll]");
    const target = sc || window;
    const y = () => (sc ? sc.scrollTop : scrollY);
    const atEnd = () =>
      sc
        ? sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 2
        : innerHeight + scrollY >= document.documentElement.scrollHeight - 2;
    let held = null,
      heldY = 0,
      timer = 0;
    const set = (i) =>
      links.forEach((a, k) =>
        a.setAttribute("aria-current", k === i ? "true" : "false"),
      );
    const release = () => {
      held = null;
      clearTimeout(timer);
    };
    const mark = () => {
      if (held !== null) {
        if (Math.abs(y() - heldY) > 4 && !scrolling) release();
        else return;
      }
      // the line sits just under the sticky header plus the page's scroll padding
      const line =
        (sc ? sc.getBoundingClientRect().top : 0) +
        (parseFloat(
          getComputedStyle(sc || document.documentElement).scrollPaddingTop,
        ) || 0) +
        24;
      let cur = 0;
      heads.forEach((h, i) => {
        if (h && h.getBoundingClientRect().top <= line) cur = i;
      });
      // at the very bottom the last heading may never reach the line: the last link is the one being read
      if (atEnd()) cur = heads.length - 1;
      set(cur);
    };
    let scrolling = false;
    links.forEach((a, i) =>
      a.addEventListener("click", () => {
        held = i;
        scrolling = true;
        set(i);
        const done = () => {
          scrolling = false;
          heldY = y();
        };
        // smooth scroll runs on: keep the clicked mark until it ends (scrollend, with a timeout for browsers without it)
        clearTimeout(timer);
        timer = setTimeout(done, 1200);
        target.addEventListener(
          "scrollend",
          () => {
            clearTimeout(timer);
            done();
          },
          { once: true },
        );
      }),
    );
    target.addEventListener("scroll", mark, { passive: true });
    addEventListener("resize", mark);
    mark();
  }
  // docs pages: the compact docs menu (a phone and a tablet) and the Copy button of a code block
  const side = document.getElementById("dc-side");
  if (side) {
    const btn = side.querySelector(".dc-side-btn");
    const setOpen = (o) => {
      side.classList.toggle("open", o);
      btn.setAttribute("aria-expanded", o);
    };
    btn.addEventListener("click", () =>
      setOpen(!side.classList.contains("open")),
    );
    // the fades at the bottom and the top of the list show while there is more to scroll that way
    const atEnd = () => {
      side.classList.toggle(
        "end",
        side.scrollTop + side.clientHeight >= side.scrollHeight - 2,
      );
      side.classList.toggle("up", side.scrollTop > 2);
    };
    side.addEventListener("scroll", atEnd, { passive: true });
    addEventListener("resize", atEnd);
    atEnd();
    addEventListener("keydown", (e) => {
      if (e.key === "Escape" && side.classList.contains("open")) {
        setOpen(false);
        btn.focus();
      }
    });
  }
  const copyText = (t) => {
    if (navigator.clipboard && window.isSecureContext)
      return navigator.clipboard.writeText(t);
    return new Promise((ok, no) => {
      const a = document.createElement("textarea");
      a.value = t;
      a.setAttribute("readonly", "");
      Object.assign(a.style, {
        position: "fixed",
        top: "0",
        left: "0",
        opacity: "0",
      });
      document.body.appendChild(a);
      a.select();
      let r = false;
      try {
        r = document.execCommand("copy");
      } catch {}
      a.remove();
      r ? ok() : no();
    });
  };
  document.querySelectorAll(".dc-code .copy").forEach((b) =>
    b.addEventListener("click", () => {
      const pre = b.parentElement.querySelector("pre");
      const done = (cls) => {
        b.classList.add(cls);
        clearTimeout(b._t);
        b._t = setTimeout(
          () => {
            b.classList.remove("ok", "sel");
            b.querySelector(".copied").textContent = "Copied";
          },
          cls === "ok" ? 1600 : 2400,
        );
      };
      copyText(pre.textContent.trim()).then(
        () => done("ok"),
        () => {
          // no clipboard access: select the commands so the person can copy them by hand
          const r = document.createRange();
          r.selectNodeContents(pre);
          const s = getSelection();
          s.removeAllRanges();
          s.addRange(r);
          b.querySelector(".copied").textContent = /Mac|iPhone|iPad/.test(
            navigator.platform,
          )
            ? "Selected: press ⌘C"
            : "Selected: press Ctrl+C";
          done("sel");
        },
      );
    }),
  );
  // docs search, a Ctrl K (Cmd K) menu: the search box in the nav, Ctrl K, Cmd K or / opens it. It lists the docs pages
  // and the sections of the page you are on, typing filters both, the arrow keys move, Enter opens, Escape or a click
  // outside closes it and gives the focus back.
  const cmdk = document.getElementById("cmdk");
  if (cmdk) {
    const scrim = document.getElementById("cmdk-scrim"),
      inp = document.getElementById("cmdk-q"),
      list = document.getElementById("cmdk-list"),
      opener = document.getElementById("cmdk-open");
    const seen = new Set();
    const pages = [...document.querySelectorAll(".menu a, .dc-grp a")]
      .map((a) => ({
        name: a.textContent.trim(),
        href: a.getAttribute("href"),
        grp: "Pages",
        hint:
          a
            .closest(".dc-grp")
            ?.querySelector(".dc-side-h")
            ?.textContent.trim() || "Docs",
      }))
      .filter((p) => !seen.has(p.href) && seen.add(p.href));
    const here = [...document.querySelectorAll(".pg-toc a")].map((a) => ({
      name: a.textContent.trim(),
      href: a.getAttribute("href"),
      grp: "On this page",
      hint: "",
    }));
    const norm = (t) => t.toLowerCase().replace(/\s+/g, " ").trim();
    let hits = [],
      at = 0,
      back = null;
    const draw = () => {
      list.textContent = "";
      if (!hits.length) {
        const p = document.createElement("p");
        p.className = "cmdk-none";
        p.textContent = "No pages or sections match.";
        list.append(p);
        return;
      }
      let g = "";
      hits.forEach((h, i) => {
        if (h.grp !== g) {
          g = h.grp;
          const t = document.createElement("p");
          t.className = "cmdk-g";
          t.textContent = g;
          list.append(t);
        }
        const a = document.createElement("a");
        a.href = h.href;
        a.setAttribute("role", "option");
        a.dataset.i = i;
        if (i === at) {
          a.className = "on";
          a.setAttribute("aria-selected", "true");
        }
        const n = document.createElement("b");
        n.textContent = h.name;
        a.append(n);
        if (h.hint) {
          const s = document.createElement("span");
          s.textContent = h.hint;
          a.append(s);
        }
        list.append(a);
      });
      list.querySelector("a.on")?.scrollIntoView({ block: "nearest" });
    };
    const run = () => {
      const t = norm(inp.value);
      hits = [...here, ...pages]
        .filter((h) => !t || norm(h.name).includes(t))
        .slice(0, 30);
      at = 0;
      draw();
    };
    const open = () => {
      back = document.activeElement;
      cmdk.hidden = false;
      scrim.hidden = false;
      inp.value = "";
      run();
      inp.focus();
    };
    const close = () => {
      cmdk.hidden = true;
      scrim.hidden = true;
      if (back && back.focus) back.focus();
    };
    const go = (h) => {
      if (!h) return;
      close();
      if (h.href.startsWith("#")) {
        document.querySelector('.pg-toc a[href="' + h.href + '"]')?.click();
        location.hash = h.href;
      } else location.href = h.href;
    };
    opener?.addEventListener("click", open);
    scrim.addEventListener("click", close);
    inp.addEventListener("input", run);
    list.addEventListener("click", (e) => {
      const a = e.target.closest("a[data-i]");
      if (a) {
        e.preventDefault();
        go(hits[+a.dataset.i]);
      }
    });
    cmdk.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (hits.length) {
          at =
            (at + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length;
          draw();
        }
      } else if (e.key === "Enter") {
        e.preventDefault();
        go(hits[at]);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
      } else if (e.key === "Tab") {
        e.preventDefault();
        inp.focus();
      }
    });
    addEventListener("keydown", (e) => {
      const typing = /^(input|textarea|select)$/i.test(
        document.activeElement?.tagName || "",
      );
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        cmdk.hidden ? open() : close();
      } else if (e.key === "/" && !typing && cmdk.hidden) {
        e.preventDefault();
        open();
      }
    });
  }
  const form = document.getElementById("talk");
  if (!form) return;
  const RULES = {
    "t-name": ["Enter your name.", (v) => v.trim()],
    "t-email": [
      "Enter your work email, like name@company.com.",
      (v) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.trim()),
    ],
    "t-company": ["Enter your company's name.", (v) => v.trim()],
    "t-size": ["Choose how many developers would use it.", (v) => v],
  };
  function check(id) {
    const el = document.getElementById(id);
    const [msg, ok] = RULES[id];
    const good = !!ok(el.value);
    el.setAttribute("aria-invalid", good ? "false" : "true");
    document.getElementById(id + "-err").textContent = good ? "" : msg;
    return good;
  }
  Object.keys(RULES).forEach((id) =>
    document.getElementById(id).addEventListener("change", () => check(id)),
  );
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const bad = Object.keys(RULES).filter((id) => !check(id));
    const sent = document.getElementById("t-sent");
    if (bad.length) {
      sent.hidden = true;
      document.getElementById(bad[0]).focus();
      return;
    }
    const v = (id) => document.getElementById(id).value.trim();
    const body =
      "Name: " +
      v("t-name") +
      "\nWork email: " +
      v("t-email") +
      "\nCompany: " +
      v("t-company") +
      "\nDevelopers who would use it: " +
      v("t-size") +
      (v("t-note") ? "\n\nWhat to cover:\n" + v("t-note") : "");
    location.href =
      "mailto:cos@co-maintainer.com?subject=" +
      encodeURIComponent("Enterprise call: " + v("t-company")) +
      "&body=" +
      encodeURIComponent(body);
    // one text block: the note lays its children out side by side (review finding: three columns)
    const msg = document.createElement("span");
    msg.textContent =
      "Your mail app should open with the message. Send it from there, and we write back to find a time. If nothing opened, write to ";
    const link = document.createElement("a");
    link.className = "pg-a";
    link.href = "mailto:cos@co-maintainer.com";
    link.textContent = "cos@co-maintainer.com";
    msg.append(link, ".");
    sent.replaceChildren(msg);
    sent.hidden = false;
  });
})();
