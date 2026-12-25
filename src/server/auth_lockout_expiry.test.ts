/** A failure entry whose window has passed and that is not locked is removed by
 * the next failure from any address. The list is private, so each test sets the
 * clock back afterwards: an entry that was kept is inside its window or its
 * lock again, a removed one is not. */
import { test } from "node:test";
import { isLockedOut, recordAuthFailure } from "./auth.ts";

const MINUTE = 60 * 1000;

function fail(address: string, times: number): void {
  for (let i = 0; i < times; i++) recordAuthFailure(address);
}

test("a single failure older than the window is gone after another address fails", (t) => {
  const start = Date.UTC(2030, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  fail("192.0.2.1", 1);
  t.mock.timers.setTime(start + 10 * MINUTE + 1);
  fail("192.0.2.2", 1);
  t.mock.timers.setTime(start + 1);
  fail("192.0.2.1", 4);
  if (isLockedOut("192.0.2.1")) {
    throw new Error("the expired entry was still in the list");
  }
});

test("an older locked entry stays while a later expired one is removed", (t) => {
  const start = Date.UTC(2031, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  fail("198.51.100.1", 1);
  t.mock.timers.setTime(start + MINUTE);
  fail("198.51.100.2", 1);
  t.mock.timers.setTime(start + 9 * MINUTE);
  fail("198.51.100.1", 4);
  t.mock.timers.setTime(start + 12 * MINUTE);
  fail("198.51.100.3", 1);
  if (!isLockedOut("198.51.100.1")) {
    throw new Error("a locked entry was removed because its window had passed");
  }
  t.mock.timers.setTime(start + MINUTE + 1);
  fail("198.51.100.2", 4);
  if (isLockedOut("198.51.100.2")) {
    throw new Error("the expired entry was still in the list");
  }
});
