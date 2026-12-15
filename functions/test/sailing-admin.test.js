"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {MemoryDb} = require("../testSupportDb");
const {manage, officers} = require("../lib/sailingAdmin");
const runtime = require("../lib/sailingRuntime");
const {at, advance, due, closeAt} = require("../lib/sailing");
const {pendingGroupKey, pendingGroupRef} = require("../lib/linePendingAnnouncements");
const {parseBotCommand} = require("../lib/line");
const {assertAdminUid} = require("../lib/admin");

const date = "2026-12-17";
const hour = 3600000;
const t = (time, d = date) => new Date(at(d, time));
const settings = {privateReserve:true, defaultGroupId:"G", adminLineUserIds:{boss:true},
  sailing:{enabled:true, startDate:date, deputies:["14"]}};
const manual = {action:"manual", date, reason:"人工確認", time:+t("16:30")};
function setup(overrides = {}) {
  const s = {date, recordId:"D", group:pendingGroupKey("G"), status:"NEEDS_MANUAL_INTERVENTION",
    captain:"1", guardian:"2", effective:"2", revision:3, reserves:["8","9"], names:{m8:"A",m9:"B"},
    ...overrides};
  const db = new MemoryDb({guildDraw:{sailingDays:{[date]:s}, main:{presidentMemberId:"13"},
    reserveAuthority:{live:{reservePlanDate:date,reserveQueue:["8","9"]}}}});
  const state = () => db.value.guildDraw.sailingDays[date];
  const run = (body, now = t("17:00")) => manage(db, settings, body, "admin", now);
  async function commit(body, now) {
    const preview = await run(body, now);
    assert.ok(preview.token);
    return run({...body, token:preview.token}, now);
  }
  const command = (args, now, userId = "boss") => runtime.command(db, settings,
    {source:{type:"group",groupId:"G",userId},webhookEventId:"test"}, parseBotCommand("!補位 " + args), now);
  return {db, state, run, commit, command};
}

test("manual preview is read only, audited, idempotent and crosses Taipei midnight", async () => {
  const {run, state} = setup();
  const preview = await run(manual);
  assert.equal(state().t0, undefined);
  assert.equal(preview.remindAt, +t("00:30","2026-12-18"));
  assert.equal(preview.openAt, +t("01:30","2026-12-18"));
  const input = {...manual,token:preview.token};
  await run(input);
  assert.equal(state().t0Source, "manual");
  assert.equal(state().effective,"2");
  assert.equal(Object.values(state().audit)[0].uid,"admin");
  assert.ok((await run(input)).alreadyApplied);
  await assert.rejects(run(manual));
});

for (const [label, override, input] of [
  ["future",{}, {time:+t("18:00")}], ["wrong date",{}, {time:+t("16:00","2026-12-16")}],
  ["outstanding",{flight:{key:"F"}},{}], ["already departed",{t0:+t("10:00")},{}],
  ["scheduled",{departAt:+t("11:00"),requestedAt:+t("10:00")},{}],
  ["no evidence",{}, {reason:""}],
]) test("manual rejects " + label, async () => {
  await assert.rejects(setup(override).run({...manual,...input}));
});

test("late manual entry never sends an expired fourth cabin reminder", async () => {
  const {commit,state} = setup();
  await commit({...manual,time:+t("14:10")},t("23:30"));
  assert.equal(state().status,"REPLACEMENT_OPEN");
  assert.equal(due(state(),t("23:31")),null);
});

test("manual close keeps T0 and unconfirmed called members; refuses replacements", async () => {
  const {commit,state,command} = setup({called:{m8:1}});
  await commit(manual);
  await commit({date,action:"close",reason:"完成"});
  assert.equal(state().status,"COMPLETED");
  assert.equal(state().t0, manual.time);
  assert.deepEqual(state().called,{m8:1});
  assert.ok(!state().used);
  assert.match((await command("1 " + date,t("02:00","2026-12-18"))).message.text,/結航/u);
});

for (const start of ["10:30","16:30"]) test("automatic close preserves unresolved flight " + start, async () => {
  const time = +t(start);
  const s = {t0:time,openAt:time + 9*hour,remindAt:time+8*hour,flight:{key:"F"}};
  const {db,state} = setup({...s,nextDueAt:closeAt(s)});
  const end = t("00:00",start === "10:30" ? "2026-12-18" : "2026-12-19");
  await runtime.tick(db,settings,end);
  assert.equal(state().completedAt,+end);
  assert.equal(state().nextDueAt,0);
  assert.equal(state().flight.key,"F");
});

