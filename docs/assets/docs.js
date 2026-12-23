// Docs pages: the compact menus, "On this page", the Copy button of a code block, and the Ctrl K search. The search
// reads search-index.json, the file the build writes beside the pages: one row per page and one per section.
(function () {
  var qs = function (selector, root) {
    return (root || document).querySelector(selector);
  };
  var qsa = function (selector, root) {
    return Array.prototype.slice.call(
      (root || document).querySelectorAll(selector),
    );
  };

  // The navbar menu on a phone.
  var menuBtn = qs(".menu-btn");
  if (menuBtn) {
    menuBtn.addEventListener("click", function () {
      var open = menuBtn.nextElementSibling.classList.toggle("open");
      menuBtn.setAttribute("aria-expanded", open);
    });
  }

  // A table wider than its box scrolls sideways. It takes keyboard focus only then, so the arrow keys scroll it.
  if (window.ResizeObserver) {
    var sizes = new ResizeObserver(function () {
      qsa(".pg-tbl").forEach(function (box) {
        if (box.scrollWidth > box.clientWidth + 1) {
          box.setAttribute("tabindex", "0");
          box.setAttribute("role", "region");
          box.setAttribute(
            "aria-label",
            qs("table", box).getAttribute("aria-label") || "Table",
          );
        } else {
          box.removeAttribute("tabindex");
          box.removeAttribute("role");
          box.removeAttribute("aria-label");
        }
      });
    });
    qsa(".pg-tbl, .pg-tbl table").forEach(function (el) {
      sizes.observe(el);
    });
  }

  // "On this page": marks the section being read (aria-current). A click marks its link at once and holds it while
  // the scroll runs. The content area scrolls, not the window.
  var toc = qs(".pg-toc");
  var scroller = qs("[data-scroll]");
  if (toc && scroller) {
    var links = qsa("a", toc);
    var heads = links.map(function (a) {
      return document.getElementById(a.getAttribute("href").slice(1));
    });
    var held = null;
    var heldY = 0;
    var timer = 0;
    var scrolling = false;
    var setCurrent = function (index) {
      links.forEach(function (a, k) {
        a.setAttribute("aria-current", k === index ? "true" : "false");
      });
    };
    var release = function () {
      held = null;
      clearTimeout(timer);
    };
    var mark = function () {
      if (held !== null) {
        if (Math.abs(scroller.scrollTop - heldY) > 4 && !scrolling) release();
        else return;
      }
      var line =
        scroller.getBoundingClientRect().top +
        (parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0) +
        24;
      var current = 0;
      heads.forEach(function (h, i) {
        if (h && h.getBoundingClientRect().top <= line) current = i;
      });
      // At the very bottom the last heading may never reach the line: the last link is the one being read.
      if (
        scroller.scrollTop + scroller.clientHeight >=
        scroller.scrollHeight - 2
      ) {
        current = heads.length - 1;
      }
      setCurrent(current);
    };
    links.forEach(function (a, i) {
      a.addEventListener("click", function () {
        held = i;
        scrolling = true;
        setCurrent(i);
        var done = function () {
          scrolling = false;
          heldY = scroller.scrollTop;
        };
        // A smooth scroll runs on: keep the clicked mark until it ends (scrollend, with a timeout for the rest).
        clearTimeout(timer);
        timer = setTimeout(done, 1200);
        scroller.addEventListener(
          "scrollend",
          function () {
            clearTimeout(timer);
            done();
          },
          { once: true },
        );
      });
    });
    scroller.addEventListener("scroll", mark, { passive: true });
    addEventListener("resize", mark);
    mark();
  }

  // The docs menu: compact on a phone and a tablet. The fades at the bottom and the top of the list show while there
  // is more to scroll that way.
  var side = document.getElementById("dc-side");
  if (side) {
    var sideBtn = qs(".dc-side-btn", side);
    var setOpen = function (open) {
      side.classList.toggle("open", open);
      sideBtn.setAttribute("aria-expanded", open);
    };
    sideBtn.addEventListener("click", function () {
      setOpen(!side.classList.contains("open"));
    });
    var fades = function () {
      side.classList.toggle(
        "end",
        side.scrollTop + side.clientHeight >= side.scrollHeight - 2,
      );
      side.classList.toggle("up", side.scrollTop > 2);
    };
    side.addEventListener("scroll", fades, { passive: true });
    addEventListener("resize", fades);
    fades();
    addEventListener("keydown", function (event) {
      if (event.key === "Escape" && side.classList.contains("open")) {
        setOpen(false);
        sideBtn.focus();
      }
    });
  }

  // Copy: the code of a block goes to the clipboard. Without clipboard access the code is selected for the person
  // to copy by hand.
  var copyText = function (text) {
    if (navigator.clipboard && window.isSecureContext)
      return navigator.clipboard.writeText(text);
    return new Promise(function (ok, no) {
      var area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.top = "0";
      area.style.left = "0";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      var copied = false;
      try {
        copied = document.execCommand("copy");
      } catch (error) {
        copied = false;
      }
      area.remove();
      if (copied) ok();
      else no();
    });
  };
  qsa(".dc-code .copy").forEach(function (button) {
    button.addEventListener("click", function () {
      var pre = qs("pre", button.parentElement);
      var label = qs(".copied", button);
      var done = function (cls) {
        button.classList.add(cls);
        clearTimeout(button._t);
        button._t = setTimeout(
          function () {
            button.classList.remove("ok", "sel");
            label.textContent = "Copied";
          },
          cls === "ok" ? 1600 : 2400,
        );
      };
      copyText(pre.textContent.trim()).then(
        function () {
          done("ok");
        },
        function () {
          var range = document.createRange();
          range.selectNodeContents(pre);
          var selection = getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          label.textContent = /Mac|iPhone|iPad/.test(navigator.platform)
            ? "Selected: press ⌘C"
            : "Selected: press Ctrl+C";
          done("sel");
        },
      );
    });
  });

  // Search, a Ctrl K (Cmd K) menu. The box in the navbar, Ctrl K, Cmd K or / opens it. With nothing typed it lists the
  // sections of this page and the docs pages. Typing searches search-index.json (every page and every section).
  // The arrow keys move, Enter opens, Escape or a click outside closes it and gives the focus back.
  var cmdk = document.getElementById("cmdk");
  if (!cmdk) return;
  var scrim = document.getElementById("cmdk-scrim");
  var input = document.getElementById("cmdk-q");
  var list = document.getElementById("cmdk-list");
  var opener = document.getElementById("cmdk-open");

  var seen = {};
  var pages = qsa(".menu a, .dc-grp a")
    .map(function (a) {
      var group = a.closest(".dc-grp");
      var heading = group && qs(".dc-side-h", group);
      return {
        name: a.textContent.trim(),
        href: a.getAttribute("href"),
        group: "Pages",
        hint: heading ? heading.textContent.trim() : "Docs",
      };
    })
    .filter(function (page) {
      if (seen[page.href]) return false;
      seen[page.href] = true;
      return true;
    });
  var here = qsa(".pg-toc a").map(function (a) {
    return {
      name: a.textContent.trim(),
      href: a.getAttribute("href"),
      group: "On this page",
      hint: "",
    };
  });

  var rows = null;
  var loading = null;
  var load = function () {
    if (rows) return Promise.resolve(rows);
    if (!loading) {
      loading = fetch("search-index.json")
        .then(function (res) {
          return res.ok ? res.json() : [];
        })
        .catch(function () {
          return [];
        })
        .then(function (data) {
          rows = data;
          return data;
        });
    }
    return loading;
  };

  // How well a row answers the query: a page's name first, then a section's heading, then the group, then the slug.
  var score = function (row, q) {
    var label = row.label.toLowerCase();
    var heading = (row.heading || "").toLowerCase();
    var section = (row.section || "").toLowerCase();
    var slug = row.slug.toLowerCase();
    var best = -1;
    if (label === q) best = 100;
    else if (label.indexOf(q) === 0) best = 80;
    else if (label.indexOf(q) !== -1) best = 60;
    if (heading === q) best = Math.max(best, 90);
    else if (heading.indexOf(q) !== -1) best = Math.max(best, 50);
    if (best < 0 && section.indexOf(q) !== -1) best = 30;
    if (best < 0 && slug.indexOf(q) !== -1) best = 20;
    return best;
  };

  var found = function (data, q) {
    var scored = [];
    var shown = {};
    data.forEach(function (row) {
      var s = score(row, q);
      if (s > 0) scored.push({ row: row, score: s });
    });
    scored.sort(function (a, b) {
      return b.score - a.score;
    });
    return scored
      .map(function (item) {
        var row = item.row;
        return {
          name: row.heading || row.label,
          href: row.slug + ".html" + (row.hash ? "#" + row.hash : ""),
          group: "Results",
          hint: row.heading ? row.label : row.section,
        };
      })
      .filter(function (hit) {
        if (shown[hit.href]) return false;
        shown[hit.href] = true;
        return true;
      })
      .slice(0, 30);
  };

  var hits = [];
  var at = 0;
  var back = null;
  var draw = function () {
    list.textContent = "";
    if (!hits.length) {
      var none = document.createElement("p");
      none.className = "cmdk-none";
      none.textContent = "No pages or sections match.";
      list.append(none);
      return;
    }
    var group = "";
    hits.forEach(function (hit, i) {
      if (hit.group !== group) {
        group = hit.group;
        var title = document.createElement("p");
        title.className = "cmdk-g";
        title.textContent = group;
        list.append(title);
      }
      var a = document.createElement("a");
      a.href = hit.href;
      a.setAttribute("role", "option");
      a.dataset.i = i;
      if (i === at) {
        a.className = "on";
        a.setAttribute("aria-selected", "true");
      }
      var name = document.createElement("b");
      name.textContent = hit.name;
      a.append(name);
      if (hit.hint) {
        var hint = document.createElement("span");
        hint.textContent = hit.hint;
        a.append(hint);
      }
      list.append(a);
    });
    var on = qs("a.on", list);
    if (on) on.scrollIntoView({ block: "nearest" });
  };

  var run = function () {
    var q = input.value.trim().toLowerCase().replace(/\s+/g, " ");
    if (!q) {
      hits = here.concat(pages).slice(0, 30);
      at = 0;
      draw();
      return;
    }
    load().then(function (data) {
      // The query may have changed while the index loaded.
      if (input.value.trim().toLowerCase().replace(/\s+/g, " ") !== q) return;
      hits = found(data, q);
      at = 0;
      draw();
    });
  };
  var open = function () {
    back = document.activeElement;
    cmdk.hidden = false;
    scrim.hidden = false;
    input.value = "";
    run();
    input.focus();
  };
  var close = function () {
    cmdk.hidden = true;
    scrim.hidden = true;
    if (back && back.focus) back.focus();
  };
  var go = function (hit) {
    if (!hit) return;
    close();
    if (hit.href.charAt(0) === "#") {
      var link = qs('.pg-toc a[href="' + hit.href + '"]');
      if (link) link.click();
      location.hash = hit.href;
    } else {
      location.href = hit.href;
    }
  };

  if (opener) opener.addEventListener("click", open);
  scrim.addEventListener("click", close);
  input.addEventListener("input", run);
  list.addEventListener("click", function (event) {
    var a = event.target.closest("a[data-i]");
    if (!a) return;
    event.preventDefault();
    go(hits[Number(a.dataset.i)]);
  });
  cmdk.addEventListener("keydown", function (event) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (hits.length) {
        at =
          (at + (event.key === "ArrowDown" ? 1 : hits.length - 1)) %
          hits.length;
        draw();
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      go(hits[at]);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "Tab") {
      event.preventDefault();
      input.focus();
    }
  });
  addEventListener("keydown", function (event) {
    var tag = (document.activeElement && document.activeElement.tagName) || "";
    var typing = /^(input|textarea|select)$/i.test(tag);
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      if (cmdk.hidden) open();
      else close();
    } else if (event.key === "/" && !typing && cmdk.hidden) {
      event.preventDefault();
      open();
    }
  });
})();
