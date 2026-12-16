"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {randomUUID} = require("node:crypto");
const {verifyAdmin} = require("../lib/admin");
const {fixture} = require("../scripts/siteDemo");
const {validate,configuration,applyAtomic} = require("../lib/website");
const {drawClaimKey} = require("../lib/drawLineDelivery");
const {day,nextDay} = require("../lib/reservePlans");

const now = new Date("2026-12-16T08:30Z");
const date = day(now);
const draw = {action:"draw",date,replaceId:null};
const request = {...draw,requestId:randomUUID(),version:0,schema:1};
const account = uid => ({uid,firebase:{sign_in_provider:"google.com"}});
test("auth rejects missing and expired ID tokens before action dispatch",async ()=>{
  await assert.rejects(verifyAdmin("",null,"a"),{status:401});
  await assert.rejects(verifyAdmin("Bearer expired",async ()=>{
    throw Object.assign(Error("expired"),{code:"auth/id-token-expired"});
  },"a"),{code:"auth/id-token-expired"});
});
test("only Google allowlist admins reach the API",async ()=>{
  await assert.rejects(verifyAdmin("Bearer demo",()=>account("c"),"a,b"),{status:403});
  await assert.rejects(verifyAdmin("Bearer demo",()=>({uid:"a"}),"a,b"),{status:403});
  assert.equal((await verifyAdmin("Bearer demo",()=>account("b"),"a, b")).uid,"b");
});
for (const extra of [{path:"members"},{isAdmin:true},{adminName:"boss"},{password:"demo"},
  {history:[]},{captain:"1001"},{schema:2},{date:"2026-02-30"},{action:"__proto__"}]) {
  test("deny invalid website input "+Object.keys(extra)[0],()=>{
    assert.throws(()=>validate({...request,...extra}));
  });
}
test("server role exclusions remain byte equivalent to legacy script",()=>{
  const read = path => fs.readFileSync(require.resolve(path),"utf8").trim().replaceAll("\r","");
  assert.equal(read("../lib/drawRoles"),read("../../draw-role-exclusions"));
});
test("add/import IDs never replace an existing member or accept hidden metadata",()=>{
  const m = fixture();
  const entry = {memberId:"2010",gameName:"new",lineNameHint:"demo"};
  const patch = configuration(m,{action:"add",...entry});
  assert.equal(patch["members/2010"].active,true);
  assert.ok(patch.captainPool.includes("2010") && patch.cabin4Pool.includes("2010"));
  for (const members of [[entry,entry],[{...entry,memberId:"1001"}],[{...entry,history:[]}]]){
    assert.throws(()=>configuration(m,{action:"importMembers",members}));
  }
});
test("soft disable patches only exact fields, keeps identity, bindings, restrictions and history",()=>{
  const m = fixture();
  const patch = configuration(m,{action:"active",memberId:"1001",active:false});
  assert.equal(patch["members/1001/active"],false);
  assert.deepEqual(Object.keys(patch).sort(),["cabin4Pool","captainPool","guardianPool","highWarMemberIds","members/1001/active"]);
  assert.ok(!patch.highWarMemberIds.includes("1001"));
});
test("settings add only new high-war IDs to consumed guardian pool",()=>{
  const m = fixture();
  m.guardianPool=["1001"];
  const patch = configuration(m,{action:"settings",president:"1013",highWar:[...m.highWarMemberIds.slice(0,5),"1007"]});
  assert.deepEqual(patch.guardianPool,["1001","1007"]);
});
test("permanent exclusions, weekday restrictions and manual pool changes are independent",()=>{
  const m = fixture();
  const rule = {roles:["captain"],blockedWeekdays:[3],memberId:"1003"};
  const patch = configuration(m,{action:"weekday",id:null,rule});
  assert.deepEqual(Object.values(patch),[rule]);
  assert.throws(()=>configuration(m,{action:"weekday",id:null,rule:{...rule,path:"bad"}}));
  assert.deepEqual(configuration(m,{action:"exclusion",role:"guardian",memberId:"1001",add:true}),
    {guardianExcludedMembers:["1001"]});
  assert.throws(()=>configuration(m,{action:"pool",poolKey:"history",memberId:"1001",add:false}));
  assert.deepEqual(Object.keys(configuration(m,{action:"pool",poolKey:"captainPool",memberId:"1001",add:false})),["captainPool"]);
});
test("normal draw consumes distinct eligible members and excludes them from reserves",()=>{
  const main = fixture();
  main.captainPool = ["1007","1008","1009"];
  main.captainExcludedMembers = ["1007"];
  main.roleWeekdayRestrictions = {r:{roles:["captain"],blockedWeekdays:[3],memberId:"1008"}};
  applyAtomic({main},draw,now);
  const r = main.history[0];
  assert.deepEqual(r.consumed.captain,["1009"]);
  assert.equal(r.consumed.guardian.length,1);
  assert.equal(r.consumed.cabin4.length,5);
  assert.equal(new Set([...Object.values(r.consumed).flat(),...main.reserveQueue]).size,12);
  assert.deepEqual(main.captainPool,["1007","1008"]);
});
test("special draw keeps fixed guardian and other five, consumes captain only",()=>{
  const main = fixture();
  main.captainPool=["1001"];
  const before = structuredClone(main);
  applyAtomic({main},draw,now);
  const r = main.history[0];
  assert.equal(r.memberIdentity.guardian.memberId,main.presidentMemberId);
  assert.deepEqual(r.memberIdentity.cabin4.map(x=>x.memberId),main.highWarMemberIds.slice(1));
  assert.deepEqual(main.guardianPool,before.guardianPool);
  assert.deepEqual(main.cabin4Pool,before.cabin4Pool);
});
test("stale replacement, claim with private receipt and active pending freeze exact history ID",()=>{
  const root = {main:fixture()};
  const {recordId} = applyAtomic(root,draw,now);
  assert.throws(()=>applyAtomic(root,draw,now));
  const remove = {action:"deleteHistory",ids:[recordId]};
  root.lineSchedules={drawClaims:{[drawClaimKey(recordId)]:{receipt:{},status:"publication-pending"}}};
  assert.throws(()=>applyAtomic(root,remove,now));
  delete root.lineSchedules;
  root.linePendingAnnouncements={group:{items:{x:{drawRecordId:recordId,status:"pending"}}}};
  assert.throws(()=>applyAtomic(root,{...draw,replaceId:recordId},now));
  delete root.linePendingAnnouncements;
  applyAtomic(root,remove,now);
  assert.equal(root.main.history.length,0);
});
test("published reserve names and receipt survive a new draw even with reordered RTDB keys",()=>{
  const main = fixture();
  applyAtomic({main},draw,now);
  const r = main.history[0];
  Object.assign(r,{lineSentAt:now.toISOString(),lineSendCount:1,lineReplyReceipts:{x:now.toISOString()}});
  r.memberIdentity.reserves = r.memberIdentity.reserves.map(x=>({nameSnapshot:"old",memberId:x.memberId}));
  const before = structuredClone(r);
  applyAtomic({main},{...draw,date:nextDay(date)},now);
  assert.deepEqual(main.history[1],before);
  assert.throws(()=>applyAtomic({main},{...draw,replaceId:r.id},now));
});
test("website rejects duplicate history IDs, oversized archives and uninitialized private state",()=>{
  const main = fixture();
  const r = {id:"same",date};
  for (const history of [[r,r],Array(513).fill(r)]) {
    assert.throws(()=>applyAtomic({main:{...main,history}},draw,now));
  }
  assert.throws(()=>applyAtomic({main,lineSettings:{privateReserve:true}},draw,now));
});

test("published queue and snapshots survive later deactivation, rename and scheduler ensure",()=>{
  const main = fixture();
  applyAtomic({main},draw,now);
  const r = main.history[0];
  r.lineSendCount = 1;
  r.lineSentAt = now.toISOString();
  const before = structuredClone(r.memberIdentity);
  const queue = [...main.reserveQueue];
  main.members[queue[0]].active = false;
  main.members[queue[1]].lineNameHint = "renamed";
  require("../lib/reservePlans").ensure(main,{now});
  assert.deepEqual(r.memberIdentity,before);
  assert.deepEqual(main.reserveQueue,queue);
});
