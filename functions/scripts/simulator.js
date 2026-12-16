"use strict";

const {randomUUID} = require("node:crypto");
const {seed} = require("./siteDemo");
const {day,nextDay} = require("../lib/reservePlans");
const {at,hm,rosterFor} = require("../lib/sailing");
const sailing = require("../lib/sailingRuntime");
const authority = require("../lib/reserveAuthority");
const {applyAtomic} = require("../lib/website");
const {latestTomorrowOccurrence} = require("../lib/lineSchedule");
const {dispatchTomorrowDraw} = require("../lib/lineScheduleRuntime");
const {enqueuePendingAnnouncement,pendingGroupRef} = require("../lib/linePendingAnnouncements");
const {handleSailingEvent} = require("../lib/sailingWebhook");
const {consumePendingAnnouncements} = require("../lib/linePendingRuntime");
const {renderPendingDraw} = require("../lib/reserveRuntime");
const {sendWithDrawMentionFallback} = require("../lib/lineDrawMentions");

function actors(root,date) {
  const s=root.sailingDays?.[date] || rosterFor(root.main.history.find(r=>r.date===date),
    root.lineSettings.sailing,new Date(at(date,"00:00")));
  const roles={原船長:s?.captain,守護天使:s?.guardian,會長:root.main.presidentMemberId,
    副會長:root.lineSettings.sailing.deputies?.[0],第四船艙:s?.cabin[0],補位成員:s?.reserves?.[0]};
  const other=Object.keys(root.main.members).filter(id=>!Object.values(roles).includes(id) &&
    !s?.names["m"+id] && root.main.members[id].active);
  roles.一般會員=other[0];
  roles.非授權使用者=other[1];
  const users={};
  for(const [role,id] of Object.entries(roles)) {
    if(!id) continue;
    const binding=Object.values(root.lineBindings).find(b=>b.memberId===id);
    if(binding) users[role]={name:role+" · "+root.main.members[id].gameName,userId:binding.lineUserId};
  }
  users.未綁定成員={name:"未綁定成員",userId:"local-guest"};
  if(root.lineSettings.adminLineUserIds.demo) users.測試管理員={name:"測試管理員",userId:"demo"};
  return users;
}

function transport(root,result,log) {
  const names=new Map(Object.values(root.lineBindings).map(b=>[b.lineUserId,root.main.members[b.memberId]?.gameName]));
  let rejected=false;
  return async messages=>{
    const index=messages.findIndex(m=>m.type==="textV2" && Object.keys(m.substitution || {}).length);
    if(result==="invalid" && index>=0 && !rejected) {
      rejected=true;
      const key=Object.keys(messages[index].substitution)[0];
      log("LINE","400 Invalid Mention · "+key);
      throw Object.assign(Error("Invalid Mention"),{lineStatus:400,lineDetails:[{
        property:'messages['+index+'].substitution["'+key+'"].mentionee',
        message:"The mentioned user is not found in the group."}]});
    }
    if(result==="timeout") throw Object.assign(Error("Timeout／送達不明"),{code:"ETIMEDOUT"});
    if(result==="fail") throw Object.assign(Error("400 明確拒絕"),{lineStatus:400});
    for(const m of messages) log("喵餅 · 已送達",m.type!=="textV2" ? m.text :
      m.text.replace(/\{\{|\}\}|\{(\w+)\}/gu,(part,key)=>key ?
        "@"+names.get(m.substitution[key].mentionee.userId) : part[0]));
  };
}

async function webhook(db,root,now,user,text,result,log) {
  const settings=root.lineSettings;
  const defaultGroupId=settings.defaultGroupId;
  const event={type:"message",message:{type:"text",text,id:randomUUID()},webhookEventId:randomUUID(),
    timestamp:+now,replyToken:"local",source:{type:"group",groupId:defaultGroupId,userId:user.userId}};
  const clock=()=>now;
  log(user.name,text);
  const {hooks,command}=await handleSailingEvent(db,event,async()=>settings,console,clock);
  const send=transport(root,result,log);
  try {
    const outcome=await consumePendingAnnouncements({db,event,defaultGroupId,now,clock,sailing:hooks,
      normalMessages:command?.message ? [command.message] : [],
      renderDraw:async (r,item)=>renderPendingDraw(await authority.resolve(db,r,now),item,
        root.lineBindings,defaultGroupId,r.date===nextDay(day(now)) && Boolean(rosterFor(r,settings.sailing,now))),
      sendReply:(messages,_,drawMessages=new Map())=>sendWithDrawMentionFallback({
        messages,drawMessages,send,checkGroup:async()=>{},checkMember:async()=>{},
      })});
    log("結算",[outcome.status,...(outcome.warnings||[])].join(" · "));
  } catch(err) {
    if(!err.lineStatus && err.code!=="ETIMEDOUT") throw err;
    log("LINE",err.message+" · 未確認成功");
  }
}

