"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {MemoryDb, clone} = require("../testSupportDb");
const runtime = require("../lib/sailingRuntime");
const {consumePendingAnnouncements} = require("../lib/linePendingRuntime");
const {pendingGroupRef} = require("../lib/linePendingAnnouncements");
const {drawClaimKey} = require("../lib/drawLineDelivery");
const {planDrawPublicationRecordBackfill} = require("../lib/drawPublicationBackfill");

const date = "2026-12-17";
const now = new Date("2026-12-16T16:00:00+08:00");
const snap = id => ({memberId:String(id), nameSnapshot:"M" + id});
const roster = [8,9,10,11,12].map(snap);
const ids = roster.map(x => x.memberId);
const record = {id:"d", date, memberIdentity:{captain:snap(1), guardian:snap(2),
  cabin4:[3,4,5,6,7].map(snap), reserves:[13,14].map(snap)}};

async function setup() {
  const settings = {privateReserve:true, defaultGroupId:"G", sailing:{enabled:true, startDate:date}};
  const db = new MemoryDb({guildDraw:{main:{history:[record]}, reserveAuthority:{live:{
    version:1, records:{[date]:record}, frozen:{[date]:ids}}}}});
  const root = db.value.guildDraw;
  const pending = pendingGroupRef(db,"G").child("items/p");
  await pending.set({id:"p", type:"draw", drawRecordId:"d", status:"pending",
    message:{type:"text", text:"mock"}, scheduledFor:now.toISOString()});
  const logs = [];
  const ctx = {db, root, settings, pending, logs, sends:0,
    day:() => root.sailingDays?.[date],
    claim:() => root.lineSchedules.drawClaims[drawClaimKey("d")],
    recover:() => runtime.recoverPublication(db, settings, "d", date, data => logs.push(data), now),
    run:(during, publish) => consumePendingAnnouncements({db, defaultGroupId:"G", now, clock:() => now,
      event:{type:"message", webhookEventId:"ev", replyToken:"mock", source:{type:"group", groupId:"G"}},
      logSettlement:data => logs.push(data),
      renderDraw:async (_, item) => ({...item, reserveSnapshot:{identity:roster, names:roster.map(x => x.nameSnapshot)}}),
      sailing:{publish:publish || (r => runtime.publish(db, settings, r, now))},
      sendReply:async () => {
        ctx.sends++;
        assert.equal(ctx.claim().status, "sending");
        assert.equal(ctx.day(), undefined);
        if (during) await during();
      }}),
  };
  return ctx;
}

test("Reply receipt and history and sent claim precede captain authorization", async () => {
  const c = await setup();
  const out = await c.run(null, r => {
    assert.equal(c.claim().status, "sent");
    assert.equal(c.root.main.history[0].lineSendCount, 1);
    assert.deepEqual(c.logs.map(x => x.stage), ["receipt","history","claim"]);
    return runtime.publish(c.db, c.settings, r, now);
  });
  assert.deepEqual(out.warnings, []);
  assert.equal(c.day().effective,"1");
  assert.deepEqual(c.day().reserves, ids);
  assert.deepEqual(c.pending.value().reserveSnapshot, c.claim().receipt.reserveSnapshot);
  assert.deepEqual(c.root.main.history[0].lineReserveIdentity, roster);
});

test("history shifted after HTTP 200: DB-only recovery authorizes only after settlement", async () => {
  const c = await setup();
  const result = await c.run(() => c.root.main.history.unshift({id:"other"}));
  assert.ok(result.warnings.includes("publication-failed"));
  assert.equal(c.claim().status,"publication-pending");
  assert.equal(c.day(),undefined);
  assert.equal(c.pending.value().status,"sent");
  assert.deepEqual(await c.recover(),{status:"created"});
  assert.equal(c.claim().status,"sent");
  assert.equal(c.day().effective,"1");
  assert.deepEqual(c.root.main.history[0],{id:"other"});
  assert.equal(c.root.main.history[1].lineSendCount,1);
  assert.equal(c.root.main.history[1].lineSentAt,now.toISOString());
  assert.equal(c.sends,1);
});

const outage = async () => { throw Error("simulated voyage outage"); };

test("historical receipt cannot authorize via scheduler, seed or normal DB-only recovery", async () => {
  const c = await setup();
  await c.run(null, outage);
  c.claim().receipt.source = "historical-reply-reconstruction-v1";
  delete c.claim().receipt.reserveSnapshot;
  const row = c.root.main.history[0];
  await runtime.publish(c.db,c.settings,row,now,{requireClaim:true});
  c.settings.sailing.seed = {date,recordId:row.id,index:0};
  await runtime.tick(c.db,c.settings,now);
  assert.equal(c.day(),undefined);
  // Simulate loss of public metadata; only the manifest path may restore it.
  c.root.main.history[0] = clone(record);
  const before = clone(c.root);
  await assert.rejects(c.recover(), /Historical repair manifest required/u);
  assert.deepEqual(c.root,before);
});

