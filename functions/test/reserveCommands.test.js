"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {MemoryDb}=require("../testSupportDb");
const {parseBotCommand}=require("../lib/line");
const {command}=require("../lib/sailingRuntime");
const {pendingGroupKey}=require("../lib/linePendingAnnouncements");
const {fixture}=require("../scripts/siteDemo");
const {ensure}=require("../lib/reservePlans");
const date="2026-12-16";
const yesterday="2026-12-15";
const now=new Date(date+"T16:30:00+08:00");
function setup(){
  const main=fixture();
  const ids=["1008","1009","1010"];
  const r={id:"r",date,cabin4:[],memberIdentity:{reserves:ids.map(memberId=>({memberId}))},
    lineSentAt:now.toISOString(),lineSendCount:1};
  main.history=[r];
  main.reservePlanDate=date;
  main.reserveQueue=[...ids];
  main.reserveOriginalQueue=ids;
  ensure(main,{now});
  const s={recordId:"r",date,group:pendingGroupKey("G"),publishedAt:now.toISOString(),
    names:{m1008:"One",m1009:"A B",m1010:"Three"},reserves:ids,t0:+now-36000000,openAt:+now-3600000};
  const live={...main,version:1,inputs:fixture(),frozen:{[date]:ids},records:{[date]:r},reserveCalls:{}};
  const settings={privateReserve:true,defaultGroupId:"G",sailing:{enabled:true,startDate:yesterday},adminLineUserIds:{boss:true}};
  const root={main,reserveAuthority:{live},sailingDays:{[date]:s},lineSettings:settings};
  const db=new MemoryDb({guildDraw:root});
  let serial=0;
  const run=async (text,userId="boss",webhookEventId=String(++serial))=>(await command(db,settings,
    {source:{type:"group",groupId:"G",userId},webhookEventId},parseBotCommand(text),now)).message?.text;
  return {s:db.value.guildDraw.sailingDays[date],db,run,live:()=>db.value.guildDraw.reserveAuthority.live};
}
for(const text of ["!補上 2","!跳過 2","!補位名單"]) test(text+" requires admin",async()=>{
  assert.match(await setup().run(text,"other"),/管理員/);
});
for(const input of ["!補上 2","!補上 A B","!補上 2 "+date]) test(input+" filled exactly once",async()=>{
  const {run,live}=setup();
  assert.match(await run(input,"boss","same"),/已補上原始第 2 位：A B/);
  assert.equal(await run(input,"boss","same"),undefined);
  assert.match(await run("!跳過 2"),/已補上/);
  assert.match(await run(input),/已補上/);
  assert.deepEqual(live().reserveQueue,["1008","1010"]);
  assert.deepEqual(live().frozen[date],["1008","1009","1010"]);
  assert.ok(live().reserveUsedPool.includes("1009"));
  assert.equal(live().reserveUses.length,1);
  assert.match(await run("!補位名單"),/2. A B ｜ 已補上/);
});
test("cannot fill a skipped rank",async()=>{
  const {run,live}=setup();
  await run("!跳過 2");
  assert.match(await run("!補上 2"),/已跳過/);
  assert.equal(live().reserveUses.length,1);
});
test("skip usage and duplicate names never mutate",async()=>{
  const {s,run,live}=setup();
  s.names.m1008="A B";
  assert.match(await run("!跳過"),/用法/);
  assert.match(await run("!跳過 A B"),/重複/);
  assert.deepEqual(live().reserveQueue,s.reserves);
});
for(const text of ["!跳過 2","!跳過 A B","!跳過 2 "+date]) test(text+" consumes fixed rank once",async()=>{
  const {run,live}=setup();
  assert.match(await run(text,"boss","key"),/第 2 位：A B/);
  assert.equal(await run(text,"boss","key"),undefined);
  assert.match(await run(text),/已跳過/);
  assert.deepEqual(live().reserveQueue,["1008","1010"]);
  assert.deepEqual(live().frozen[date],["1008","1009","1010"]);
  assert.ok(live().reserveUsedPool.includes("1009"));
  assert.equal(live().reserveUses.length,1);
  assert.match(await run("!補位名單"),/2. A B ｜ 已跳過[\s\S]*下一位：1. One/);
});
for(const patch of [{issue:"unknown"},{flight:{key:"x"}},{repair:{}},{retry:{}}]) test("skip blocked "+Object.keys(patch),async()=>{
  const {s,run}=setup();
  Object.assign(s,patch);
  assert.match(await run("!補上 2"),/核對/);
  assert.match(await run("!跳過 2"),/核對/);
});
test("published list before opening but no action; unpublished hidden",async()=>{
  const {run,s}=setup();
  delete s.t0;
  assert.match(await run("!補位名單"),/A B.*尚未呼叫/);
  assert.match(await run("!跳過 2"),/尚未開放/);
  delete s.publishedAt;
  assert.doesNotMatch(await run("!補位名單"),/A B/);
});
test("skipping rank one makes the next explicit call select rank two",async()=>{
  const {run,s}=setup();
  assert.match(await run("!跳過 1"),/第 1 位/);
  assert.equal(s.flight,undefined);
  assert.match(await run("!補位 1"),/A B/);
});

test("filled, called and unknown states",async()=>{
  const {live,run,s}=setup();
  live().reserveCalls[date]={confirmed:{m1009:"filled"}};
  s.called={m1008:1};
  assert.match(await run("!跳過 2"),/已補上/);
  assert.match(await run("!補位名單 "+date),/已呼叫，等待補上[\s\S]*已補上[\s\S]*下一位：3. Three/);
  live().reserveCalls[date].busy="line";
  assert.match(await run("!補位名單"),/異常待核對/);
});
test("start date is future only, guarded by OFF and cannot enable automation",async()=>{
  const {startDate}=require("../lib/sailingAdmin");
  const db=new MemoryDb({guildDraw:{lineSettings:{privateReserve:true,sailing:{enabled:false}}}});
  await assert.rejects(startDate(db,{date,previous:null},now));
  await startDate(db,{date:"2026-12-18",previous:null},now);
  assert.equal(db.value.guildDraw.lineSettings.sailing.enabled,false);
  db.value.guildDraw.lineSettings.sailing.enabled=true;
  await assert.rejects(startDate(db,{date:"2026-12-19",previous:"2026-12-18"},now));
});

test("overlapping voyages require explicit date and preserve today's queue",async()=>{
  const {s,live,db,run}=setup();
  const prev={...s,date:yesterday,recordId:"prev"};
  db.value.guildDraw.sailingDays[yesterday]=prev;
  live().records[yesterday]={...live().records[date],id:"prev",date:yesterday};
  live().frozen[yesterday]=s.reserves;
  assert.match(await run("!跳過 1"),/指定/);
  assert.match(await run("!跳過 One "+yesterday),/第 1 位/);
  assert.deepEqual(live().reserveQueue,s.reserves);
});