async function tick(db,now,log) {
  const settings=(await db.ref("guildDraw/lineSettings").get()).val();
  await authority.sync(db,now);
  await sailing.tick(db,settings,now);
  const schedule={enabled:true,time:"16:00"};
  const occurrence=latestTomorrowOccurrence(schedule,now);
  if(!occurrence) return;
  const defaultGroupId=settings.defaultGroupId;
  const result=await dispatchTomorrowDraw({settings:schedule,occurrence,now,defaultGroupId,
    bindings:(await db.ref("guildDraw/lineBindings").get()).val(),
    resolveReserves:r=>authority.resolve(db,r,now),
    onPublished:r=>sailing.publish(db,settings,r,now,{requireClaim:true}),
    runRef:db.ref("guildDraw/lineSchedules/tomorrowRuns/"+occurrence.runKey),
    historyRef:db.ref("guildDraw/main/history"),
    enqueueAnnouncement:item=>enqueuePendingAnnouncement(pendingGroupRef(db,defaultGroupId),item)});
  if(result.error) throw result.error;
  log("明日抽籤",result.status);
}

function targetTime(now,value,s) {
  if(typeof value==="number") return +now+value*60000;
  if(value==="next") return at(nextDay(day(now)),"00:00");
  if(value==="10h") return s?.t0 && s.t0+36000000;
  if(value==="8h" || value==="9h") return value==="8h" ? s?.remindAt : s?.openAt;
  const [date,time]=value.includes("T") ? value.split("T") : [day(now),value];
  return at(date,time);
}

function simulator(db,start) {
  if(!["127.0.0.1:19347","127.0.0.1:19357","127.0.0.1:19358"].includes(process.env.FIREBASE_DATABASE_EMULATOR_HOST) ||
      !db.app.options.projectId.startsWith("demo-preview-")) throw Error("Preview only");
  const ref=db.ref("guildDraw");
  const read=async()=> (await ref.get()).val();
  let now=start,date=day(now),busy=false;
  const logbook=[];
  function log(name,text) {
    logbook.push({name,text,time:day(now)+" "+hm(+now)});
    if(logbook.length>150) logbook.shift();
  }
  async function message(role,text,result) {
    const root=await read();
    const user=actors(root,date)[role];
    if(!user || !text?.trim()) throw Error("請選擇角色並輸入訊息");
    await webhook(db,root,now,user,text.trim(),result,log);
  }
  async function move(target,auto=true) {
    if(!Number.isSafeInteger(target) || target<+now || target>+now+7*86400000)
      throw Error("請向前推進七天內的時間；跳至提醒或補位前須先取得 T0。回溯請重置情境。");
    // Visit scheduled boundaries, not every idle minute.
    do {
      let stop=target;
      if(auto) {
        const times=Object.values((await ref.child("sailingDays").get()).val()||{}).map(s=>s.nextDueAt);
        times.push(at(day(now),"16:00"),at(nextDay(day(now)),"00:00"));
        stop=Math.min(target,...times.filter(t=>t>+now));
      }
      now=new Date(stop);
      if(auto) await tick(db,now,log);
    } while(+now<target);
    log("時鐘",auto?"已執行到期排程":"僅調整時間，尚未跑排程");
  }
  async function reset(scenario) {
    logbook.length=0;
    date=day(start);
    now=new Date(at(date,scenario==="full"?"15:59":"07:30"));
    await seed(db,now,true);
    if(scenario==="full") {
      const root=await read();
      date=nextDay(date);
      delete root.sailingDays;
      applyAtomic(root,{action:"draw",date,replaceId:null},now);
      await ref.set(root);
      return;
    }
    const time={B:"08:00",C:"12:30",D:"14:01",E:"14:10"}[scenario];
    if(time) await move(at(date,time));
    if(["F","G","H","I","J"].includes(scenario)) {
      await message("原船長","!發船時間 10:30");
      await move(at(date,"10:30"));
      await message("一般會員","早安",scenario==="J"?"timeout":"success");
      if(scenario!=="J") await move(at(date,scenario==="F"?"18:30":"19:30"));
    }
  }
  async function run(q) {
    if(busy) throw Error("模擬進行中，請稍候");
    busy=true;
    try {
      if(q.mode==="reset") await reset(q.scenario);
      if(q.mode==="command") await message(q.role,q.text,q.result);
      if(q.mode==="move") await move(targetTime(now,q.value,(await read()).sailingDays?.[date]),q.auto);
      if(q.mode==="tick") await move(+now);
      const root=await read();
      const queue=(await pendingGroupRef(db,root.lineSettings.defaultGroupId).child("items").get()).val();
      const live=root.reserveAuthority.live;
      const v=root.sailingDays?.[date];
      const end=v?.t0+36000000;
      const phase=v?.completedAt ? (v.completedAt===end?"補位已截止 · 航次已自動結航":"已手動結航") :
        +now>=end?"補位已截止，待排程結航":+now>=v?.openAt ?
          "已開放 · "+(v.openingSentAt?"公告已送達":v.issue?"待核對":"公告待發送")+" · 剩約 "+Math.ceil((end-now)/60000)+" 分鐘":"";
      return {phase,date,now:+now,logbook,roles:Object.fromEntries(Object.entries(actors(root,date)).map(([k,v])=>[k,v.name])),
        pool:(live.reservePool||[]).length,used:live.reserveUsedPool||[],
        pending:Object.values(queue||{}).map(p=>[p.kind||p.type,p.occurrenceDate,p.status].join(" · "))};
    } finally {busy=false;}
  }
  return {run,get now(){return now;}};
}

module.exports={simulator,targetTime};