test("eligible voyage with a malformed published roster is traceable, not silently ignored", async () => {
  const c = await setup();
  delete c.root.main.history[0].memberIdentity.guardian.nameSnapshot;
  const result = await c.run();
  assert.equal(c.claim().status,"sent");
  assert.equal(c.day(),undefined);
  assert.deepEqual(result.warnings,["sailing-initialization-failed"]);
  assert.equal(c.logs.at(-1).recoveryRequired,true);
  assert.equal(c.logs.at(-1).drawRecordId,record.id);
});

test("restart with only persisted RTDB data recovers the voyage without LINE or a second publication", async () => {
  const c = await setup();
  await c.run(null,outage);
  const restarted = new MemoryDb({guildDraw:c.root});
  const outcome = await runtime.recoverPublication(restarted,clone(c.settings),record.id,date,null,now);
  assert.equal(outcome.status,"created");
  assert.deepEqual([...restarted.queues.keys()],["guildDraw/sailingDays/" + date]);
  const voyage = restarted.value.guildDraw.sailingDays[date];
  assert.equal(voyage.effective,record.memberIdentity.captain.memberId);
  assert.deepEqual(voyage.reserves,ids);
  assert.equal(c.sends,1);
});

test("post-claim outage: concurrent retries only write one day, not history or claim", async () => {
  const c = await setup();
  const result = await c.run(null, outage);
  assert.deepEqual(result.warnings,["sailing-initialization-failed"]);
  assert.equal(c.logs.at(-1).recoveryRequired,true);
  assert.equal(c.logs.at(-1).stage,"sailing");
  assert.equal(c.claim().status,"sent");
  assert.equal(c.day(),undefined);
  c.db.queues.clear();
  const retries = await Promise.all([c.recover(), c.recover()]);
  assert.deepEqual(retries.map(r => r.status).sort(),["created","existing"]);
  assert.deepEqual([...c.db.queues.keys()],["guildDraw/sailingDays/" + date]);
  assert.equal(c.sends,1);
});

test("repeat settlement never overwrites departure, takeover, T0, calls or another voyage", async () => {
  const c = await setup();
  await c.run();
  Object.assign(c.day(),{revision:32, effective:"2", takeoverAt:123, departAt:456,
    t0:789, called:["8"], status:"REPLACEMENT_OPEN"});
  const prior = clone(c.day());
  assert.deepEqual(await c.recover(),{status:"existing"});
  assert.deepEqual(c.day(),prior);
  c.day().recordId = "different";
  await assert.rejects(c.recover(),/既有航次/u);
  assert.deepEqual(c.day(),{...prior,recordId:"different"});
});

test("scheduler cannot grant captain on a published row with an unsettled claim", async () => {
  const c = await setup();
  await c.run(null, outage);
  c.claim().status = "publication-pending";
  await assert.rejects(runtime.publish(c.db,c.settings,c.root.main.history[0],now,{requireClaim:true}),/結算/u);
  assert.equal(c.day(),undefined);
  await c.recover();
  assert.equal(c.day().effective,"1");
  assert.equal(c.root.main.history[0].lineSendCount,1);
});

test("disabled flags and activation cutoff stop creation and retries", async () => {
  for (const change of [{privateReserve:false},{sailing:{enabled:false,startDate:date}},
    {sailing:{enabled:true,startDate:"2026-12-18"}}]) {
    const c = await setup();
    Object.assign(c.settings,change);
    await c.run();
    assert.equal(c.claim().status,"sent");
    await assert.rejects(c.recover(),/日期/u);
    assert.equal(c.day(),undefined);
  }
});

test("legacy backfill cannot initialize an old voyage or bypass scheduled claim check", async () => {
  const c = await setup();
  c.settings.sailing.startDate = "2026-01-01";
  for (const d of ["2026-12-14",date]) {
    const row = planDrawPublicationRecordBackfill({...record,date:d},{recordId:"d",
      publishedAt:now.toISOString()}).nextRecord;
    assert.ok(row);
    if (d === date) await assert.rejects(runtime.publish(c.db,c.settings,row,now,{requireClaim:true}),/結算/u);
    else await runtime.publish(c.db,c.settings,row,now);
    assert.equal(c.root.sailingDays,undefined);
  }
});

test("old hotfix receipts need matching group delivery evidence before recovery", async () => {
  const c = await setup();
  await c.run(null,outage);
  delete c.claim().receipt.group;
  c.settings.defaultGroupId = "other";
  await assert.rejects(c.recover(),/群組/u);
  assert.equal(c.day(),undefined);
  c.settings.defaultGroupId = "G";
  assert.deepEqual(await c.recover(),{status:"created"});
});

test("private freeze or actual announced reserve mismatch blocks authorization", async () => {
  const c = await setup();
  await c.run(null,outage);
  c.root.reserveAuthority.live.frozen[date] = ["22"];
  await assert.rejects(c.recover(),/名單/u);
  c.root.main.history[0].lineReserveIdentity = [snap(22)];
  await assert.rejects(c.recover(),/收據/u);
  assert.equal(c.day(),undefined);
  assert.equal(c.sends,1);
});
