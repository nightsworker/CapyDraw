"use strict";

const {nextDay}=require("./reservePlans");
const {memberPlayerName}=require("./memberIdentity");
const path="guildDraw/main/publicReserve";
const source="guildDraw/reserveAuthority/live";
const read=async (db,key)=>(await db.ref(key).get()).val();

// Only this DTO crosses the public boundary. Do not spread rows or snapshots.
function project(live,days={},now=new Date()) {
  const date=live.reservePlanDate;
  function member(id){
    if(!/^\d{1,32}$/u.test(id))throw Error("Invalid reserve member");
    return String(id);
  }
  const name=id=>memberPlayerName(live.inputs.members[member(id)]);
  function roster(d,ids) {
    const calls=live.reserveCalls?.[d];
    return {date:d,closed:!!days[d]?.completedAt,count:(ids||[]).length,slots:(ids||[]).map((id,i)=>{
      const k="m"+id;
      const action=calls?.confirmed?.[k];
      const status=["filled","skipped"].includes(action)?action:calls?.called?.[k]?"called":"waiting";
      return {rank:i+1,memberId:member(id),name:name(id),status};
    })};
  }
  const previous=nextDay(date,-1);
  return {schemaVersion:1,sourceVersion:live.publicVersion,updatedAt:+now,
    today:roster(date,live.reserveOriginalQueue),
    tomorrow:roster(live.tomorrowReserveDate,live.tomorrowReserveOriginalQueue),
    yesterday:roster(previous,live.frozen?.[previous]),
    available:(live.reservePool||[]).map(member),used:(live.reserveUsedPool||[]).map(member),
    uses:(live.reserveUses||[]).slice(-30).map(u=>({date:String(u.date),memberId:member(u.memberId),
      member:name(u.memberId),action:u.action==="skipped"?"skipped":"filled",
      replaced:typeof u.replaced==="string"?u.replaced:"",at:typeof u.at==="string"?u.at:""}))};
}

function bump(live) {
  live.publicVersion=(live.publicVersion||0)+1;
  return live;
}

// Called inside the same root CAS as website and LINE confirmations.
function atomic(root,now) {
  const live=root.reserveAuthority.live;
  root.main.publicReserve=project(bump(live),root.sailingDays,now);
}

// Settlement/rollover commit the source version first. The existing dispatcher
// replays only a missing projection, not the planner, message or consumption.
async function publish(db,live,now=new Date(),days) {
  if(!live?.publicVersion)return;
  const date=live.reservePlanDate;
  if(!days) {
    days={};
    await Promise.all([date,nextDay(date,-1)].map(async d=>{
      days[d]={completedAt:await read(db,"guildDraw/sailingDays/"+d+"/completedAt")};
    }));
  }
  const view=project(live,days,now);
  return db.ref(path).transaction(old=>{
    if(old && old.sourceVersion>view.sourceVersion)return;
    // A late call may settle after closure. Closure is monotonic for a date.
    const closed=new Set([old?.today,old?.yesterday,old?.tomorrow].filter(d=>d?.closed).map(d=>d.date));
    for(const d of [view.today,view.yesterday,view.tomorrow]) d.closed ||= closed.has(d.date);
    if(old?.sourceVersion===view.sourceVersion && old.schemaVersion===1 &&
        ["today","tomorrow","yesterday"].every(k=>old[k]?.date===view[k].date &&
          old[k].closed===view[k].closed && (old[k].slots||[]).length===view[k].count))return;
    return view;
  },undefined,false);
}

async function reconcile(db,now,force=false) {
  if(!force){
    const [version,shown]=await Promise.all([read(db,source+"/publicVersion"),read(db,path+"/sourceVersion")]);
    if(version && version===shown)return;
  }
  const live=await read(db,source);
  if(live?.version!==1)return;
  await publish(db,live,now);
}

// Each completion carries a durable dirty bit in the day transaction itself.
async function flushClose(db,date,now) {
  const marker=db.ref("guildDraw/sailingDays/"+date+"/publicClosePending");
  if(!(await marker.get()).val())return;
  // Persist a unique revision even when closure is the only visible change.
  // The per-date stamp makes crash recovery and duplicate dispatch idempotent.
  const tx=await db.ref(source).transaction(live=>{
    if(!live)return null;
    if(live.closedDates?.[date])return live;
    live.closedDates={[date]:true,...Object.fromEntries(Object.entries(live.closedDates||{})
      .filter(([d])=>d>=nextDay(live.reservePlanDate,-1)))};
    return bump(live);
  });
  if(!tx.snapshot.val())return;
  await publish(db,tx.snapshot.val(),now);
  const shown=await read(db,path);
  if([shown?.today,shown?.yesterday,shown?.tomorrow].some(d=>d?.date===date && !d.closed))return;
  if(shown)await marker.set(null);
}
module.exports={project,bump,atomic,publish,reconcile,flushClose};
