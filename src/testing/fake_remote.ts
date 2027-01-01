/** A fake remote review server over real TLS.
 *
 * It speaks just enough of the remote protocol for `runRemoteReview` to get
 * from handshake to a result: `/api/remote/handshake`, `/api/remote/reviews`,
 * and `/api/remote/reviews/:id/sync`. It records every request's path, bearer
 * token and body so a test can prove which host and token the CLI actually
 * used. It is HTTPS, not HTTP, because the point of the test is that a
 * `https://` host with an inline token works end to end. */
import type { ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import { writeFileSync } from "node:fs";
import { TLS_CERT_PEM, TLS_KEY_PEM } from "./fixtures/tls_cert.ts";

export type FakeRemoteRequest = {
  path: string;
  authorization: string | undefined;
  body: unknown;
};

export type FakeRemote = {
  url: string;
  requests: FakeRemoteRequest[];
  close: () => Promise<void>;
};

export type FakeRemoteOptions = {
  /** Repository full name the handshake reports. */
  repo?: string;
  /** `sync` responses in order. The last one repeats if the client asks again. */
  sync?: unknown[];
  /** The guides `GET /api/remote/guides` answers with. */
  guides?: {
    repo?: { fullName?: string };
    guideBuiltAt?: string | null;
    guides?: unknown[];
  };
  /** Answers every request with this status and the server's error shape, so
   * the client's rejection handling can be exercised. */
  refuse?: number;
  /** Extra top-level fields merged into the handshake response, so a test can
   * add `features`/`byok`/`ai` without a real BYOK-capable server.
   * Omitting it keeps the response looking like a pre-BYOK 0.5.0 server. */
  handshake?: Record<string, unknown>;
  /** Refuses the handshake with this status and error. A missing `code` leaves
   * it out, the way a proxy or a very old server would. */
  handshakeRefusal?: { status: number; code?: string; message: string };
  /** Refuses the submit of a review with this status and error, the way a
   * server refuses a push for a repository without guides. */
  submitRefusal?: { status: number; code: string; message: string };
  /** Refuses every sync with this status and error. */
  syncRefusal?: { status: number; code: string; message: string };
};

const SYNC_DONE = {
  schemaVersion: 1,
  status: "done",
  logs: [],
  result: { findings: [], summary: {} },
  abort: null,
};

/** Writes the test certificate to a temp file and returns its path, for
 * `NODE_EXTRA_CA_CERTS`. The OS trust store does not know this CA. */
export async function writeCaCert(dir: string): Promise<string> {
  const path = `${dir}/cm-test-ca.pem`;
  writeFileSync(path, TLS_CERT_PEM);
  return path;
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

/** Answers in the server's error shape. */
function sendError(
  res: ServerResponse,
  status: number,
  error: { code?: string; message: string },
): void {
  send(res, status, { error: { ...error, requestId: "fake" } });
}

/** A body that is not JSON is recorded as text, an empty one as undefined. */
function parseBody(raw: string): unknown {
  try {
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return raw;
  }
}

function answerHandshake(
  res: ServerResponse,
  options: FakeRemoteOptions,
): void {
  const refusal = options.handshakeRefusal;
  if (refusal) {
    sendError(res, refusal.status, {
      ...(refusal.code ? { code: refusal.code } : {}),
      message: refusal.message,
    });
    return;
  }
  send(res, 200, {
    schemaVersion: 1,
    minClientSchema: 1,
    serverVersion: "0.5.0",
    repo: {
      fullName: options.repo ?? "owner/repo",
      defaultBranch: "main",
    },
    sync: { intervalSeconds: 1, timeoutSeconds: 10 },
    limits: { maxBodyBytes: 50 * 1024 * 1024 },
    ...options.handshake,
  });
}

function answerReviews(res: ServerResponse, options: FakeRemoteOptions): void {
  const refusal = options.submitRefusal;
  if (refusal) {
    sendError(res, refusal.status, {
      code: refusal.code,
      message: refusal.message,
    });
    return;
  }
  send(res, 202, { schemaVersion: 1, jobId: "job_1", reviewId: "rev_1" });
}

function answerGuides(res: ServerResponse, options: FakeRemoteOptions): void {
  send(res, 200, {
    schemaVersion: 1,
    repo: { fullName: options.repo ?? "owner/repo" },
    guideBuiltAt: null,
    guides: [],
    ...options.guides,
  });
}

/** Takes the next response off `syncQueue` and leaves the last one in it. */
function answerReviewSync(
  res: ServerResponse,
  options: FakeRemoteOptions,
  syncQueue: unknown[],
): void {
  const refusal = options.syncRefusal;
  if (refusal) {
    sendError(res, refusal.status, {
      code: refusal.code,
      message: refusal.message,
    });
    return;
  }
  const next = syncQueue.length > 1 ? syncQueue.shift() : syncQueue[0];
  send(res, 200, next);
}

function answerNotFound(res: ServerResponse): void {
  send(res, 404, { error: { code: "not_found", message: "no such path" } });
}

export async function startFakeRemote(
  options: FakeRemoteOptions = {},
): Promise<FakeRemote> {
  const requests: FakeRemoteRequest[] = [];
  const syncQueue = [...(options.sync ?? [SYNC_DONE])];
  const server: Server = createServer(
    { cert: TLS_CERT_PEM, key: TLS_KEY_PEM },
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const url = req.url ?? "";
        requests.push({
          path: url,
          authorization: req.headers.authorization,
          body: parseBody(Buffer.concat(chunks).toString("utf8")),
        });
        if (options.refuse !== undefined) {
          sendError(res, options.refuse, {
            code: "token_invalid",
            message: "invalid or missing token",
          });
        } else if (url === "/api/remote/handshake") {
          answerHandshake(res, options);
        } else if (url === "/api/remote/reviews") {
          answerReviews(res, options);
        } else if (url.startsWith("/api/remote/guides")) {
          answerGuides(res, options);
        } else if (/^\/api\/remote\/reviews\/[^/]+\/sync$/.test(url)) {
          answerReviewSync(res, options, syncQueue);
        } else {
          answerNotFound(res);
        }
      });
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `https://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Reads a request's bearer token without the header prefix, for assertions. */
export function bearerOf(request: FakeRemoteRequest): string | undefined {
  return request.authorization?.replace(/^Bearer /, "");
}
