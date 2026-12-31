function toast(message) {
  const host = document.getElementById("toasts");
  if (!host) return;
  const el = document.createElement("div");
  el.className = "toast";
  el.setAttribute("role", "status");
  el.textContent = message;
  host.appendChild(el);
  setTimeout(function () {
    el.remove();
  }, 5000);
}

/** The same rule as `money` in `layout.ts`: two decimals from a cent up, at
 * most four below a cent. Called from the pages' inline scripts, which the
 * linter cannot see. */
// oxlint-disable-next-line no-unused-vars
function money(value) {
  const n = Number(value || 0);
  if (!Number.isFinite(n) || n === 0) return "$0.00";
  if (Math.abs(n) >= 0.01) return "$" + n.toFixed(2);
  const short = Math.abs(n).toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
  if (Number(short) === 0) return "<$0.0001";
  return (n < 0 ? "-" : "") + "$" + short;
}

function fail(card, message, retry) {
  toast(message);
  if (!card) return;
  if (card.hasAttribute("data-saving")) {
    card.removeAttribute("data-saving");
    showSaveState("Not saved", "failed");
  }
  let box = card.querySelector("[data-fail]");
  if (!box) {
    box = document.createElement("div");
    box.setAttribute("data-fail", "1");
    box.className = "fail";
    card.appendChild(box);
  }
  box.replaceChildren();
  const p = document.createElement("p");
  p.textContent = message;
  const btn = document.createElement("button");
  btn.className = "btn sm";
  btn.type = "button";
  btn.textContent = "Retry";
  btn.addEventListener("click", retry);
  box.appendChild(p);
  box.appendChild(btn);
}

function clearFail(card) {
  const box = card && card.querySelector("[data-fail]");
  if (box) box.remove();
}

/** Copy text for the `codeBlock` copy button. `navigator.clipboard` needs a
 * secure context, so the hidden-textarea path keeps Copy working on plain
 * http://localhost too. `done` runs only when one of the two paths worked. */
function copyText(value, done, failed) {
  function fallback() {
    if (legacyCopy(value)) done();
    else if (failed) failed();
  }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(value).then(done, fallback);
    return;
  }
  fallback();
}

function legacyCopy(value) {
  const area = document.createElement("textarea");
  area.value = value;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  let copied = false;
  try {
    copied = document.execCommand("copy") === true;
  } catch {
    copied = false;
  }
  area.remove();
  return copied;
}

function skeleton(card, on) {
  if (!card) return;
  card.classList.toggle("busy", on);
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method: method,
    headers: {
      "content-type": "application/json",
      "x-requested-with": "co-maintainer",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    let message = "Request failed";
    let code = "";
    let detail;
    try {
      const data = await res.json();
      if (data.error && data.error.message) message = data.error.message;
      if (data.error && data.error.code) code = data.error.code;
      if (data.error) detail = data.error.detail;
    } catch {
      // body was not JSON. Keep the generic message
    }
    const error = new Error(message);
    if (code) error.code = code;
    error.detail = detail;
    throw error;
  }
  if (res.status === 204) return null;
  return await res.json();
}

async function run(btn, card, fn) {
  if (btn) btn.disabled = true;
  skeleton(card, true);
  clearFail(card);
  try {
    await fn();
  } catch (err) {
    fail(card, err.message, function () {
      run(btn, card, fn);
    });
  } finally {
    if (btn) btn.disabled = false;
    skeleton(card, false);
  }
}

/** The save state at the top of a settings page: "Unsaved changes" once a
 * field of a card changed, "Saving" while a save runs, "All changes saved"
 * when no card has a change left, and "Not saved" when a save failed. */
const dirtyCards = new Set();
function showSaveState(words, state) {
  const box = document.querySelector("[data-save-state]");
  if (!box) return;
  box.textContent = words;
  box.setAttribute("data-state", state);
}
function refreshSaveState() {
  if (dirtyCards.size > 0) showSaveState("Unsaved changes", "dirty");
  else showSaveState("All changes saved", "saved");
}
function saveStarted(card) {
  if (card) card.setAttribute("data-saving", "1");
  showSaveState("Saving", "saving");
}
globalThis.saveStarted = saveStarted;
function markSaved(card) {
  if (card) {
    dirtyCards.delete(card);
    card.removeAttribute("data-saving");
  }
  refreshSaveState();
}
globalThis.markSaved = markSaved;
function startSaveState() {
  if (!document.querySelector("[data-save-state]")) return;
  const changed = function (event) {
    const target = event.target;
    if (!target || !target.closest) return;
    if (target.closest("[data-no-dirty], .side")) return;
    const card = target.closest("main [data-async]");
    if (!card) return;
    dirtyCards.add(card);
    refreshSaveState();
  };
  document.addEventListener("input", changed);
  document.addEventListener("change", changed);
}

function saved(btn, card) {
  markSaved(card);
  if (card) {
    let state = card.querySelector(".save-state");
    if (!state) {
      state = document.createElement("span");
      state.className = "save-state";
      state.setAttribute("role", "status");
      if (btn && btn.parentNode) {
        btn.parentNode.insertBefore(state, btn.nextSibling);
      }
    }
    state.textContent = "Saved";
  }
  toast("Saved");
}
globalThis.saved = saved;

/** Polls one job until it reaches a terminal status. A running `init`/`remake`
 * ignores the abort signal, so "wait for the sync" is the only honest option
 * the clear pages can offer for it. */
function waitForJob(id) {
  return new Promise(function (resolve, reject) {
    let attempts = 0;
    async function tick() {
      attempts++;
      try {
        const res = await fetch("/api/jobs/" + encodeURIComponent(id), {
          headers: { "x-requested-with": "co-maintainer" },
        });
        if (!res.ok) throw new Error("Could not check the running job.");
        const job = await res.json();
        if (job.status !== "running" && job.status !== "queued") {
          resolve();
          return;
        }
        if (attempts > 1200) {
          reject(new Error("The sync did not finish."));
          return;
        }
        setTimeout(tick, 3000);
      } catch (err) {
        reject(err);
      }
    }
    tick();
  });
}

