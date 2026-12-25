/** A fake OpenAI compatible model server for the serverless action's test.
 *
 *   node scripts/fake_model_server.ts --findings=blocking|none|unreadable \
 *     --port=<port> [--log=<file>]
 *
 * It answers every chat request the same way: one blocking finding on
 * `action-test-marker.txt`, no finding, or text that is not a review. `--log`
 * keeps each request body, to prove what the review sent. It uses only what
 * Node ships with, so a workflow can run this one file. */
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";

function option(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv
    .find((arg) => arg.startsWith(prefix))
    ?.slice(prefix.length);
}

const findings = option("findings");
const port = Number(option("port"));
const log = option("log");
if (!["blocking", "none", "unreadable"].includes(findings ?? "") || !port) {
  console.error(
    "usage: fake_model_server.ts --findings=blocking|none|unreadable --port=<port> [--log=<file>]",
  );
  process.exit(2);
}

const BLOCKING = {
  severity: "P1",
  blocking: true,
  path: "action-test-marker.txt",
  lineFrom: 1,
  lineTo: 1,
  title: "marker",
  body: "A blocking finding from the fake model.",
};

const content =
  findings === "unreadable"
    ? "I could not do that."
    : JSON.stringify({ findings: findings === "blocking" ? [BLOCKING] : [] });

const requests: unknown[] = [];

createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    if (body) requests.push(JSON.parse(body));
    if (log) writeFileSync(log, JSON.stringify(requests, null, 2));
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        id: "fake",
        model: "fake",
        choices: [
          { finish_reason: "stop", message: { role: "assistant", content } },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
    );
  });
}).listen(port, "127.0.0.1");
