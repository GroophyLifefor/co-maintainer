/** Bounded request body read (bytes, streaming). */

export type BoundedBytesResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: "too_large" };

export type BoundedBodyResult =
  | { ok: true; text: string }
  | { ok: false; reason: "too_large" | "empty" };

/** Reads the raw body, streaming, and refuses once more than `maxBytes` have
 * arrived, this holds with no Content-Length (chunked) too. The caller gets
 * the exact bytes, which the webhook HMAC needs. A `Response` reads the same
 * way, so a client can bound what a server sends back. */
export async function readBoundedBytes(
  request: Pick<Request, "headers" | "body">,
  maxBytes: number,
): Promise<BoundedBytesResult> {
  const lengthHeader = request.headers.get("content-length");
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, reason: "too_large" };
    }
  }

  const stream = request.body;
  if (!stream) return { ok: true, bytes: new Uint8Array(0) };

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return { ok: true, bytes: merged };
}

export async function readBoundedUtf8(
  request: Request,
  maxBytes: number,
): Promise<BoundedBodyResult> {
  const body = await readBoundedBytes(request, maxBytes);
  if (!body.ok) return { ok: false, reason: "too_large" };
  if (body.bytes.length === 0) return { ok: true, text: "" };
  return { ok: true, text: new TextDecoder().decode(body.bytes) };
}

export async function readBoundedJson(
  request: Request,
  maxBytes: number,
): Promise<
  | { ok: true; value: unknown }
  | { ok: false; status: number; code: string; message: string }
> {
  const body = await readBoundedUtf8(request, maxBytes);
  if (!body.ok) {
    return {
      ok: false,
      status: 413,
      code: "payload_too_large",
      message: "request body too large",
    };
  }
  if (!body.text.trim()) {
    return {
      ok: false,
      status: 400,
      code: "bad_request",
      message: "expected a JSON body",
    };
  }
  try {
    return { ok: true, value: JSON.parse(body.text) };
  } catch {
    return {
      ok: false,
      status: 400,
      code: "bad_request",
      message: "expected a JSON body",
    };
  }
}