/** Clears knowledge, asking about pending jobs when the server refuses.
 * Returns false when the user backed out, so the caller does not reload.
 * A running review is abortable and a running setup is not, which is the
 * difference between the two questions. Called from the inline scripts on the
 * knowledge pages, so it looks unused from inside this file. */
// oxlint-disable-next-line no-unused-vars
async function clearKnowledge(url, includeCache) {
  const target = includeCache ? url + "?includeCache=1" : url;
  const retry = target.indexOf("?") >= 0 ? "&" : "?";
  try {
    await api("DELETE", target);
  } catch (err) {
    if (err.code !== "jobs_running") throw err;
    const detail = err.detail || { queued: 0, running: [] };
    const running = detail.running || [];
    const setup = running.find(function (job) {
      return job.abortable === false;
    });
    if (setup) {
      if (
        !confirm(
          "A sync is running and cannot be stopped. Wait for it to finish and then clear?",
        )
      ) {
        return false;
      }
      await waitForJob(setup.id);
      await api("DELETE", target);
      return;
    }
    const parts = [];
    if (running.length) parts.push(running.length + " running review(s)");
    if (detail.queued) parts.push(detail.queued + " queued job(s)");
    if (!confirm("Stop " + parts.join(" and ") + " and clear?")) return false;
    try {
      await api("DELETE", target + retry + "onRunning=abort");
    } catch (retryError) {
      // A setup job was claimed between the first 409 and this retry. It
      // cannot be aborted, so wait it out like the branch above.
      if (retryError.code !== "job_not_abortable") throw retryError;
      const jobId = retryError.detail && retryError.detail.id;
      if (jobId) await waitForJob(jobId);
      await api("DELETE", target);
    }
  }
}

async function postAndGo(url, body, next, btn) {
  const card = btn && btn.closest("[data-async]");
  await run(btn, card, async function () {
    await api("POST", url, body);
    location.href = next;
  });
}

// Called from the inline scripts on the repo list and repo pages, which deno lint
// cannot see, so it looks unused from inside this file.
// deno-lint-ignore no-unused-vars
// oxlint-disable-next-line no-unused-vars
function bindToggle(btn, url, field) {
  btn.addEventListener("click", async function () {
    if (btn.disabled) return;
    const on = !btn.classList.contains("on");
    btn.classList.toggle("on", on);
    btn.setAttribute("data-on", on ? "1" : "0");
    btn.disabled = true;
    const card = btn.closest("[data-async]");
    try {
      const payload = {};
      payload[field] = on;
      await api("PATCH", url, payload);
    } catch (err) {
      btn.classList.toggle("on", !on);
      btn.setAttribute("data-on", on ? "0" : "1");
      fail(card, err.message, function () {
        btn.click();
      });
    } finally {
      btn.disabled = false;
    }
  });
}

function logLevelClass(level) {
  return ["info", "dim", "ok", "warn", "error"].indexOf(level) >= 0
    ? level
    : "info";
}

/** The badge tone of a log panel's state: run and paused are plain. */
function logTone(state) {
  return state === "failed"
    ? "danger"
    : state === "warn"
      ? "warn"
      : state === "done"
        ? "ok"
        : "";
}

function logClock(at) {
  const date = new Date(at);
  if (isNaN(date.getTime())) return "--:--:--";
  return date.toTimeString().slice(0, 8);
}

/** The elements a log panel writes to. All but the log are optional. */
function findLogPanelElements(panel, log) {
  const jump = panel.querySelector("[data-log-jump]");
  return {
    panel: panel,
    log: log,
    jump: jump,
    jumpN: jump && jump.querySelector("span"),
    count: panel.querySelector("[data-log-count]"),
    pause: panel.querySelector("[data-log-pause]"),
    clear: panel.querySelector("[data-log-clear]"),
    status: panel.querySelector("[data-log-state]"),
    errorBox: panel.querySelector("[data-log-error]"),
  };
}

/** What one log panel remembers, starting from the rendered page. */
function createLogView(panel, log) {
  const view = findLogPanelElements(panel, log);
  view.id = panel.getAttribute("data-job") || panel.getAttribute("data-log");
  view.live = panel.getAttribute("data-live") === "1";
  view.baseStatus = view.live
    ? "Running"
    : panel.getAttribute("data-status") || "Done";
  view.baseClass = view.live
    ? "run"
    : view.baseStatus === "Failed"
      ? "failed"
      : view.baseStatus === "Not posted" || view.baseStatus === "Canceled"
        ? "warn"
        : "done";
  view.lines = log.querySelectorAll("p[data-seq]").length;
  view.empty = log.querySelector(".log-empty");
  view.pending = 0;
  view.paused = false;
  view.buffered = [];
  view.lastSeq = Number(panel.getAttribute("data-seq") || 0);
  if (!isFinite(view.lastSeq)) view.lastSeq = 0;
  view.timers = [];
  view.stream = null;
  return view;
}

function showLogEmpty(view) {
  if (view.empty) return;
  view.empty = document.createElement("p");
  view.empty.className = "log-empty dim";
  const note = document.createElement("span");
  note.textContent = "No log lines yet. New lines appear here as the job runs.";
  view.empty.appendChild(note);
  view.log.appendChild(view.empty);
}

function hideLogEmpty(view) {
  if (!view.empty) return;
  view.empty.remove();
  view.empty = null;
}

function setLogError(view, message) {
  if (!view.errorBox) return;
  view.errorBox.textContent = message;
  view.errorBox.hidden = false;
}

function clearLogError(view) {
  if (!view.errorBox) return;
  view.errorBox.textContent = "";
  view.errorBox.hidden = true;
}

