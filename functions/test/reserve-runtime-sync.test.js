"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const plans = require("../lib/reservePlans");
const {
  syncReservePlans,
  syncReservePlansIfNeeded,
} = require("../lib/reserveRuntime");

const DAY_ONE = new Date("2026-10-23T10:00:00+08:00");
const DAY_TWO = new Date("2026-10-24T10:00:00+08:00");
const DAY_FIVE = new Date("2026-10-27T10:00:00+08:00");
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

function state(overrides = {}) {
  return {
    guildMembers: Array.from({length: 24}, (_, index) => `M${index + 1}`),
    presidentName: "P",
    cabin4ExcludedMembers: [],
    roleWeekdayRestrictions: {},
    reserveQueue: ["M1", "M2", "M3", "M4", "M5"],
    reservePool: [],
    reserveUsedPool: [],
    reserveUses: [],
    history: [],
    ...overrides,
  };
}

function snapshot(value) {
  return {
    val: () => clone(value),
    child: key => snapshot(value && value[key]),
  };
}

class MainRef {
  constructor(current, {cold = false, failTransactions = 0, beforeRetry = null} = {}) {
    this.current = clone(current);
    this.cold = cold;
    this.failTransactions = failTransactions;
    this.beforeRetry = beforeRetry;
    this.markerReads = 0;
    this.transactions = 0;
    this.transactionAttempts = 0;
  }

  child(key) {
    assert.equal(key, plans.SYNC_MARKER_KEY);
    return {
      get: async () => {
        this.markerReads += 1;
        return snapshot(this.current && this.current[key]);
      },
    };
  }

  async transaction(update) {
    this.transactions += 1;
    if (this.failTransactions > 0) {
      this.failTransactions -= 1;
      throw new Error("simulated transaction failure");
    }
    if (this.cold) {
      this.transactionAttempts += 1;
      assert.equal(update(null), null);
      this.cold = false;
    }
    this.transactionAttempts += 1;
    let base = clone(this.current);
    let next = update(base);
    if (this.beforeRetry) {
      this.current = this.beforeRetry(clone(this.current));
      this.beforeRetry = null;
      this.transactionAttempts += 1;
      base = clone(this.current);
      next = update(base);
    }
    if (next !== undefined) this.current = clone(next);
    return {committed: next !== undefined, snapshot: snapshot(this.current)};
  }
}

function ensureLocally(current, now = DAY_ONE, pick = max => max - 1) {
  const next = clone(current);
  plans.ensure(next, {now, pick});
  return next;
}

test("current minute tick reads only the small marker and never transacts main", async () => {
  const ref = new MainRef(ensureLocally(state()));
  const outcome = await syncReservePlansIfNeeded(ref, DAY_ONE);
  assert.equal(outcome.status, "current");
  assert.equal(ref.markerReads, 1);
  assert.equal(ref.transactions, 0);
});

test("Taipei date rollover makes the marker stale and performs one full reconciliation", async () => {
  const ref = new MainRef(ensureLocally(state()));
  const outcome = await syncReservePlansIfNeeded(ref, DAY_TWO);
  assert.equal(outcome.status, "synced");
  assert.equal(ref.transactions, 1);
  assert.equal(ref.current.reservePlanDate, "2026-10-24");
  assert.equal(ref.current.tomorrowReserveDate, "2026-10-25");
  assert.equal(plans.isSyncMarkerCurrent(ref.current.reserveSyncMarker, DAY_TWO), true);
});

test("several missed days recover directly to the current Taipei day", async () => {
  const ref = new MainRef(ensureLocally(state()));
  await syncReservePlansIfNeeded(ref, DAY_FIVE);
  assert.equal(ref.current.reservePlanDate, "2026-10-27");
  assert.equal(ref.current.tomorrowReserveDate, "2026-10-28");
  assert.equal(plans.isSyncMarkerCurrent(ref.current.reserveSyncMarker, DAY_FIVE), true);
});

test("reserve eligibility settings are reconciled by the formal frontend ensure contract", async () => {
  let current = ensureLocally(state({
    history: [{id: "tomorrow", date: "2026-10-24", captain: "M20", guardian: "M21",
      cabin4: ["M1", "M2", "M3", "M4", "M5"]}],
  }));
  current.cabin4ExcludedMembers = [current.tomorrowReserveQueue[0]];
  current = ensureLocally(current);
  assert.equal(current.tomorrowReserveQueue.includes(current.cabin4ExcludedMembers[0]), false);
  const ref = new MainRef(current);
  const outcome = await syncReservePlansIfNeeded(ref, DAY_ONE);
  assert.equal(outcome.status, "current");
  assert.equal(ref.transactions, 0);
});

test("weekday eligibility changes are reconciled before a current marker is persisted", async () => {
  let current = ensureLocally(state({
    history: [{id: "tomorrow", date: "2026-10-24", captain: "M20", guardian: "M21",
      cabin4: ["M10", "M11", "M12", "M13", "M14"]}],
  }));
  const removed = current.tomorrowReserveQueue[0];
  current.roleWeekdayRestrictions = {
    saturday: {memberId: removed, roles: ["cabin4"], blockedWeekdays: [6]},
  };
  current = ensureLocally(current);
  assert.equal(current.tomorrowReserveQueue.includes(removed), false);
  const ref = new MainRef(current);
  assert.equal((await syncReservePlansIfNeeded(ref, DAY_ONE)).status, "current");
  assert.equal(ref.transactions, 0);
});

