import { errorResponse } from "../errors.ts";

/**
 * Reads the whole body as text, stopping as soon as it passes `maxBytes`.
 * Returns undefined when the body is too large.
 */
async function readCapped(
  request: Request,
  maxBytes: number,
): Promise<string | undefined> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return undefined;
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readJsonObject(
  request: Request,
  options: { maxBytes?: number } = {},
): Promise<Record<string, unknown> | Response> {
  let value: unknown;
  try {
    if (options.maxBytes === undefined) {
      value = await request.json();
    } else {
      const text = await readCapped(request, options.maxBytes);
      if (text === undefined) {
        return errorResponse(413, "too_large", "That request is too large.");
      }
      value = JSON.parse(text);
    }
  } catch {
    return errorResponse(400, "bad_request", "expected a JSON body");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return errorResponse(400, "bad_request", "expected a JSON object");
  }
  return value as Record<string, unknown>;
}