function logAtBottom(view) {
  const log = view.log;
  return log.scrollTop + log.clientHeight >= log.scrollHeight - 4;
}

function setLogCount(view) {
  if (!view.count) return;
  view.count.textContent = view.lines + (view.lines === 1 ? " line" : " lines");
}

function setLogJump(view) {
  if (!view.jump) return;
  if (view.pending > 0) {
    if (view.jumpN) view.jumpN.textContent = "(" + view.pending + ")";
    view.jump.hidden = false;
  } else {
    if (view.jumpN) view.jumpN.textContent = "";
    view.jump.hidden = true;
  }
}

function addLogLine(view, line) {
  if (!line || typeof line.seq !== "number" || line.seq <= view.lastSeq) return;
  const wasAtBottom = logAtBottom(view);
  const el = document.createElement("p");
  const level = logLevelClass(line.level);
  el.className = level === "info" ? "" : level;
  el.setAttribute("data-seq", String(line.seq));
  const t = document.createElement("time");
  t.textContent = logClock(line.at);
  const m = document.createElement("span");
  m.textContent = String(line.message || "");
  el.appendChild(t);
  el.appendChild(m);
  view.log.appendChild(el);
  view.lines += 1;
  view.lastSeq = line.seq;
  hideLogEmpty(view);
  clearLogError(view);
  setLogCount(view);
  if (wasAtBottom) {
    view.log.scrollTop = view.log.scrollHeight;
    view.pending = 0;
    setLogJump(view);
  } else {
    view.pending += 1;
    setLogJump(view);
  }
}

/** A line from the stream or the poll. A paused panel holds it back. */
function receiveLogLine(view, line) {
  if (!line || typeof line.seq !== "number" || line.seq <= view.lastSeq) return;
  if (view.paused) {
    for (let index = 0; index < view.buffered.length; index++) {
      if (view.buffered[index].seq === line.seq) return;
    }
    view.buffered.push(line);
    return;
  }
  addLogLine(view, line);
}

function flushLogLines(view) {
  view.buffered.sort(function (a, b) {
    return a.seq - b.seq;
  });
  for (let index = 0; index < view.buffered.length; index++) {
    addLogLine(view, view.buffered[index]);
  }
  view.buffered = [];
}

function stopLiveLog(view) {
  if (view.stream) {
    const current = view.stream;
    view.stream = null;
    try {
      current.abort();
    } catch {
      // the stream was already closed
    }
  }
  for (let index = 0; index < view.timers.length; index++) {
    clearInterval(view.timers[index]);
  }
  view.timers.length = 0;
}

function finishLiveLog(view, next) {
  view.live = false;
  view.panel.setAttribute("data-live", "0");
  view.baseStatus =
    next === "failed" ? "Failed" : next === "canceled" ? "Canceled" : "Done";
  view.baseClass =
    next === "failed" ? "failed" : next === "canceled" ? "warn" : "done";
  view.panel.setAttribute("data-status", view.baseStatus);
  // A finished log stops growing, so Clear goes away with the job.
  if (view.clear) view.clear.hidden = true;
  if (!view.paused && view.status) {
    view.status.className = "badge " + logTone(view.baseClass);
    view.status.textContent = view.baseStatus;
  }
  clearLogError(view);
  stopLiveLog(view);
}

function pollLog(view) {
  if (!view.id) return;
  fetch("/api/jobs/" + encodeURIComponent(view.id), {
    headers: { "x-requested-with": "co-maintainer" },
  })
    .then(function (res) {
      if (!res.ok) throw new Error("could not poll the job log");
      return res.json();
    })
    .then(function (job) {
      if (!job) return;
      clearLogError(view);
      (job.logs || []).forEach(function (line) {
        receiveLogLine(view, line);
      });
      if (job.status !== "running" && job.status !== "queued") {
        finishLiveLog(view, job.status);
      }
    })
    .catch(function () {
      if (view.live) setLogError(view, "Log connection lost. Reconnecting...");
    });
}

function receiveLogFrame(view, frame) {
  const data = [];
  frame.split("\n").forEach(function (line) {
    if (line.indexOf("data:") === 0) {
      data.push(line.slice(5).replace(/^ /, ""));
    }
  });
  if (!data.length) return;
  try {
    receiveLogLine(view, JSON.parse(data.join("\n")));
  } catch {
    // a malformed frame is skipped, not fatal
  }
}