function outage() {
  const ctx = setup({status:"DEPARTURE_NOTICE_PENDING",requestedAt:+t("08:00"),departAt:+t("09:00")});
  const job = due(ctx.state(),t("09:00"));
  const ref = pendingGroupRef(ctx.db,"G").child("items/" + job.id);
  ref.write({...job,type:"sailing",status:"cancelled",occurrenceDate:date,revision:3,
    message:{type:"text",text:"placeholder"},scheduledFor:t("09:00").toISOString()});
  ctx.state().flight = {kind:"departure",key:"K",revision:3,startedAt:+t("09:01"),pendingId:job.id};
  return {...ctx,ref,body:{date,action:"sent",key:"K",revision:3,time:+t("09:02"),reason:"receipt"}};
}
for (const [label,input] of [["key",{key:"other"}],["revision",{revision:2}],["time",{time:+t("08:00")}]]){
  test("recovery rejects stale " + label,async () => {
    const {body,run} = outage();
    await assert.rejects(run({...body,...input}));
  });
}
test("recovery rejects active invocation and stale preview",async () => {
  const {body,run,state} = outage();
  await assert.rejects(run(body,t("09:02")));
  const {token} = await run(body);
  state().updatedAt = 100;
  await assert.rejects(run({...body,token}));
});
test("repair receipt fixes T0 once; failed proof cannot reverse accepted status",async () => {
  const {commit,body,state,ref,run} = outage();
  ref.value().status = "sent";
  await assert.rejects(run({...body,action:"failed"}));
  await commit(body);
  assert.equal(state().t0,body.time);
  assert.equal(state().remindAt,body.time+8*hour);
  assert.ok(!state().flight);
  await assert.rejects(run(body));
});
test("confirmed rejection restores same pending without push",async () => {
  const {commit,body,ref,state,db} = outage();
  await commit({...body,action:"failed",time:undefined});
  assert.equal(ref.value().status,"pending");
  assert.equal(Object.keys(pendingGroupRef(db,"G").value().items).length,1);
  assert.ok(!state().t0);
});

test("dated reservation requires admin, calendar date and a unique open voyage",async () => {
  const next = "2026-12-18";
  const now = t("20:00",next);
  const {state,db,command} = setup({t0:+t("16:30"),openAt:+t("01:30",next)});
  Object.assign(db.value.guildDraw.sailingDays,{[next]:{...state(),date:next,openAt:+t("19:00",next)}});
  assert.match((await command("1",now)).message.text,/兩個航次/u);
  assert.match((await command("1 2026-02-30",now)).message.text,/有效日期/u);
  assert.match((await command("1 " + date,now,"not-admin")).message.text,/僅限/u);
  const result = await command("1 " + date,now);
  assert.equal(result.date,date);
  assert.deepEqual(state().flight.ids,["8"]);
});

test("private called marker alone prevents repeating a rank", async () => {
  const {db,state,command} = setup({t0:+t("08:00"),openAt:+t("17:00")});
  db.value.guildDraw.reserveAuthority.live.reserveCalls = {[date]:{called:{m8:+t("17:01")}}};
  await command("1",t("18:00"));
  assert.deepEqual(state().flight.ids,["9"]);
});

test("reserve recovery retries only the original IDs through one pending",async () => {
  const {state,db,command,commit} = setup({t0:+t("08:00"),openAt:+t("17:00")});
  const call = await command("1",t("18:00"));
  await runtime.finish(db,call,"unknown",t("18:01"));
  await commit({date,action:"failed",reason:"verified",revision:3,key:call.key},t("18:04"));
  const [item] = Object.values(pendingGroupRef(db,"G").value().items);
  const prepared = await runtime.prepare(db,settings,item,"new-event",t("18:05"));
  assert.deepEqual(state().flight.ids,["8"]);
  await runtime.finish(db,prepared,"sent",t("18:05"));
  assert.deepEqual(state().called,{m8:+t("18:05")});
  assert.ok(!state().used);
});

test("website operations are allowlisted and officers have no raw LINE identifiers",async () => {
  const source = fs.readFileSync(require.resolve("../index"),"utf8");
  assert.match(source,/exports\.manageSailing = onRequest[^\n]+\s+withAdminRequest/u);
  assert.throws(() => assertAdminUid("other","admin"));
  const {db} = setup();
  db.value.guildDraw.lineBindings = {a:{memberId:"14",lineUserId:"PRIVATE",lineGroupId:"G"}};
  const result = await officers(db,settings,["14"],false);
  assert.ok(result.list[1].bound);
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE/u);
  await assert.rejects(officers(db,settings,["13"],true));
});

test("expired retry keeps a recoverable lock until audited release", async () => {
  const {state,db,command,commit} = setup({t0:+t("08:00"),openAt:+t("17:00")});
  const call = await command("1",t("18:00"));
  await runtime.finish(db,call,"unknown",t("18:01"));
  await commit({date,action:"failed",reason:"verified",revision:3,key:call.key},t("18:04"));
  const end = t("00:01","2026-12-18");
  await runtime.tick(db,settings,end);
  assert.equal(state().status,"COMPLETED");
  assert.equal(state().repair.id,call.key);
  await commit({date,action:"resume",key:call.key,reason:"expired"},end);
  assert.ok(!state().repair && !state().called && !state().used);
  assert.ok(!db.value.guildDraw.reserveAuthority.live.reserveCalls[date].busy);
});

test("closed status never silently consumes pending confirmations", () => {
  const s = {date, completedAt:1, called:{m8:2}, reserves:["8","9"]};
  advance(s,t("21:00"));
  assert.equal(s.status,"COMPLETED");
  assert.equal(s.used,undefined);
  assert.equal(due(s,t("21:00")),null);
});
