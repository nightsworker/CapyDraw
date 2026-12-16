"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {MemoryDb}=require("../testSupportDb");
const view=require("../lib/publicReserve");
const authority=require("../lib/reserveAuthority");
const {fixture}=require("../scripts/siteDemo");
const {applyAtomic}=require("../lib/website");
const {finish}=require("../lib/sailingRuntime");
const now=new Date("2026-12-16T16:30:00+08:00"),date="2026-12-16";
function setup(){
  const main=fixture();
  applyAtomic({main},{action:"draw",date,replaceId:null},now);
  const live={...main,version:1,inputs:fixture(),publicVersion:1,
    reserveCalls:{[date]:{busy:"internal-key"}},frozen:{[date]:main.reserveOriginalQueue}};
  const id=live.reserveQueue[0];
  const day={date,t0:+now-34200000,openAt:+now-1800000,status:"REPLACEMENT_OPEN",
    reserves:main.reserveOriginalQueue,flight:{kind:"reserve",privateReserve:true,ids:[id],key:"internal-key"}};
  const db=new MemoryDb({guildDraw:{main,reserveAuthority:{live},sailingDays:{[date]:day}}});
  return {db,id,live:()=>db.value.guildDraw.reserveAuthority.live,shown:()=>db.value.guildDraw.main.publicReserve};
}
test("OFF draw has no public projection",()=>assert.equal(setup().shown(),undefined));
test("public DTO includes only rank, pool and business status, never internal audit fields",()=>{
  const {live,id}=setup();
  const source=live();
  source.reserveCalls[date].called={["m"+id]:1};
  source.reserveUses=[{memberId:id,action:"filled",date,nonce:"internal-key",flight:{}}];
  source.inputs.members[id].lineUserId="internal-key";
  source.adminUid="internal-key";
  const v=view.project(source,{[date]:{completedAt:1,claim:"internal-key"}},now);
  assert.equal(v.today.closed,true);
  assert.equal(v.today.slots[0].status,"called");
  assert.deepEqual(v.tomorrow.slots.map(s=>s.memberId),source.tomorrowReserveOriginalQueue);
  assert.deepEqual(v.today.slots.map(s=>s.rank),[1,2,3,4,5]);
  assert.doesNotMatch(JSON.stringify(v),/internal-key|claim|receipt|nonce|flight|adminUid|lineUserId/i);
  console.log("projection bytes",Buffer.byteLength(JSON.stringify(v)));
});
test("failed projection after LINE success is replayed without resend, randomization or pool changes",async()=>{
  const {db,live,shown,id}=setup();
  const old=structuredClone(live());
  await view.publish(db,old,now);
  const ref=db.ref.bind(db);
  db.ref=k=>{
    const r=ref(k);
    if(k==="guildDraw/main/publicReserve")r.transaction=async()=>{throw Error("offline");};
    return r;
  };
  await authority.unlock(db,date,"internal-key",[id],now);
  db.ref=ref;
  const committed=structuredClone(live());
  assert.equal(shown().today.slots[0].status,"waiting");
  await authority.sync(db,now);
  assert.equal(shown().today.slots[0].status,"called");
  await view.publish(db,old,now);
  assert.equal(shown().today.slots[0].status,"called");
  assert.deepEqual(live(),committed);
  assert.deepEqual(live().reservePool,old.reservePool);
  await db.ref("guildDraw/main/publicReserve").set(null);
  await authority.sync(db,now);
  assert.equal(shown().today.slots[0].status,"called");
});
test("timeout does not falsely display called; subsequent verified settlement and close never regress",async()=>{
  const {db,shown,live}=setup();
  await view.publish(db,live(),now);
  await finish(db,{date,key:"internal-key"},"unknown",now);
  assert.equal(shown().today.slots[0].status,"waiting");
  await finish(db,{date,key:"internal-key"},"sent",now);
  assert.equal(shown().today.slots[0].status,"called");
  const day=db.value.guildDraw.sailingDays[date];
  day.completedAt=+now;
  day.publicClosePending=true;
  await view.flushClose(db,date,now);
  await view.publish(db,live(),now,{});
  assert.equal(shown().today.closed,true);
  assert.equal(shown().today.slots[0].status,"called");
});
for(const action of ["filled","skipped"])test(action+" cannot regress after a late call",()=>{
  const {live,id}=setup();
  const row=live().reserveCalls[date];
  row.confirmed={["m"+id]:action};
  row.called={["m"+id]:+now};
  assert.equal(view.project(live()).today.slots[0].status,action);
});