/** Reads server-sent events off the response body until it ends. */
function readLogStream(view, body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  function pump() {
    return reader.read().then(function (chunk) {
      if (chunk.done) return;
      buffer += decoder.decode(chunk.value, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop() || "";
      frames.forEach(function (frame) {
        receiveLogFrame(view, frame);
      });
      return pump();
    });
  }
  return pump();
}

function connectLogStream(view) {
  if (!view.id || typeof fetch !== "function") return;
  const controller =
    typeof AbortController === "function" ? new AbortController() : null;
  view.stream = controller;
  fetch(
    "/api/jobs/" +
      encodeURIComponent(view.id) +
      "/logs/stream?from=" +
      encodeURIComponent(String(view.lastSeq)),
    {
      headers: {
        accept: "text/event-stream",
        "x-requested-with": "co-maintainer",
      },
      signal: controller ? controller.signal : undefined,
    },
  )
    .then(function (res) {
      if (!res.ok || !res.body || typeof res.body.getReader !== "function") {
        setLogError(view, "Log connection lost. Reconnecting...");
        return;
      }
      return readLogStream(view, res.body);
    })
    .catch(function () {
      if (view.stream === controller) {
        setLogError(view, "Log connection lost. Reconnecting...");
      }
    });
}

/** Jump to latest, and scrolling to the bottom by hand. */
function bindLogJump(view) {
  if (view.jump) {
    view.jump.addEventListener("click", function () {
      view.log.scrollTop = view.log.scrollHeight;
      view.pending = 0;
      setLogJump(view);
    });
  }
  view.log.addEventListener("scroll", function () {
    if (logAtBottom(view)) {
      view.pending = 0;
      setLogJump(view);
    }
  });
}

function bindLogPause(view) {
  const pause = view.pause;
  if (!pause) return;
  pause.addEventListener("click", function () {
    view.paused = !view.paused;
    pause.textContent = view.paused ? "Resume" : "Pause";
    if (view.status) {
      view.status.className =
        "badge " + logTone(view.paused ? "paused" : view.baseClass);
      view.status.textContent = view.paused ? "Paused" : view.baseStatus;
    }
    if (!view.paused) flushLogLines(view);
  });
}

function bindLogClear(view) {
  if (!view.clear) return;
  view.clear.addEventListener("click", function () {
    for (let index = 0; index < view.buffered.length; index++) {
      if (view.buffered[index].seq > view.lastSeq) {
        view.lastSeq = view.buffered[index].seq;
      }
    }
    view.log.replaceChildren();
    view.lines = 0;
    view.pending = 0;
    view.buffered = [];
    showLogEmpty(view);
    setLogCount(view);
    setLogJump(view);
  });
}

/** One append-only log panel. The rendered lines are the starting point, the
 * SSE stream resumes after their last seq, and a slow poll catches lines
 * written by another process (the CLI or a direct database write). */
function startLogPanel(panel) {
  if (panel.getAttribute("data-started") === "1") return;
  panel.setAttribute("data-started", "1");
  const log = panel.querySelector(".log");
  if (!log) return;
  const view = createLogView(panel, log);
  bindLogJump(view);
  bindLogPause(view);
  bindLogClear(view);
  setLogCount(view);
  setLogJump(view);
  if (view.live) {
    connectLogStream(view);
    view.timers.push(
      setInterval(function () {
        pollLog(view);
      }, 1000),
    );
  }
}

/** "Check for new versions" in the sidebar. The dialog says first that the
 * check reads from github.com, and asks only after "Check now". The answer
 * is one short line per change for each version newer than this one,
 * escaped before inline code is formatted. */
function wnInline(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(
      /\(#(\d+)\)/g,
      '(<a href="https://github.com/GroophyLifefor/co-maintainer/issues/$1" target="_blank" rel="noopener">#$1</a>)',
    );
}

/** "2026-11-18" as "November 18, 2026". */
function wnDate(iso) {
  const date = new Date(iso + "T00:00:00Z");
  if (isNaN(date.getTime())) return iso;
  return date.toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}

/** Only links into github.com are drawn, whatever the answer says. */
function wnLink(url, label) {
  return typeof url === "string" && url.indexOf("https://github.com/") === 0
    ? '<a href="' +
        url.replace(/"/g, "%22") +
        '" target="_blank" rel="noopener">' +
        label +
        "</a>"
    : "";
}

function startWhatsNew() {
  const dialog = document.getElementById("wn");
  const opener = document.querySelector("[data-whats-new]");
  if (!dialog || !opener || typeof dialog.showModal !== "function") return;
  const body = dialog.querySelector("[data-wn-body]");
  const actions = dialog.querySelector("[data-wn-actions]");
  const intro = body.innerHTML;
  const introActions = actions.innerHTML;

  function reset() {
    body.innerHTML = intro;
    actions.innerHTML = introActions;
  }

  function closeButton() {
    actions.innerHTML =
      '<button type="button" class="btn" data-wn-close>Close</button>';
  }

  function show(result) {
    const parts = [];
    if (result.newer) {
      parts.push(
        "<p><b>co-maintainer " +
          wnInline(result.latest) +
          " is out.</b> This server runs " +
          wnInline(result.running) +
          ".</p>",
      );
    } else {
      parts.push(
        "<p><b>You are on the latest version.</b> This server runs " +
          wnInline(result.running) +
          (result.latest
            ? ", and the latest release is " + wnInline(result.latest)
            : "") +
          ".</p>",
      );
    }
    const sections = (result.sections || []).map(function (section) {
      const groups =
        section.groups && section.groups.length
          ? section.groups
          : [{ title: "Changes", items: section.items || [] }];
      return (
        "<section><h3>" +
        wnInline(section.version) +
        (section.date ? " · " + wnInline(wnDate(section.date)) : "") +
        "</h3>" +
        groups
          .map(function (group) {
            return (
              (groups.length > 1
                ? '<p class="hint">' + wnInline(group.title) + "</p>"
                : "") +
              "<ul>" +
              group.items
                .map(function (item) {
                  return "<li>" + wnInline(item) + "</li>";
                })
                .join("") +
              "</ul>"
            );
          })
          .join("") +
        "</section>"
      );
    });
    if (sections.length) {
      parts.push('<div class="changelog">' + sections.join("") + "</div>");
    }
    if (result.more) {
      parts.push("<p>Older changes are in the full changelog.</p>");
    }
    const changelog = wnLink(result.changelogUrl, "Full changelog");
    if (changelog) parts.push("<p>" + changelog + "</p>");
    body.innerHTML = parts.join("");
    closeButton();
  }

  opener.addEventListener("click", function () {
    reset();
    dialog.showModal();
  });
  dialog.addEventListener("click", async function (ev) {
    const target = ev.target;
    if (
      target === dialog ||
      (target.closest && target.closest("[data-wn-close]"))
    ) {
      dialog.close();
      return;
    }
    const check = target.closest && target.closest("[data-wn-check]");
    if (!check) return;
    check.disabled = true;
    body.innerHTML = "<p>Asking github.com...</p>";
    try {
      show(await api("POST", "/api/whats-new", {}));
    } catch (err) {
      body.innerHTML =
        '<p class="err">' +
        wnInline(err.message || "The check failed.") +
        "</p>";
      closeButton();
    }
  });
}

/** The Ctrl K palette. Every query gets a sequence number and only the
 * newest answer is drawn, so a slow reply to an older query never replaces
 * the results of the newer one. The highlighted row is the one Enter opens. */
function startPalette() {
  const pal = document.getElementById("pal");
  const input = document.getElementById("pal-q");
  const list = document.getElementById("pal-list");
  if (!pal || !input || !list) return;
  let returnFocus = null;
  let seq = 0;
  let timer = 0;
  let index = 0;

  function items() {
    return list.querySelectorAll("[data-href]");
  }
  function highlight(next) {
    const rows = items();
    if (rows.length === 0) return;
    index = (next + rows.length) % rows.length;
    rows.forEach(function (row, i) {
      row.setAttribute("aria-selected", i === index ? "true" : "false");
    });
    input.setAttribute("aria-activedescendant", rows[index].id);
    rows[index].scrollIntoView({ block: "nearest" });
  }
  function draw(result) {
    list.textContent = "";
    if (result.groups.length === 0) {
      const empty = document.createElement("div");
      empty.className = "none";
      empty.textContent = "No results";
      list.appendChild(empty);
      input.removeAttribute("aria-activedescendant");
      return;
    }
    let n = 0;
    result.groups.forEach(function (group) {
      const label = document.createElement("div");
      label.className = "g";
      label.textContent = group.label;
      list.appendChild(label);
      group.items.forEach(function (item) {
        const row = document.createElement("a");
        row.id = "pal-it-" + n++;
        row.href = item.href;
        row.setAttribute("data-href", item.href);
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", "false");
        const name = document.createElement("span");
        name.className = "lbl";
        name.textContent = item.label;
        row.innerHTML =
          '<svg class="ic" aria-hidden="true"><use href="#i-' +
          String(item.icon).replace(/[^a-z0-9-]/g, "") +
          '"></use></svg>';
        row.appendChild(name);
        list.appendChild(row);
      });
    });
    highlight(0);
  }
  async function search() {
    const mine = ++seq;
    pal.setAttribute("data-loading", "");
    try {
      const res = await fetch(
        "/api/search?q=" + encodeURIComponent(input.value),
        { headers: { "x-requested-with": "co-maintainer" } },
      );
      const result = await res.json();
      if (mine !== seq) return;
      draw(res.ok ? result : { groups: [] });
    } catch {
      if (mine === seq) draw({ groups: [] });
    } finally {
      if (mine === seq) pal.removeAttribute("data-loading");
    }
  }
  function open() {
    if (!pal.hidden) return;
    returnFocus = document.activeElement;
    pal.hidden = false;
    input.value = "";
    input.focus();
    search();
  }
  function close() {
    if (pal.hidden) return;
    pal.hidden = true;
    seq++;
    pal.removeAttribute("data-loading");
    if (returnFocus && returnFocus.focus) returnFocus.focus();
  }

  document.addEventListener("click", function (ev) {
    if (ev.target && ev.target.closest && ev.target.closest("[data-palette]")) {
      ev.preventDefault();
      open();
    }
  });
  // A click on the dimmed area around the box closes it.
  pal.addEventListener("click", function (ev) {
    if (ev.target === pal) close();
  });
  document.addEventListener("keydown", function (ev) {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "k") {
      ev.preventDefault();
      if (pal.hidden) open();
      else close();
      return;
    }
    if (pal.hidden) return;
    if (ev.key === "Escape") {
      ev.preventDefault();
      close();
    } else if (ev.key === "ArrowDown") {
      ev.preventDefault();
      highlight(index + 1);
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      highlight(index - 1);
    } else if (ev.key === "Enter" && ev.target === input) {
      const row = items()[index];
      if (row && !pal.hasAttribute("data-loading")) {
        ev.preventDefault();
        location.href = row.getAttribute("data-href");
      }
    }
  });
  input.addEventListener("input", function () {
    clearTimeout(timer);
    pal.setAttribute("data-loading", "");
    timer = setTimeout(search, 120);
  });
}

/** Bulk select on the Activity list. Every listener is on the document, so
 * a list the poll swapped in keeps working. An action is enabled only when a
 * selected row allows it: `data-dismiss` for Dismiss, `data-retry` for
 * Retry. */
function startBulkSelect() {
  function boxes() {
    return document.querySelectorAll("tr[data-key] input[data-select]");
  }
  function chosen(flag) {
    const keys = [];
    boxes().forEach(function (box) {
      const row = box.closest("tr[data-key]");
      if (box.checked && row && (!flag || row.hasAttribute(flag))) {
        keys.push(row.getAttribute("data-key"));
      }
    });
    return keys;
  }
  function refresh() {
    const bar = document.querySelector("[data-bulk]");
    if (!bar) return;
    const all = chosen("");
    const count = bar.querySelector("[data-bulk-count]");
    if (count) {
      count.textContent = all.length
        ? all.length + " selected"
        : "None selected";
    }
    const dismiss = bar.querySelector('[data-bulk-action="dismiss"]');
    const retry = bar.querySelector('[data-bulk-action="retry"]');
    const retryDefault = bar.querySelector(
      '[data-bulk-action="retry-default"]',
    );
    const retryable = chosen("data-retry").length;
    if (dismiss) dismiss.disabled = chosen("data-dismiss").length === 0;
    if (retry) retry.disabled = retryable === 0;
    if (retryDefault) retryDefault.disabled = retryable === 0;
    const head = document.querySelector("input[data-select-all]");
    const total = boxes().length;
    if (head) {
      head.checked = total > 0 && all.length === total;
      head.indeterminate = all.length > 0 && all.length < total;
    }
  }
  document.addEventListener("change", function (ev) {
    const target = ev.target;
    if (!target || !target.matches) return;
    if (target.matches("input[data-select-all]")) {
      boxes().forEach(function (box) {
        box.checked = target.checked;
      });
    }
    if (target.matches("input[data-select-all], input[data-select]")) {
      refresh();
    }
  });
  document.addEventListener("click", function (ev) {
    const btn =
      ev.target && ev.target.closest
        ? ev.target.closest("[data-bulk-action]")
        : null;
    if (!btn || btn.disabled) return;
    ev.preventDefault();
    const action = btn.getAttribute("data-bulk-action");
    // "retry-default" is Retry on the configured model, not the failed one.
    const retrying = action === "retry" || action === "retry-default";
    const keys = chosen(retrying ? "data-retry" : "data-dismiss");
    if (keys.length === 0) return;
    const card = btn.closest(".card");
    run(btn, card, async function () {
      const result = await api(
        "POST",
        "/api/activity/" + (retrying ? "retry" : action),
        action === "retry-default"
          ? { keys: keys, defaultModel: true }
          : { keys: keys },
      );
      if (retrying) {
        const n = (result && result.jobIds && result.jobIds.length) || 0;
        toast(n === 1 ? "1 retry queued" : n + " retries queued");
      }
      location.reload();
    });
  });
  refresh();
}

/** Keyboard shortcuts on a list page: `j` and `k` move, Enter opens, `x`
 * selects, `/` focuses the search box and `?` shows every shortcut. The rows
 * are read on each key, so a list the poll swapped in keeps working, and the
 * moved-to row is found again by its link. Nothing fires while a field has
 * the focus, with a modifier key, or while the search palette is open. */
function startListKeys() {
  if (!document.querySelector("[data-kb-list]")) return;
  const help = document.getElementById("kb-help");
  let current = "";
  let returnFocus = null;

  function rows() {
    return Array.prototype.slice.call(
      document.querySelectorAll("[data-kb-list] tr[data-href]"),
    );
  }
  function at() {
    const list = rows();
    for (let index = 0; index < list.length; index++) {
      if (list[index].getAttribute("data-href") === current) return index;
    }
    return -1;
  }
  function mark(next) {
    const list = rows();
    if (list.length === 0) return;
    const index = Math.max(0, Math.min(list.length - 1, next));
    list.forEach(function (row, i) {
      row.classList.toggle("kb-on", i === index);
    });
    current = list[index].getAttribute("data-href") || "";
    list[index].scrollIntoView({ block: "nearest" });
  }
  function typing(target) {
    if (!target || !target.tagName) return false;
    return (
      /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) ||
      target.isContentEditable === true
    );
  }
  function showHelp(open) {
    if (!help) return;
    if (open) {
      returnFocus = document.activeElement;
      help.hidden = false;
      const close = help.querySelector("[data-kb-close]");
      if (close) close.focus();
    } else {
      help.hidden = true;
      if (returnFocus && returnFocus.focus) returnFocus.focus();
    }
  }

  document.addEventListener("click", function (ev) {
    if (
      ev.target &&
      ev.target.closest &&
      ev.target.closest("[data-kb-close]")
    ) {
      showHelp(false);
    }
  });
  document.addEventListener("keydown", function (ev) {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (typing(ev.target)) return;
    const palette = document.getElementById("pal");
    if (palette && !palette.hidden) return;
    if (help && !help.hidden) {
      if (ev.key === "Escape" || ev.key === "?") {
        ev.preventDefault();
        showHelp(false);
      }
      return;
    }
    if (ev.key === "j" || ev.key === "k") {
      ev.preventDefault();
      const index = at();
      mark(index < 0 ? 0 : index + (ev.key === "j" ? 1 : -1));
    } else if (ev.key === "Enter") {
      const index = at();
      if (index < 0) return;
      // A focused link or button keeps its own Enter.
      if (ev.target && ev.target.closest && ev.target.closest("a, button")) {
        return;
      }
      ev.preventDefault();
      location.href = rows()[index].getAttribute("data-href");
    } else if (ev.key === "x") {
      const index = at();
      const box =
        index < 0 ? null : rows()[index].querySelector("input[data-select]");
      if (!box) return;
      ev.preventDefault();
      box.checked = !box.checked;
      box.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (ev.key === "/") {
      const search = document.querySelector("[data-kb-search]");
      if (!search) return;
      ev.preventDefault();
      search.focus();
      if (search.select) search.select();
    } else if (ev.key === "?") {
      ev.preventDefault();
      showHelp(true);
    }
  });
}

/** A table row or list row with `data-href` opens that address on a click
 * anywhere in it, except on a link, a button or a field, which keep their own
 * action. A selection in the row is left alone. */
function startRowLinks() {
  document.addEventListener("click", function (event) {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest("a, button, input, select, textarea, label, summary"))
      return;
    const row = target.closest("tr[data-href], li[data-href]");
    if (!row) return;
    const selection = window.getSelection();
    if (selection && selection.toString()) return;
    location.href = row.getAttribute("data-href");
  });
}

function startLogPanels() {
  const panels = document.querySelectorAll("[data-log]");
  for (let index = 0; index < panels.length; index++) {
    startLogPanel(panels[index]);
  }
}

// The helper is inlined into `<head>` by `layout.ts`, before any page script
// runs, so this is the one place that can close over both `toast()` and
// `bindToggle` without depending on point-in-time globals.
/** The search above the Settings menu: filters the settings by name and
 * description as you type and jumps to the field. Arrow keys move, Enter
 * opens, Escape closes. */
function startSettingsSearch() {
  const input = document.querySelector("[data-settings-search]");
  const box = document.getElementById("set-results");
  const data = document.getElementById("settings-index");
  if (!input || !box || !data) return;
  let entries = [];
  try {
    entries = JSON.parse(data.textContent || "[]");
  } catch {
    return;
  }
  let shown = [];
  let at = 0;
  const close = function () {
    box.hidden = true;
    input.setAttribute("aria-expanded", "false");
  };
  const paint = function () {
    box.replaceChildren();
    if (shown.length === 0) {
      const none = document.createElement("div");
      none.className = "none";
      none.textContent = "No setting matches.";
      box.appendChild(none);
    }
    shown.forEach(function (entry, index) {
      const link = document.createElement("a");
      link.href = entry.href;
      link.setAttribute("role", "option");
      link.className = index === at ? "on" : "";
      const name = document.createElement("b");
      name.textContent = entry.name;
      const where = document.createElement("span");
      where.textContent = entry.page + ". " + entry.description;
      link.append(name, where);
      box.appendChild(link);
    });
    box.hidden = false;
    input.setAttribute("aria-expanded", "true");
  };
  input.addEventListener("input", function () {
    const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      shown = [];
      close();
      return;
    }
    shown = entries
      .filter(function (entry) {
        const hay = (
          entry.name +
          " " +
          entry.description +
          " " +
          entry.page
        ).toLowerCase();
        return words.every(function (word) {
          return hay.indexOf(word) !== -1;
        });
      })
      .slice(0, 8);
    at = 0;
    paint();
  });
  input.addEventListener("keydown", function (event) {
    if (event.key === "Escape") {
      close();
      input.blur();
      return;
    }
    if (box.hidden || shown.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      at =
        (at + (event.key === "ArrowDown" ? 1 : -1) + shown.length) %
        shown.length;
      paint();
    } else if (event.key === "Enter") {
      event.preventDefault();
      location.href = shown[at].href;
    }
  });
  input.addEventListener("blur", function () {
    setTimeout(close, 150);
  });
}

