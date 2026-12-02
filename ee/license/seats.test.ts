import assert from "node:assert/strict";
import test from "node:test";
import {
  countSeats,
  MAX_LOG_EVENTS,
  nextEvent,
  readChain,
  usageReport,
  eventLine,
  type NewSeatEvent,
} from "./seats.ts";

const NOW = Date.parse("2027-03-01T00:00:00Z");
const ev = (
  login: string,
  at: string,
  extra: Partial<NewSeatEvent> = {},
): NewSeatEvent => ({
  at,
  login,
  association: "MEMBER",
  bot: false,
  kind: "pr_reviewed",
  repo: "acme/app",
  ...extra,
});

function build(inputs: NewSeatEvent[]): string[] {
  const lines: string[] = [];
  for (const input of inputs) lines.push(eventLine(nextEvent(lines, input)));
  return lines;
}

const sample = [
  ev("Ann", "2027-02-20T10:00:00Z"),
  ev("ann", "2027-02-21T10:00:00Z", { kind: "thread_reply" }),
  ev("bob", "2027-01-05T10:00:00Z", { association: "collaborator" }),
  ev("old", "2026-10-01T10:00:00Z"),
  ev("outsider", "2027-02-10T10:00:00Z", { association: "NONE" }),
  ev("dependabot[bot]", "2027-02-10T10:00:00Z", { association: "NONE" }),
  ev("renovate", "2027-02-10T10:00:00Z", { bot: true }),
  ev("future", "2027-04-01T10:00:00Z"),
];

test("seats match a count by hand: members and collaborators active in the period, once each", () => {
  const { events } = readChain(build(sample));
  // ann (twice, one seat), bob. old is outside 90 days, outsider is not a
  // member, both bots are skipped, future is after now.
  assert.deepEqual(countSeats(events, NOW), ["ann", "bob"]);
  // A shorter period drops bob (5 Jan is 55 days before 1 Mar).
  assert.deepEqual(countSeats(events, NOW, 30), ["ann"]);
});

test("an edited, removed or reordered event breaks the chain at that line", () => {
  const lines = build(sample);
  const edited = [...lines];
  edited[2] = edited[2]!.replace('"bob"', '"zed"');
  assert.throws(() => readChain(edited), /breaks at line 4/);
  const removed = lines.filter((_, i) => i !== 1);
  assert.throws(() => readChain(removed), /breaks at line 2/);
  const swapped = [...lines];
  [swapped[0], swapped[1]] = [swapped[1]!, swapped[0]!];
  assert.throws(() => readChain(swapped), /breaks at line 1/);
});

test("an edit or removal at the end shows only against the head kept elsewhere", () => {
  const lines = build(sample);
  const head = readChain(lines).head;
  const tailEdited = [...lines];
  tailEdited[lines.length - 1] = tailEdited[lines.length - 1]!.replace(
    '"future"',
    '"zed"',
  );
  const tailRemoved = lines.slice(0, -1);
  // Without the head both read back fine, which is why the head is kept.
  assert.equal(readChain(tailEdited).events.length, lines.length);
  assert.equal(readChain(tailRemoved).events.length, lines.length - 1);
  assert.throws(() => readChain(tailEdited, head), /does not end where/);
  assert.throws(() => readChain(tailRemoved, head), /does not end where/);
  assert.throws(
    () => usageReport(tailEdited, NOW, 90, head),
    /does not end where/,
  );
  assert.equal(readChain(lines, head).events.length, lines.length);
});

test("the usage report quotes the count, hashes and chain head, and refuses a broken log", () => {
  const lines = build(sample);
  const kept = readChain(lines).head;
  assert.throws(() => usageReport(lines, NOW), /needs the chain head/);
  const report = usageReport(lines, NOW, 90, kept);
  assert.equal(report.seats, 2);
  assert.equal(report.seat_hashes.length, 2);
  assert.equal(report.events, sample.length);
  assert.equal(report.period_days, 90);
  assert.equal(JSON.stringify(report).includes("ann"), false);
  assert.equal(report.chain_head, readChain(lines).head);
  const broken = [...lines];
  broken[0] = broken[0]!.replace('"Ann"', '"Eve"');
  assert.throws(() => usageReport(broken, NOW, 90, kept), /breaks at line 2/);
});

test("a time or period that is not a real number is refused, never counted as everything", () => {
  const { events } = readChain(build(sample));
  assert.throws(() => countSeats(events, Number.NaN), /real time/);
  assert.throws(() => countSeats(events, NOW, Number.NaN), /positive number/);
  assert.throws(() => countSeats(events, NOW, 0), /positive number/);
  assert.throws(() => countSeats(events, Number.MAX_VALUE), /real time/);
  assert.throws(() => countSeats(events, NOW, 1e300), /positive number/);
  assert.throws(() => countSeats(events, NOW, 36_501), /positive number/);
  const keptHead = readChain(build(sample)).head;
  assert.throws(
    () => usageReport(build(sample), Number.NaN, 90, keptHead),
    /real time/,
  );
});

test("a log over the event limit is refused before any line is parsed", () => {
  const huge = Array.from({ length: MAX_LOG_EVENTS + 1 }, () => "not json");
  assert.throws(() => readChain(huge), /more than/);
});

test("the log byte limit counts bytes, not characters", () => {
  const wide = "é".repeat(150_000_000);
  assert.ok(wide.length < 200_000_000 && Buffer.byteLength(wide) > 200_000_000);
  assert.throws(() => readChain([wide]), /too large/);
});

test("a time that is not UTC is refused when an event is written", () => {
  assert.throws(() => nextEvent([], ev("ann", "yesterday")), /UTC time/);
});