test("member additions, removals, and changes stay synchronized before root set", async () => {
  let current = ensureLocally(state());
  current.guildMembers.push("M25");
  current = ensureLocally(current);
  assert.equal(current.reservePool.includes("M25"), true);

  current.guildMembers = current.guildMembers.filter(member => member !== "M1");
  current = ensureLocally(current);
  assert.equal(current.reserveQueue.includes("M1"), false);
  assert.equal(current.reservePool.includes("M1"), false);

  current.cabin4ExcludedMembers = ["M2"];
  current = ensureLocally(current);
  assert.equal(current.reserveQueue.includes("M2"), false);
  const ref = new MainRef(current);
  assert.equal((await syncReservePlansIfNeeded(ref, DAY_ONE)).status, "current");
  assert.equal(ref.transactions, 0);
});

test("manual queue edits and reserve actions retain a current completion marker", () => {
  const current = ensureLocally(state({
    history: [{id: "today", date: "2026-10-23", captain: "M20", guardian: "M21",
      cabin4: ["M10", "M11", "M12", "M13", "M14"]}],
  }));
  current.reserveQueue = current.reserveQueue.slice(1);
  plans.ensure(current, {now: DAY_ONE, pick: max => max - 1});
  plans.consume(current, {now: DAY_ONE, expected: current.reserveQueue[0], pick: max => max - 1});
  assert.equal(plans.isSyncMarkerCurrent(current.reserveSyncMarker, DAY_ONE), true);
  assert.equal(current.reserveUses.length, 1);
});

test("cold Admin SDK cache still retries with authoritative server data", async () => {
  const ref = new MainRef(state(), {cold: true});
  await syncReservePlansIfNeeded(ref, DAY_ONE);
  assert.equal(ref.transactionAttempts, 2);
  assert.equal(plans.isSyncMarkerCurrent(ref.current.reserveSyncMarker, DAY_ONE), true);
});

test("transaction retry reconciles the newest concurrently written member state", async () => {
  const ref = new MainRef(state(), {
    beforeRetry: latest => ({...latest, guildMembers: [...latest.guildMembers, "M25"]}),
  });
  await syncReservePlansIfNeeded(ref, DAY_ONE);
  assert.equal(ref.transactionAttempts, 2);
  assert.equal(ref.current.reservePool.includes("M25"), true);
  assert.equal(plans.isSyncMarkerCurrent(ref.current.reserveSyncMarker, DAY_ONE), true);
});

test("two instances that both observe a stale marker remain idempotent", async () => {
  const shared = {current: ensureLocally(state())};
  const staleMarker = clone(shared.current.reserveSyncMarker);
  const makeRef = () => ({
    child: () => ({get: async () => snapshot(staleMarker)}),
    transaction: async update => {
      const next = update(clone(shared.current));
      if (next !== undefined) shared.current = clone(next);
      return {committed: next !== undefined, snapshot: snapshot(shared.current)};
    },
  });
  const outcomes = await Promise.all([
    syncReservePlansIfNeeded(makeRef(), DAY_TWO),
    syncReservePlansIfNeeded(makeRef(), DAY_TWO),
  ]);
  assert.deepEqual(outcomes.map(result => result.status).sort(), ["current-after-race", "synced"]);
  assert.equal(plans.isSyncMarkerCurrent(shared.current.reserveSyncMarker, DAY_TWO), true);
});

test("failed synchronization leaves the marker stale and the next minute retries", async () => {
  const ref = new MainRef(ensureLocally(state()), {failTransactions: 1});
  await assert.rejects(syncReservePlansIfNeeded(ref, DAY_TWO), /simulated transaction failure/u);
  assert.equal(plans.isSyncMarkerCurrent(ref.current.reserveSyncMarker, DAY_TWO), false);
  const retry = await syncReservePlansIfNeeded(ref, DAY_TWO);
  assert.equal(retry.status, "synced");
  assert.equal(ref.transactions, 2);
});

test("legacy data without a marker safely falls back to the full transaction", async () => {
  const ref = new MainRef(state({reservePlanDate: "2026-10-23"}));
  const outcome = await syncReservePlansIfNeeded(ref, DAY_ONE);
  assert.equal(outcome.status, "synced");
  assert.equal(ref.transactions, 1);
  assert.equal(plans.isSyncMarkerCurrent(ref.current.reserveSyncMarker, DAY_ONE), true);
});

test("server runs ensure; frontend cannot overwrite independent reserve coordination", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "..", "index.html"), "utf8");
  const saveCloud = html.match(/async function saveCloud\b[\s\S]*?\n    \}/u);
  assert.ok(saveCloud);
  assert.match(html, /reserveSyncMarker:\s*null/u);
  assert.match(saveCloud[0], /callLineAdminFunction\("manageWebsite"/u);
  assert.doesNotMatch(html,/dbRef\.(set|update|transaction|remove|push)\(/u);
  const server = fs.readFileSync(require.resolve("../lib/website"),"utf8");
  assert.match(server,/plans.ensure\(main,/u);
  assert.match(server,/authority.plan\(live,/u);
});

test("full synchronization keeps the original cold-cache transaction behavior", async () => {
  const ref = new MainRef(state(), {cold: true});
  await syncReservePlans(ref, DAY_ONE);
  assert.equal(ref.transactionAttempts, 2);
  assert.equal(ref.current.reservePlanDate, "2026-10-23");
});
