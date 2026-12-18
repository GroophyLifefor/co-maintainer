(function () {
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* Nav border appears once the page scrolls */
  const nav = document.getElementById("nav");
  addEventListener(
    "scroll",
    () => nav.classList.toggle("scrolled", scrollY > 8),
    { passive: true },
  );

  /* Copy buttons */
  function copyText(t) {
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
  }
  document.querySelectorAll(".copy").forEach((b) =>
    b.addEventListener("click", () => {
      copyText(
        b.classList.contains("hs-copy")
          ? HS_CMD[hsCur]
          : "npm install -g co-maintainer",
      ).then(
        () => {
          b.classList.add("ok");
          clearTimeout(b._t);
          b._t = setTimeout(() => b.classList.remove("ok"), 1600);
        },
        () => {
          const t = b.classList.contains("hs-copy")
            ? document.querySelector("#hsPre .c")
            : b.previousElementSibling;
          if (t) {
            const r = document.createRange();
            r.selectNodeContents(t);
            const p = t.querySelector(".p");
            if (p) r.setStartAfter(p);
            const sel = getSelection();
            sel.removeAllRanges();
            sel.addRange(r);
          }
          const c = b.querySelector(".copied");
          c.textContent = /Mac|iPhone|iPad/.test(navigator.platform)
            ? "Selected: press ⌘C"
            : "Selected: press Ctrl+C";
          b.classList.add("sel");
          clearTimeout(b._t);
          b._t = setTimeout(() => {
            b.classList.remove("sel");
            c.textContent = "Copied";
          }, 2400);
        },
      );
    }),
  );

  /* Hero echo plays once when visible */
  const once = (el, fn, th = 0.4) => {
    if (reduce || !("IntersectionObserver" in window)) {
      fn();
      return;
    }
    const io = new IntersectionObserver(
      (es) =>
        es.forEach((e) => {
          if (e.isIntersecting) {
            fn();
            io.disconnect();
          }
        }),
      { threshold: th },
    );
    io.observe(el);
  };
  once(
    document.querySelector(".hx-shot"),
    () => document.querySelector(".hx-shot").classList.add("on"),
    0.2,
  );

  /* Product scene: fixed layout, only opacity changes. Plays while visible, loops with a calm reset. */
  const stage = document.getElementById("stage"),
    L42 = document.getElementById("L42"),
    cbox = document.getElementById("cbox"),
    G1 = document.getElementById("G1"),
    side = document.querySelector(".side");
  let timers = [],
    running = false;
  function setStep(n) {
    stage.classList.add("play");
    L42.style.setProperty("--f", n >= 1 && n < 4 ? 1 : 0);
    cbox.className =
      "cbox" +
      (n >= 2 ? " st1" : "") +
      (n >= 3 ? " st2" : "") +
      (n >= 4 ? " st3" : "");
    G1.classList.toggle("lit", n >= 2 && n < 4);
    side.classList.toggle("st4", n >= 5);
  }
  function cycle() {
    setStep(0);
    const plan = [
      [700, 1],
      [1500, 2],
      [3600, 3],
      [5200, 4],
      [6200, 5],
      [10400, 0],
    ];
    plan.forEach(([t, n]) => timers.push(setTimeout(() => setStep(n), t)));
    timers.push(setTimeout(cycle, 11400));
  }
  if (reduce) {
    setStep(5);
  } else if ("IntersectionObserver" in window) {
    new IntersectionObserver(
      (es) =>
        es.forEach((e) => {
          if (e.isIntersecting && !running) {
            running = true;
            cycle();
          } else if (!e.isIntersecting && running) {
            running = false;
            timers.forEach(clearTimeout);
            timers = [];
          }
        }),
      { threshold: 0.35 },
    ).observe(stage);
  } else setStep(5);

  /* Features: hovering or focusing a row shows its product view */
  const items = [...document.querySelectorAll(".item")],
    panes = [...document.querySelectorAll(".pane")];
  let cur = -1;
  function pick(i) {
    if (i === cur) return;
    cur = i;
    items.forEach((b, k) => {
      b.classList.toggle("on", k === i);
      b.setAttribute("aria-selected", k === i);
    });
    panes.forEach((p, k) => p.classList.toggle("on", k === i));
    net(i === 3);
    ask(i === 4);
  }
  /* Cost estimate slider */
  const prs = document.getElementById("prs"),
    prsO = document.getElementById("prs-o"),
    est = document.getElementById("est");
  function upd() {
    const v = +prs.value;
    prsO.textContent = v.toLocaleString("en-US");
    est.textContent = "$" + Math.round(v * 0.07).toLocaleString("en-US");
    prs.style.setProperty("--pct", ((v - 50) / 1950) * 100 + "%");
  }
  prs.addEventListener("input", upd);
  upd();
  /* Outbound connections: a live log while the pane is open */
  const nl = document.getElementById("nl"),
    HOSTS = [
      ["api.anthropic.com", "review #482"],
      ["api.github.com", "read diff #482"],
      ["api.github.com", "post 2 comments"],
      ["api.anthropic.com", "answer a reply"],
      ["api.github.com", "read diff #483"],
      ["api.anthropic.com", "review #483"],
    ];
  let nt = null,
    nk = 0;
  function row() {
    const [h, why] = HOSTS[nk++ % HOSTS.length];
    const d = new Date();
    const r = document.createElement("div");
    r.className = "nr";
    r.innerHTML = `<span class="tt">${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}</span><span class="h">${h}</span><span class="pp">${why}</span>`;
    nl.prepend(r);
    while (nl.children.length > 5) nl.lastChild.remove();
  }
  function net(on) {
    clearInterval(nt);
    if (!on) return;
    if (!nl.children.length) {
      for (let k = 0; k < 3; k++) row();
    }
    nt = setInterval(row, 1500);
  }
  /* Ask it why: the question, then the answer streams in */
  const Q = "Why is this blocking?",
    A =
      "The token is written to the log on line 18. Anyone who can read the logs could sign in as this user. Log the user id instead.";
  const askQ = document.getElementById("askQ"),
    askA = document.getElementById("askA"),
    askT = document.getElementById("askT"),
    askM = document.getElementById("askM");
  let at = [];
  function ask(on) {
    at.forEach(clearTimeout);
    at = [];
    if (!on) return;
    askQ.textContent = "";
    askT.textContent = "";
    askM.classList.remove("show");
    askA.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>';
    if (reduce) {
      askQ.textContent = Q;
      askA.textContent = A;
      askT.textContent = "now";
      askM.classList.add("show");
      return;
    }
    [...Q].forEach((c, k) =>
      at.push(
        setTimeout(() => (askQ.textContent = Q.slice(0, k + 1)), 300 + k * 38),
      ),
    );
    const t0 = 300 + Q.length * 38 + 900;
    at.push(setTimeout(() => askM.classList.add("show"), t0 - 500));
    at.push(
      setTimeout(() => {
        askA.innerHTML = "";
      }, t0 + 700),
    );
    const words = A.split(" ");
    words.forEach((w, k) =>
      at.push(
        setTimeout(
          () => {
            askA.textContent = words.slice(0, k + 1).join(" ");
            askT.textContent = "now";
          },
          t0 + 700 + k * 70,
        ),
      ),
    );
  }
  items.forEach((b, i) => {
    b.addEventListener("mouseenter", () => pick(i));
    b.addEventListener("focus", () => pick(i));
    b.addEventListener("click", () => {
      pick(i);
      openSheet(i);
    });
  });
  pick(0);

  /* How to start: real outputs. The command is typed, then the output streams in and the terminal follows it. */
  const HS = JSON.parse(document.getElementById("hsData").textContent);
  const hsSteps = [...document.querySelectorAll(".hs-step")],
    hsBar = document.getElementById("hsBar"),
    hsTitle = document.getElementById("hsTitle"),
    hsPre = document.getElementById("hsPre");
  const HS_T = [
    "Install",
    "Probe · reads only, no model call",
    "Init · writes your guides",
    "Sync · updates only what changed",
    "Local review · your clone",
    "PR review · any pull request",
  ];
  let hsCur = 0,
    hsRun = 0,
    hsFollow = true;
  const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  function cmdl(t) {
    return t
      .split(" ")
      .map((w, i) => {
        if (i === 0) return `<b>${esc(w)}</b>`;
        if (i === 1) return `<span class="sub">${esc(w)}</span>`;
        if (w.startsWith("--")) {
          const [k, v] = w.split("=");
          return `<span class="tok"><span class="flag">${esc(k)}</span>${v === undefined ? "" : `=<span class="val">${esc(v)}</span>`}</span>`;
        }
        return esc(w);
      })
      .join(" ");
  }
  /* Same rules as the live site: progress dim, headings bold, the recommended mark green, a command to run in its own block */
  function line(l) {
    if (/output rejected|dropping/.test(l))
      return `<span class="warn">${esc(l)}</span>`;
    if (l.startsWith("[")) return `<span class="dim">${esc(l)}</span>`;
    if (
      /^[a-z]+$/.test(l) ||
      /^(init estimate|run one)$/.test(l) ||
      /^(Done in |No actionable findings|co-maintainer review · |New \(|Summary: )/.test(
        l,
      )
    )
      return `<b>${esc(l)}</b>`;
    const h = l.match(/^(review estimate|commit watch)(.*)$/);
    if (h) return `<b>${esc(h[1])}</b><span class="dim">${esc(h[2])}</span>`;
    const m = l.match(/^(\s*)(● recommended|◆ faster)(.*)$/);
    if (m)
      return (
        esc(m[1]) +
        `<span class="${m[2].startsWith("●") ? "ok" : "alt"}">${esc(m[2])}</span>${esc(m[3])}`
      );
    if (/to see the cost estimate|hourly limit decides|are close/.test(l))
      return `<span class="warn">${esc(l)}</span>`;
    const f = l.match(/^(\s*• \S+\s+)(\[P\d · [a-z-]+\])(.*)$/);
    if (f)
      return (
        esc(f[1]) + `<span class="sev">${esc(f[2])}</span><b>${esc(f[3])}</b>`
      );
    const at = l.indexOf("co-maintainer ");
    if (
      at !== -1 &&
      /^\s*(or run (it|the recommended one) now: )?co-maintainer /.test(l)
    )
      return (
        esc(l.slice(0, at)) +
        `<span class="cmdline">${cmdl(l.slice(at))}</span>`
      );
    return esc(l);
  }
  hsPre.addEventListener("scroll", () => {
    hsFollow = hsPre.scrollTop + hsPre.clientHeight >= hsPre.scrollHeight - 8;
  });
  const PS = '<span class="pr">$</span> ';
  function play(i) {
    const run = ++hsRun,
      st = HS[i],
      L = st.lines;
    hsFollow = true;
    if (reduce) {
      hsPre.innerHTML =
        PS +
        `<span class="c">${esc(st.cmd)}</span>\n` +
        L.map(line).join("\n") +
        "\n" +
        PS +
        '<span class="cur"></span>';
      return;
    }
    hsPre.innerHTML = PS + '<span class="c"></span><span class="cur"></span>';
    const typed = hsPre.querySelector(".c"),
      cu = hsPre.querySelector(".cur");
    /* a short command types at a human pace, a long one speeds up so it still takes about three seconds */
    const scale = Math.min(1, 3200 / (st.cmd.length * 60));
    let k = 0;
    setTimeout(function type() {
      if (run !== hsRun) return;
      typed.textContent = st.cmd.slice(0, ++k);
      if (k < st.cmd.length)
        setTimeout(type, (38 + Math.random() * 45) * scale);
      else setTimeout(stream, 420);
    }, 350);
    function stream() {
      if (run !== hsRun) return;
      cu.style.visibility = "hidden";
      /* GitHub fetches land --gh-concurrent at a time and AI job starts at the concurrency the run printed */
      const fl = (n) =>
        Number((st.cmd.match(new RegExp(`--${n}=(\\d+)`)) || [])[1]) || 0;
      const gh = fl("gh-concurrent") || 1,
        q = L.join("\n").match(/concurrency (\d+)/),
        ai = fl("ai-concurrent") || (q ? +q[1] : 1);
      let calls = 1;
      const group = (l) =>
        /^\[review-tools\] (codegraph|read)-/.test(l)
          ? ["tool", calls]
          : /PR detail sampling|codebase (cache|file) \d|\] PR \d+\/\d+/.test(l)
            ? ["gh", gh]
            : /^\[ai\] start /.test(l)
              ? ["ai", ai]
              : /^\[ai\] cache hit /.test(l)
                ? ["hit", 12]
                : null;
      /* how long each kind of line holds the screen, compressed from the real run */
      const pause = (l, n) =>
        n > 1
          ? 240
          : /still running/.test(l)
            ? 420
            : /output rejected|dropping/.test(l)
              ? 300
              : /^\[ai\] done /.test(l)
                ? 110
                : /^\[time\]|round \d+\/\d+/.test(l)
                  ? 140
                  : l.startsWith("[")
                    ? 28
                    : l
                      ? 90
                      : 160;
      cu.insertAdjacentHTML("beforebegin", "\n");
      let j = 0;
      (function step() {
        if (run !== hsRun) return;
        if (j >= L.length) {
          cu.insertAdjacentHTML("beforebegin", PS);
          cu.style.visibility = "";
          if (hsFollow) hsPre.scrollTop = hsPre.scrollHeight;
          return;
        }
        const r = L[j].match(/round \d+\/\d+ · (\d+) call/);
        if (r) calls = +r[1];
        const g = group(L[j]);
        let n = 1;
        if (g)
          while (
            n < g[1] &&
            j + n < L.length &&
            (group(L[j + n]) || [])[0] === g[0]
          )
            n++;
        cu.insertAdjacentHTML(
          "beforebegin",
          L.slice(j, j + n)
            .map((x) => line(x) + "\n")
            .join(""),
        );
        if (hsFollow) hsPre.scrollTop = hsPre.scrollHeight;
        const w = pause(L[j], n);
        j += n;
        setTimeout(step, w);
      })();
    }
  }
  function hs(i, focus) {
    hsCur = i;
    hsSteps.forEach((b, k) => {
      b.classList.toggle("on", k === i);
      b.setAttribute("aria-selected", k === i);
      b.tabIndex = k === i ? 0 : -1;
    });
    hsBar.style.transform = `translateX(${i * 100}%)`;
    hsTitle.textContent = HS_T[i];
    if (focus) hsSteps[i].focus();
    play(i);
  }
  const HS_CMD = HS.map((s) => s.cmd);
  hsSteps.forEach((b, i) => {
    b.addEventListener("click", () => hs(i));
    b.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight") {
        e.preventDefault();
        hs((hsCur + 1) % 6, true);
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        hs((hsCur + 5) % 6, true);
      }
    });
  });
  document
    .getElementById("hsReplay")
    .addEventListener("click", () => play(hsCur));
  hsSteps.forEach((b, k) => (b.tabIndex = k === 0 ? 0 : -1));
  once(document.getElementById("start"), () => hs(0), 0.35);

  /* Sheet with specs */
  const SPECS = [
    {
      t: "Remembers every round",
      p: "Each review reads the earlier findings on the pull request and the replies to them before it writes anything new.",
      rows: [
        ["Open findings", "Not repeated in the next round"],
        ["Shown wrong", "Closed on the thread, kept as a lesson"],
        ["Fixed", "Marked fixed when the next push changes the line"],
        ["Where it lives", "<code>app.db</code> on your server"],
      ],
    },
    {
      t: "You decide who gets a review",
      p: "A review policy per repository decides which pull requests are reviewed automatically and which wait.",
      rows: [
        ["Members", "Reviewed when opened or pushed"],
        ["Outside contributors", "Wait for a label you choose"],
        ["Bots and drafts", "Skipped unless you say otherwise"],
        ["Spend", "Predictable, nothing runs without a rule"],
      ],
    },
    {
      t: "Know the cost first",
      p: "The probe command reads the repository and its past reviews, and estimates the cost before any model call.",
      rows: [
        ["First run", "Building the guide from history"],
        ["Each review", "Median per pull request"],
        ["Models", "Any provider, your own key"],
        ["Command", "<code>co-maintainer probe</code>"],
      ],
    },
    {
      t: "Your code stays yours",
      p: "co-maintainer runs where you install it. It talks to your model provider and to GitHub, never to us.",
      rows: [
        ["Your server", "Reviews, guides, logs, database"],
        ["Your provider", "What a review needs, with your key"],
        ["GitHub", "Through the app you create"],
        ["Us", "Nothing, no telemetry"],
      ],
    },
    {
      t: "Ask it why",
      p: "Reply to any finding and co-maintainer answers on the same thread, with the code it is looking at.",
      rows: [
        ["Where", "The pull request thread"],
        ["Context", "The diff, the guide and earlier rounds"],
        ["Disagree", "A reply that shows it is wrong closes it"],
        ["Needs", "co-maintainer running on your server"],
      ],
    },
  ];
  const sheet = document.getElementById("sheet"),
    sbody = document.getElementById("sbody");
  let lastFocus = null;
  function openSheet(i) {
    const s = SPECS[i];
    sbody.innerHTML = `<h3 id="sh-title">${s.t}</h3><p>${s.p}</p><dl class="spec">${s.rows.map((r) => `<div><dt>${r[0]}</dt><dd>${r[1]}</dd></div>`).join("")}</dl><a class="more" href="${["docs/getting-started.html", "https://docs.co-maintainer.com/docs/review-policy.html", "https://docs.co-maintainer.com/docs/cost.html", "https://docs.co-maintainer.com/docs/serve.html", "docs/getting-started.html"][i]}">Read the docs<svg width="14" height="14"><use href="#i-arrow"/></svg></a>`;
    lastFocus = document.activeElement;
    document.body.classList.add("sheet-open");
    sheet.setAttribute("aria-hidden", "false");
    setTimeout(() => document.getElementById("close").focus(), 60);
  }
  function closeSheet() {
    document.body.classList.remove("sheet-open");
    sheet.setAttribute("aria-hidden", "true");
    lastFocus && lastFocus.focus();
  }
  document.getElementById("close").onclick = closeSheet;
  document.getElementById("scrim").onclick = closeSheet;
  addEventListener("keydown", (e) => {
    if (e.key === "Escape" && document.body.classList.contains("sheet-open"))
      closeSheet();
  });
})();
