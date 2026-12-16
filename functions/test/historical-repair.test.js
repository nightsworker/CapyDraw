"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {pendingGroupKey} = require("../lib/linePendingAnnouncements");
const {drawClaimKey,roleDigest} = require("../lib/drawLineDelivery");
const {options,repairOne,digest} = require("../scripts/repairDrawSettlement");

// Only the single-row transaction interface used here; concurrency is
// exercised separately by the loopback RTDB rehearsal.
function memoryDb(snapshot) {
  const value = {guildDraw:structuredClone(snapshot)};
  const writes = [];
  return {value,writes,ref(path) {
    const keys = path.split("/");
    const last = keys.pop();
    const parent = () => keys.reduce((obj,k) => obj?.[k],value);
    const get = () => ({val:() => structuredClone(parent()?.[last] ?? null)});
    return {get, orderByKey() { return this; }, limitToFirst(n) {
      assert.equal(n,513);
      return this;
    }, async transaction(fn) {
      const next = fn(get().val());
      if (next !== undefined) {
        writes.push(path);
        parent()[last] = structuredClone(next);
      }
      return {committed:next !== undefined,snapshot:get()};
    }};
  }};
}

const flags = ["--project","capydraw-7f7de","--bundle","offline"];
const approval = ["--approval","a".repeat(64)];
test("historical CLI defaults to dry-run, including with a scope or approval", () => {
  for (const extra of [[],["--record","one"],["--batch",...approval]]) {
    assert.ok(!options([...flags,...extra]).apply);
  }
});
test("historical CLI rejects wrong project, missing approval, malformed hash and ambiguous scopes", () => {
  assert.throws(() => options(["--project","wrong","--bundle","x","--apply","--batch",...approval]));
  for (const extra of [["--batch"],["--record","one"],approval,
    ["--batch","--approval","invalid"],["--record","one","--batch",...approval]]) {
    assert.throws(() => options([...flags,"--apply",...extra]));
  }
  assert.ok(options([...flags,"--apply","--record","one",...approval]).apply);
  assert.ok(options([...flags,"--apply","--batch",...approval]).batch);
});

const key = drawClaimKey("test");
const group = pendingGroupKey("mock");
function setup() {
  const sentAt = "2026-12-15T08:01:00.000Z";
  const record = {id:"test",date:"2026-12-16",captain:"A",reserves:["B"]};
  const claim = {recordId:"test",owner:"reply",status:"sending",attempt:2,leaseUntil:1};
  const item = {type:"draw",id:"p",runKey:"k",drawRecordId:"test",status:"sent",sentVia:"reply",sentAt};
  const entry = {recordId:"test",drawDate:record.date,group,pendingId:"p",sentAt,logTime:sentAt,
    roles:roleDigest(record),recordHash:digest(record),claimHash:digest(claim),
    pendingHash:digest(item),runHash:digest(null)};
  const snapshot = {main:{history:[record]},lineSettings:{defaultGroupId:"mock"},
    lineSchedules:{drawClaims:{[key]:claim}},linePendingAnnouncements:{[group]:{items:{p:item}}}};
  const db = memoryDb(snapshot);
  return {db,snapshot,entry,live:db.value.guildDraw,run:apply => repairOne(db,entry,snapshot,apply)};
}

test("historical dry-run is read-only, even without an apply argument", async () => {
  const c = setup();
  assert.equal(await c.run(),"eligible");
  assert.deepEqual(c.live,c.snapshot);
  assert.equal(c.db.writes.length,0);
});

test("a limited history page cannot prove uniqueness; abort before receipt creation", async () => {
  const c = setup();
  for (let i = 0; i < 512; i++) c.live.main.history.push({id:"extra" + i});
  await assert.rejects(c.run(true),/history-limit-exceeded/u);
  assert.equal(c.db.writes.length,0);
});

test("pruning the approved Tomorrow Run invalidates review even with a sent pending", async () => {
  const c = setup();
  const run = {status:"sent-via-reply",sentAt:c.entry.sentAt,targetDrawDate:c.entry.drawDate};
  c.entry.runHash = digest(run);
  c.live.lineSchedules.tomorrowRuns = {k:run};
  assert.equal(await c.run(false),"eligible");
  delete c.live.lineSchedules.tomorrowRuns.k;
  await assert.rejects(c.run(true),/run-changed/u);
  assert.equal(c.db.writes.length,0);
});

test("history shifted during CAS never writes the wrong slot; receipt alone can resume", async () => {
  const c = setup();
  const original = c.db.ref.bind(c.db);
  let shifted = false;
  c.db.ref = path => {
    const ref = original(path);
    const tx = ref.transaction.bind(ref);
    if (path.endsWith("history/0")) ref.transaction = fn => {
      shifted = true;
      c.live.main.history.unshift({id:"another"});
      return tx(fn);
    };
    return ref;
  };
  await assert.rejects(c.run(true),/cas-conflict-history/u);
  assert.equal(shifted,true);
  assert.equal(c.live.lineSchedules.drawClaims[key].status,"publication-pending");
  assert.deepEqual(c.live.main.history[0],{id:"another"});
  assert.equal(await c.run(),"recoverable");
  assert.equal(await c.run(true),"repaired");
  assert.equal(c.live.main.history[1].lineSendCount,1);
  assert.equal(c.live.main.history[1].lineSentAt,c.entry.sentAt);
  assert.equal(c.live.lineSchedules.drawClaims[key].receipt.source,"historical-reply-reconstruction-v1");
  c.db.writes.length = 0;
  assert.equal(await c.run(true),"already-settled");
  assert.equal(c.db.writes.length,0);
});

test("historical repairs refuse partial public edits and changed private receipts",async () => {
  const c = setup();
  await c.run(true);
  c.live.main.history[0].lineSendCount = 2;
  await assert.rejects(c.run(true),/history-changed/u);
  c.live.main.history = structuredClone(c.snapshot.main.history);
  c.live.lineSchedules.drawClaims[key].receipt.sentAt = "changed";
  await assert.rejects(c.run(true),/claim-or-publication-changed/u);
  assert.deepEqual(c.live.main.history,c.snapshot.main.history);
});

test("historical repair refuses second delivery or changed group, even for the same day",async () => {
  const c = setup();
  c.live.lineSettings.defaultGroupId = "other";
  await assert.rejects(c.run(true),/group-changed/u);
  c.live.lineSettings.defaultGroupId = "mock";
  const items = c.live.linePendingAnnouncements[group].items;
  items.p2 = {...items.p,id:"p2"};
  await assert.rejects(c.run(true),/ambiguous-or-foreign-delivery/u);
  assert.equal(c.db.writes.length,0);
});
