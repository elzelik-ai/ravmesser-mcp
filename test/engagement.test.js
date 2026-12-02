import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeStamp, summarizeEngagement } from "../src/engagement.js";

const sub = (over) => ({ active: 1, inactive: 0, pending: 0, unsubscribed: 0, blocked: 0, last_open: null, ...over });

test("normalizeStamp accepts date, minutes and ISO forms", () => {
  assert.equal(normalizeStamp("2026-11-15"), "2026-11-15 00:00:00");
  assert.equal(normalizeStamp("2026-11-15 21:22"), "2026-11-15 21:22:00");
  assert.equal(normalizeStamp("2026-11-15T21:22:05Z"), "2026-11-15 21:22:05");
  assert.throws(() => normalizeStamp("15/11/2026"), /Bad date/);
});

test("summarizeEngagement counts statuses, opens since a send time and months", () => {
  const rows = [
    sub({ last_open: "2026-11-16 08:00:00" }),
    sub({ last_open: "2026-11-14 08:00:00" }),
    sub({ last_open: "2026-10-01 10:00:00" }),
    sub({ last_open: "2026-11-20 10:00:00", unsubscribed: 1 }),
    sub({ last_open: "2026-11-21 10:00:00", blocked: 1 }),
    sub({ last_open: "0000-00-00 00:00:00" }),
    sub({ active: 0, inactive: 1 }),
    sub({ pending: 1 }),
  ];
  const r = summarizeEngagement(rows, ["2026-11-15 21:22", "2026-11-17"]);
  assert.equal(r.total, 8);
  assert.equal(r.unsubscribed, 1);
  assert.equal(r.blocked, 1);
  assert.equal(r.inactive, 1);
  assert.equal(r.pending, 1);
  assert.equal(r.never_opened, 3);
  assert.equal(r.reachable, 4); // active, not unsubscribed, blocked, inactive or pending
  assert.deepEqual(r.opened_since["2026-11-15 21:22"], { all: 3, reachable: 1 });
  assert.deepEqual(r.opened_since["2026-11-17"], { all: 2, reachable: 0 });
  assert.deepEqual(r.last_open_by_month, { "2026-10": 1, "2026-11": 4 });
  assert.ok(!JSON.stringify(r).includes("@"), "no personal data in output");
});

test("empty list", () => {
  const r = summarizeEngagement([], ["2026-11-15"]);
  assert.equal(r.total, 0);
  assert.deepEqual(r.opened_since["2026-11-15"], { all: 0, reachable: 0 });
});
