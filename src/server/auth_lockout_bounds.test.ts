/** The login failure list holds at most 10,000 entries, drops the oldest first
 * and never drops a lock early. The list is private, so these read it through
 * what a visitor sees: an address the list has dropped starts counting again.
 *
 * Not covered: a list that holds nothing but locked entries. */
import { test } from "node:test";
import { isLockedOut, recordAuthFailure } from "./auth.ts";

const CAP = 10_000;
const MINUTE = 60 * 1000;

let used = 0;
/** An address no earlier call has returned. */
function freshAddress(): string {
  used++;
  return `10.${(used >> 16) & 255}.${(used >> 8) & 255}.${used & 255}`;
}

function fail(address: string, times: number): void {
  for (let i = 0; i < times; i++) recordAuthFailure(address);
}

function failFromOthers(count: number): void {
  for (let i = 0; i < count; i++) recordAuthFailure(freshAddress());
}

test("a list of exactly 10,000 addresses still holds the oldest one", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2030, 0, 1) });
  const oldest = freshAddress();
  fail(oldest, 4);
  failFromOthers(CAP - 1);
  fail(oldest, 1);
  if (!isLockedOut(oldest)) {
    throw new Error("an entry was dropped before the list was over 10,000");
  }
});

test("the 10,001st address pushes the oldest entry out", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2031, 0, 1) });
  const oldest = freshAddress();
  fail(oldest, 4);
  failFromOthers(CAP);
  fail(oldest, 1);
  if (isLockedOut(oldest)) {
    throw new Error("the list kept more than 10,000 entries");
  }
});

test("a lock survives 10,000 other addresses and ends on time", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2032, 0, 1) });
  const locked = freshAddress();
  fail(locked, 5);
  failFromOthers(CAP);
  if (!isLockedOut(locked)) {
    throw new Error("a full list dropped a locked address");
  }
  t.mock.timers.tick(10 * MINUTE - 1);
  failFromOthers(CAP);
  if (!isLockedOut(locked)) {
    throw new Error("the lock ended early");
  }
  t.mock.timers.tick(1);
  if (isLockedOut(locked)) {
    throw new Error("the lock outlived its ten minutes");
  }
});
