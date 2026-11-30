/** Seat counting and the usage report.
 *
 * Enterprise edition code, not wired into the product yet. A seat is a person
 * who is a member of the org or the repo (GitHub `author_association` OWNER,
 * MEMBER or COLLABORATOR) and, inside the counting period, either wrote a PR
 * that got a review or wrote a reply in a review thread. Bots are not seats.
 *
 * The events are kept in a chain: each one carries the hash of the one before
 * it, so an edited or removed event shows when the chain is read back. The
 * usage report holds counts and a hash per person, not names. */
import { createHash } from "node:crypto";
import { parseUtc } from "./format.ts";

export type SeatEventKind = "pr_reviewed" | "thread_reply";

export type SeatEvent = {
  n: number;
  /** UTC, `YYYY-MM-DDTHH:MM:SSZ`. */
  at: string;
  login: string;
  /** GitHub author_association, upper case. */
  association: string;
  /** True for a bot account (Dependabot, Renovate, automation). */
  bot: boolean;
  kind: SeatEventKind;
  repo: string;
  prev: string;
};

export type NewSeatEvent = Omit<SeatEvent, "n" | "prev">;

export const CHAIN_START = "0".repeat(64);
export const DEFAULT_PERIOD_DAYS = 90;
const MEMBER_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"];
const DAY_MS = 86_400_000;
/** The most events and bytes a log read back may hold. */
export const MAX_LOG_EVENTS = 1_000_000;
const MAX_LOG_BYTES = 200_000_000;
/** The latest time a JavaScript Date can hold. */
const MAX_DATE_MS = 8_640_000_000_000_000;
/** A counting period of a hundred years is already no period at all. */
const MAX_PERIOD_DAYS = 36_500;

const sha256 = (text: string): string =>
  createHash("sha256").update(text).digest("hex");

/** A bot by its flag or by the `[bot]` suffix GitHub puts on app logins. */
export function isBot(login: string, flag: boolean): boolean {
  return flag || /\[bot\]$/i.test(login);
}

/** The text of an event line, which is also what the next event hashes. */
export function eventLine(event: SeatEvent): string {
  return JSON.stringify(event);
}

/** The next event for a log given as its lines. */
export function nextEvent(lines: string[], input: NewSeatEvent): SeatEvent {
  if (parseUtc(input.at) === undefined) {
    throw new Error("at must be a UTC time like 2027-01-31T00:00:00Z");
  }
  const last = lines[lines.length - 1];
  return {
    n: lines.length + 1,
    at: input.at,
    login: input.login,
    association: input.association.toUpperCase(),
    bot: input.bot,
    kind: input.kind,
    repo: input.repo,
    prev: last === undefined ? CHAIN_START : sha256(last),
  };
}

/** Reads the log back and checks the chain. Throws with the line where it
 * breaks. Returns the events and the hash of the last line, which is the head
 * a usage report quotes.
 *
 * A chain only shows an edit that has an event after it. The last event has
 * none, so an edit or removal at the end passes unless the head is kept
 * somewhere else: pass it as `expectedHead` (the `chain_head` of the last
 * report, or the head stored when the last event was written). */
export function readChain(
  lines: string[],
  expectedHead?: string,
): {
  events: SeatEvent[];
  head: string;
} {
  // A log is bounded before any line is parsed.
  if (lines.length > MAX_LOG_EVENTS) {
    throw new Error(`the seat log holds more than ${MAX_LOG_EVENTS} events`);
  }
  let bytes = 0;
  for (const line of lines) {
    bytes += Buffer.byteLength(line);
    if (bytes > MAX_LOG_BYTES) throw new Error("the seat log is too large");
  }
  const events: SeatEvent[] = [];
  let prev = CHAIN_START;
  lines.forEach((line, index) => {
    let event: SeatEvent;
    try {
      event = JSON.parse(line) as SeatEvent;
    } catch {
      throw new Error(`seat log line ${index + 1} is not JSON`);
    }
    if (event.prev !== prev || event.n !== index + 1) {
      throw new Error(`seat log chain breaks at line ${index + 1}`);
    }
    prev = sha256(line);
    events.push(event);
  });
  if (expectedHead !== undefined && expectedHead !== prev) {
    throw new Error(
      "the seat log does not end where it did last time (an event was edited or removed at the end)",
    );
  }
  return { events, head: prev };
}

/** The logins that are seats at `now`, lower case, sorted. */
export function countSeats(
  events: SeatEvent[],
  now: number,
  periodDays = DEFAULT_PERIOD_DAYS,
): string[] {
  // NaN or an out of range number makes every date comparison false or true
  // for every event, which would count none or all of them.
  if (!Number.isFinite(now) || Math.abs(now) > MAX_DATE_MS) {
    throw new Error("now must be a real time");
  }
  if (
    !Number.isFinite(periodDays) ||
    periodDays <= 0 ||
    periodDays > MAX_PERIOD_DAYS
  ) {
    throw new Error(
      `the period must be a positive number of days, at most ${MAX_PERIOD_DAYS}`,
    );
  }
  const since = now - periodDays * DAY_MS;
  const seats = new Set<string>();
  for (const event of events) {
    const at = parseUtc(event.at);
    if (at === undefined || at < since || at > now) continue;
    if (isBot(event.login, event.bot)) continue;
    if (!MEMBER_ASSOCIATIONS.includes(event.association)) continue;
    seats.add(event.login.toLowerCase());
  }
  return [...seats].sort();
}

export type UsageReport = {
  v: 1;
  generated_at: string;
  period_days: number;
  period_from: string;
  seats: number;
  /** SHA-256 of each seat's lower case login, sorted: counts can be checked
   * without sending names. */
  seat_hashes: string[];
  events: number;
  /** Hash of the last event line: ties the report to the log it came from. */
  chain_head: string;
};

const isoSecond = (ms: number): string =>
  new Date(ms).toISOString().slice(0, 19) + "Z";

/** The usage report for a log given as its lines. Throws when the chain does
 * not hold, so a report is never made from a log that was changed. */
export function usageReport(
  lines: string[],
  now: number,
  periodDays = DEFAULT_PERIOD_DAYS,
  expectedHead?: string,
): UsageReport {
  // The last event commits to nothing after it, so a report is only made for
  // a log that holds events against the head kept outside the log.
  if (lines.length > 0 && expectedHead === undefined) {
    throw new Error(
      "a usage report needs the chain head kept from the last event or report",
    );
  }
  const { events, head } = readChain(lines, expectedHead);
  const seats = countSeats(events, now, periodDays);
  return {
    v: 1,
    generated_at: isoSecond(now),
    period_days: periodDays,
    period_from: isoSecond(now - periodDays * DAY_MS),
    seats: seats.length,
    seat_hashes: seats.map(sha256),
    events: events.length,
    chain_head: head,
  };
}