/** A settings link that names a field, `#max-jobs`, scrolls to it, focuses
 * it and marks it for a moment, so the search lands on the field itself. */
function jumpToSetting() {
  const id = decodeURIComponent(location.hash.replace(/^#/, ""));
  if (!id || location.pathname.indexOf("/settings/") !== 0) return;
  const field = document.getElementById(id);
  if (!field || !field.closest("main")) return;
  const holder = field.closest(".field") || field.closest(".card") || field;
  holder.scrollIntoView({ block: "center" });
  holder.classList.add("jumped");
  setTimeout(function () {
    holder.classList.remove("jumped");
  }, 2000);
  if (/^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(field.tagName)) {
    field.focus({ preventScroll: true });
  }
}

document.addEventListener("DOMContentLoaded", function () {
  // Client errors bubble to `window` from `document`.
  addEventListener("error", function (ev) {
    toast((ev.error && ev.error.message) || "Something broke");
  });
  addEventListener("unhandledrejection", function (ev) {
    toast((ev.reason && ev.reason.message) || "Something broke");
  });

  // Theme: the head bootstrap already put the remembered choice on <html
  // data-theme>. With no choice the page follows the system. This flips it and
  // stores the new one.
  const themeButton = document.getElementById("theme");
  function isDark() {
    const set = document.documentElement.dataset.theme;
    return set
      ? set === "dark"
      : matchMedia("(prefers-color-scheme: dark)").matches;
  }
  function paintTheme() {
    if (!themeButton) return;
    themeButton.setAttribute("aria-pressed", String(isDark()));
    const state = themeButton.querySelector(".on-state");
    if (state) state.textContent = isDark() ? "On" : "Off";
  }
  if (themeButton) {
    paintTheme();
    themeButton.addEventListener("click", function () {
      const next = isDark() ? "light" : "dark";
      document.documentElement.dataset.theme = next;
      try {
        localStorage.setItem("theme", next);
      } catch {
        // storage may be unavailable. The theme still applies for this page
      }
      paintTheme();
    });
  }

  // Account menu: the button opens it, a click outside, Escape or a choice
  // closes it.
  const acct = document.querySelector(".acct");
  const acctMenu = document.getElementById("acct-menu");
  function setAcct(open) {
    if (!acct || !acctMenu) return;
    acctMenu.hidden = !open;
    acct.setAttribute("aria-expanded", String(open));
    if (open) {
      const first = acctMenu.querySelector("[role=menuitem]");
      if (first) first.focus();
    }
  }
  if (acct && acctMenu) {
    acct.addEventListener("click", function () {
      setAcct(acctMenu.hidden);
    });
    document.addEventListener("click", function (ev) {
      if (
        !acctMenu.hidden &&
        !acctMenu.contains(ev.target) &&
        !acct.contains(ev.target)
      ) {
        setAcct(false);
      }
    });
    acctMenu.addEventListener("click", function (ev) {
      const item = ev.target.closest && ev.target.closest("[role=menuitem]");
      // The theme switch stays open so its new state can be read.
      if (item && item.id !== "theme") setAcct(false);
    });
    acctMenu.addEventListener("keydown", function (ev) {
      const items = Array.from(acctMenu.querySelectorAll("[role=menuitem]"));
      const at = items.indexOf(document.activeElement);
      if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        const step = ev.key === "ArrowDown" ? 1 : -1;
        items[(at + step + items.length) % items.length].focus();
      }
    });
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" && !acctMenu.hidden) {
        setAcct(false);
        acct.focus();
      }
    });
  }

  // Mobile drawer. `open` on the aside slides it in. The scrim closes it, so
  // does Escape, and choosing a link closes it before navigating.
  const drawer = document.querySelector("aside.side");
  const overlay = document.getElementById("overlay");
  const menuButton = document.getElementById("menu");
  function setDrawer(open) {
    if (drawer) drawer.classList.toggle("open", open);
    if (overlay) overlay.classList.toggle("on", open);
    if (menuButton) menuButton.setAttribute("aria-expanded", String(open));
  }
  if (menuButton) {
    menuButton.addEventListener("click", function () {
      setDrawer(!(drawer && drawer.classList.contains("open")));
    });
  }
  if (overlay) {
    overlay.addEventListener("click", function () {
      setDrawer(false);
    });
  }
  document.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape" && drawer && drawer.classList.contains("open")) {
      setDrawer(false);
    }
  });
  if (drawer) {
    drawer.addEventListener("click", function (ev) {
      if (ev.target && ev.target.closest && ev.target.closest("a")) {
        setDrawer(false);
      }
    });
  }

  startPalette();
  startWhatsNew();
  startBulkSelect();
  startListKeys();
  startRowLinks();
  startSettingsSearch();
  startSaveState();
  jumpToSetting();

  document.addEventListener("click", function (ev) {
    const btn =
      ev.target && ev.target.closest ? ev.target.closest("[data-copy]") : null;
    if (!btn) return;
    const box = btn.closest(".code, .code-wrap");
    const span =
      box &&
      (box.querySelector("pre.code-block") ||
        box.querySelector("span:not(.lbl)"));
    if (!span) return;
    ev.preventDefault();
    copyText(
      span.textContent || "",
      function () {
        toast("Copied");
      },
      function () {
        toast("Copy failed. Select the text and copy it by hand.");
      },
    );
  });

  document.addEventListener("click", function (ev) {
    const btn =
      ev.target && ev.target.closest
        ? ev.target.closest("[data-copy-doc]")
        : null;
    if (!btn) return;
    ev.preventDefault();
    const id = btn.getAttribute("data-copy-doc");
    const sources = document.querySelectorAll("[data-doc-source]");
    let source = null;
    for (let index = 0; index < sources.length; index++) {
      if (sources[index].getAttribute("data-doc-source") === id) {
        source = sources[index];
        break;
      }
    }
    if (!source) return;
    copyText(
      source.textContent || "",
      function () {
        toast("Copied");
      },
      function () {
        toast("Copy failed. Select the text and copy it by hand.");
      },
    );
  });

  // A filter select with `data-autosubmit` applies as soon as it changes.
  document.addEventListener("change", function (ev) {
    const select =
      ev.target && ev.target.closest
        ? ev.target.closest("select[data-autosubmit]")
        : null;
    if (select && select.form) select.form.submit();
  });

  document.addEventListener("click", function (ev) {
    const btn =
      ev.target && ev.target.closest
        ? ev.target.closest("[data-cancel], [data-post]")
        : null;
    if (!btn) return;
    ev.preventDefault();
    if (btn.hasAttribute("data-cancel")) {
      postAndGo(
        "/api/jobs/" + btn.getAttribute("data-cancel") + "/cancel",
        {},
        "/activity",
        btn,
      );
      return;
    }
    const question = btn.getAttribute("data-confirm");
    if (question && !confirm(question)) return;
    const body = btn.getAttribute("data-body");
    // `data-next="here"` reloads the page the button is on, so a filtered
    // list keeps its filter after a Retry or a Dismiss.
    const next = btn.getAttribute("data-next");
    postAndGo(
      btn.getAttribute("data-post"),
      body ? JSON.parse(body) : {},
      next === "here" ? location.href : next || "/activity",
      btn,
    );
  });

  // Reads `activity-root` at call time, so it has to wait for the body even
  // though this file itself is already parsed.
  startLogPanels();
  if (!document.getElementById("activity-root")) return;
  const jobPanel = document.querySelector("[data-log]");
  if (jobPanel) {
    if (jobPanel.getAttribute("data-live") !== "1") return;
    const progress = document.querySelector("[data-job-progress]");
    if (!progress) return;
    const refreshError = document.querySelector("[data-job-refresh-error]");
    let refreshing = false;
    const refreshJob = async function () {
      if (document.hidden || refreshing) return;
      refreshing = true;
      try {
        const res = await fetch(location.pathname + location.search, {
          headers: { accept: "text/html" },
          cache: "no-store",
        });
        if (!res.ok) throw new Error("refresh failed");
        const doc = new DOMParser().parseFromString(
          await res.text(),
          "text/html",
        );
        const next = doc.querySelector("[data-job-progress]");
        // A finished job renders its result page, which has no progress
        // block: load it rather than keep the running stages and Stop.
        if (!next) {
          location.reload();
          return;
        }
        progress.innerHTML = next.innerHTML;
        if (refreshError) {
          refreshError.textContent = "";
          refreshError.hidden = true;
        }
      } catch {
        if (refreshError) {
          refreshError.textContent =
            "Connection lost. Could not refresh this job. Reconnecting...";
          refreshError.hidden = false;
        }
      } finally {
        refreshing = false;
      }
    };
    setInterval(refreshJob, 2000);
    return;
  }
  // The list polls a small stamp, "the newest change", and fetches the page
  // only when it moved. It also waits while someone is choosing rows or
  // typing in a field of the list, so a refresh never drops their work.
  setInterval(async function () {
    if (document.hidden) return;
    if (document.querySelector("[data-async].busy")) return;
    const root = document.getElementById("activity-root");
    if (!root) return;
    if (root.querySelector("input[data-select]:checked")) return;
    const active = document.activeElement;
    if (
      active &&
      root.contains(active) &&
      /^(INPUT|SELECT|TEXTAREA)$/.test(active.tagName)
    ) {
      return;
    }
    try {
      const stampRes = await fetch("/api/activity/stamp", {
        headers: { "x-requested-with": "co-maintainer" },
        cache: "no-store",
      });
      if (!stampRes.ok) return;
      const stamp = (await stampRes.json()).stamp;
      if (stamp === root.getAttribute("data-stamp")) return;
      const res = await fetch(location.pathname + location.search, {
        headers: { accept: "text/html" },
        cache: "no-store",
      });
      if (!res.ok) return;
      const doc = new DOMParser().parseFromString(
        await res.text(),
        "text/html",
      );
      const next = doc.getElementById("activity-root");
      if (!next) return;
      if (next.innerHTML === root.innerHTML) {
        root.setAttribute("data-stamp", next.getAttribute("data-stamp") || "");
        return;
      }
      root.replaceWith(next);
    } catch {
      // a failed poll just waits for the next tick
    }
  }, 5000);
});
