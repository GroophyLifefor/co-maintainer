import { readJsonObject } from "./json_body.ts";
import { test } from "node:test";

test("readJsonObject rejects null JSON body", async () => {
  const request = new Request("http://localhost/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "null",
  });
  const result = await readJsonObject(request);
  if (!(result instanceof Response) || result.status !== 400) {
    throw new Error(`expected 400, got ${result}`);
  }
});

test("readJsonObject with a cap rejects a body that grows past it", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const chunk = new TextEncoder().encode("x".repeat(1024));
      for (let i = 0; i < 8; i += 1) controller.enqueue(chunk);
      controller.close();
    },
  });
  const request = new Request("http://localhost/", {
    method: "POST",
    body,
    duplex: "half",
  } as RequestInit);
  const result = await readJsonObject(request, { maxBytes: 2048 });
  if (!(result instanceof Response) || result.status !== 413) {
    throw new Error(`expected 413, got ${result}`);
  }
});

test("readJsonObject with a cap reads a body inside it", async () => {
  const request = new Request("http://localhost/", {
    method: "POST",
    body: JSON.stringify({ text: "ok" }),
  });
  const result = await readJsonObject(request, { maxBytes: 2048 });
  if (result instanceof Response || result.text !== "ok") {
    throw new Error("expected the parsed object");
  }
});
