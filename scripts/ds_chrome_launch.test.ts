import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The audits' helper is plain JavaScript. A URL that is not a literal keeps the type check out of it.
const helper = new URL("./ds/chrome-cdp.mjs", import.meta.url).href;
const { launch } = (await import(helper)) as {
  launch: (options?: {
    tag?: string;
    startMs?: number;
  }) => Promise<{ port: number; close: () => Promise<void> }>;
};

// The fakes are shebang scripts, which Windows cannot start.
const skip = process.platform === "win32";

/** Run `body` with CHROME_BIN set to a script holding `source`. */
async function withFakeChrome(source: string, body: () => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "fake-chrome-"));
  const bin = join(dir, "chrome");
  const before = process.env.CHROME_BIN;
  try {
    writeFileSync(bin, source);
    chmodSync(bin, 0o755);
    process.env.CHROME_BIN = bin;
    await body();
  } finally {
    if (before === undefined) delete process.env.CHROME_BIN;
    else process.env.CHROME_BIN = before;
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The folder named in the error of a failed start. */
const dirIn = (message: string) =>
  /DevToolsActivePort in (.+?)\)/.exec(message)?.[1] ?? "";

// Answers `/json` and the WebSocket handshake, and writes its port only after 15 seconds.
const SLOW_CHROME = `#!/usr/bin/env node
const fs = require("node:fs");
const http = require("node:http");
const { createHash } = require("node:crypto");
const dir = process.argv.find((a) => a.startsWith("--user-data-dir=")).slice(16);
const server = http.createServer((req, res) => {
  const url = "ws://127.0.0.1:" + server.address().port + "/page";
  res.end(JSON.stringify([{ type: "page", webSocketDebuggerUrl: url }]));
});
server.on("upgrade", (req, socket) => {
  const accept = createHash("sha1")
    .update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\n" +
    "Connection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
});
server.listen(0, "127.0.0.1", () => {
  setTimeout(() => {
    fs.writeFileSync(dir + "/DevToolsActivePort", server.address().port + "\\n/devtools");
  }, 15000);
});
`;

test(
  "launch waits for a Chrome that writes its port after 15 seconds",
  { skip },
  async () => {
    await withFakeChrome(SLOW_CHROME, async () => {
      const chrome = await launch({ tag: "slow" });
      assert.ok(chrome.port > 0);
      await chrome.close();
    });
  },
);

test(
  "launch fails fast with the exit code when Chrome exits before writing its port",
  { skip },
  async () => {
    await withFakeChrome("#!/bin/sh\nexit 1\n", async () => {
      const started = performance.now();
      await assert.rejects(launch({ tag: "exits" }), (error: Error) => {
        const dir = dirIn(error.message);
        assert.equal(
          error.message,
          `Chrome did not start (no DevToolsActivePort in ${dir}), exit code 1`,
        );
        assert.equal(existsSync(dir), false);
        return true;
      });
      assert.ok(performance.now() - started < 5000);
    });
  },
);

test(
  "launch gives up on a Chrome that never writes its port",
  { skip },
  async () => {
    await withFakeChrome("#!/bin/sh\nexec sleep 30\n", async () => {
      await assert.rejects(
        launch({ tag: "never", startMs: 500 }),
        (error: Error) => {
          const dir = dirIn(error.message);
          assert.equal(
            error.message,
            `Chrome did not start (no DevToolsActivePort in ${dir})`,
          );
          assert.equal(existsSync(dir), false);
          return true;
        },
      );
    });
  },
);
