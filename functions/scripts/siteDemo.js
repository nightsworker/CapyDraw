"use strict";

const {applyAtomic} = require("../lib/website");
const plans = require("../lib/reservePlans");
const sailing = require("../lib/sailing");
const authority = require("../lib/reserveAuthority");
const {pendingGroupKey} = require("../lib/linePendingAnnouncements");

function fixture() {
  const ids = Array.from({length:32},(_,i) => String(1001+i));
  const members = Object.fromEntries(ids.map(memberId => [memberId,
    {memberId,gameName:"測試角色"+memberId,lineNameHint:"測試"+memberId,active:true}]));
  const highWar = ids.slice(0,6);
  return {memberIdentityVersion:1,members,highWarMemberIds:highWar,presidentMemberId:"1013",
    captainPool:ids,guardianPool:highWar,cabin4Pool:ids};
}

async function seed(db,now,scenario=false) {
  if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIREBASE_DATABASE_EMULATOR_HOST || "") ||
      !db.app.options.projectId.startsWith("demo-")) throw Error("Emulator only");
  const date = plans.day(now);
  const yesterday = plans.nextDay(date,-1);
  const settings = {defaultGroupId:"demo-group",adminLineUserIds:{demo:true},sailing:{enabled:true,startDate:yesterday}};
  const root = {main:fixture(),lineSettings:settings};
  root.lineBindings = Object.fromEntries(Object.keys(root.main.members).map(memberId =>
    ["m"+memberId,{memberId,playerName:"測試"+memberId+" - 測試角色"+memberId,
      lineGroupId:settings.defaultGroupId,lineUserId:"demo-"+memberId}]));
  if (scenario) {
    root.main.captainPool=["1007"];
    settings.sailing.deputies=["1014"];
    settings.adminLineUserIds={"demo-1013":true,"demo-1014":true};
  }
  applyAtomic(root,{action:"draw",date,replaceId:null},now);
  const record = root.main.history[0];
  Object.assign(record,{lineSentAt: new Date(+now-3600000).toISOString(),lineSendCount:1,
    lineReserveIdentity:record.memberIdentity.reserves});
  const voyage = sailing.fromDraw(record,settings.sailing,now);
  voyage.group = pendingGroupKey(settings.defaultGroupId);
  const prior = {...voyage,date:yesterday,recordId:"demo-prior",status:"DEPARTURE_NOTICE_PENDING",
    flight:{kind:"departure",key:"demo-flight",pendingId:"demo-pending",revision:0,startedAt:sailing.at(yesterday,"15:00")},
    publishedAt:new Date(sailing.at(yesterday,"08:00")).toISOString(),issue:"LINE 待核對"};
  sailing.advance(voyage,now);
  root.sailingDays = {[date]:voyage,[yesterday]:prior};
  if (scenario) {
    voyage.nextDueAt=require("../lib/sailingRuntime").nextDue(voyage);
    root.sailingDays={[date]:voyage};
  }
  await db.ref("guildDraw").set(root);
  const preview = await authority.migrate(db,null,now);
  await authority.migrate(db,preview.fingerprint,now);
  if (scenario) {
    await db.ref("guildDraw").update({"lineSettings/privateReserve":true,"main/publicReserveRequired":true});
    return;
  }
  // Synthetic previous voyage supports cross-midnight commands after repair.
  const stored = (await db.ref("guildDraw/reserveAuthority/live/records/"+date).get()).val();
  await db.ref("guildDraw").update({
    ["reserveAuthority/live/records/"+yesterday]:{...stored,date:yesterday,id:prior.recordId},
    ["reserveAuthority/live/frozen/"+yesterday]:prior.reserves,
    "main/history/1":{...record,id:prior.recordId,date:yesterday,lineSentAt:prior.publishedAt},
  });
  await db.ref("guildDraw").update({"lineSettings/privateReserve":true,"main/publicReserveRequired":true});
}

module.exports = {fixture,seed};
