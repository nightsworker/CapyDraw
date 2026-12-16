"use strict";

const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {initializeApp, deleteApp} = require("firebase-admin/app");
const {getDatabase} = require("firebase-admin/database");
const {install} = require("./siteRules");
const {fixture,seed} = require("./siteDemo");
const {manage} = require("../lib/website");
const plans = require("../lib/reservePlans");
const {verifyAdmin} = require("../lib/admin");

function token(uid,provider,ns) {
  const enc = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const iat = Math.floor(Date.now()/1000);
  return enc({alg:"none",typ:"JWT"}) + "." + enc({user_id:uid,sub:uid,iat,
    auth_time:iat,exp:iat+3600,aud:ns,iss:"https://securetoken.google.com/"+ns,
    firebase:{sign_in_provider:provider}}) + ".";
}

async function main() {
  const host = process.env.FIREBASE_DATABASE_EMULATOR_HOST;
  const projectId = "demo-site-"+randomUUID().slice(0,8);
  const url = await install(host,projectId);
  const app = initializeApp({projectId,databaseURL:"http://"+host+"?ns="+projectId});
  const other = initializeApp(app.options,"second");
  try {
    const db = getDatabase(app);
    const root = db.ref("guildDraw");
    const now = new Date("2026-12-16T08:30Z");
    const date = plans.day(now);
    const tomorrow = plans.nextDay(date);
    await root.child("main").set(fixture());
    const denied = async response => assert.ok([401,403].includes(response.status), "write/read allowed");
    for (const [uid,provider] of [["",""],["regular","password"],["member","google.com"],["admin","google.com"]]) {
      const client = (key,method="GET",data,extra={}) =>
        fetch(url("guildDraw/"+key)+(uid ? "&auth="+token(uid,provider,projectId) : ""),
          {method,headers:extra,body:JSON.stringify(data),redirect:"error"});
      const before = await client("main","GET",undefined,{"X-Firebase-ETag":"true"});
      assert.equal(before.status,200);
      assert.ok((await before.json()).members);
      await denied(await client("main","PUT",{}));
      await denied(await client("main","PATCH",{history:null}));
      await denied(await client("main","PUT",{},{"if-match":before.headers.get("etag")}));
      await denied(await client("main/members","DELETE"));
      await denied(await client("main/publicReserve","PUT",{sourceVersion:9999}));
      await denied(await client("main/history","POST",{date}));
      for (const path of ["reserveAuthority","sailingDays","lineSettings","lineBindings",
        "linePendingAnnouncements","lineSchedules","siteWriter"]) {
        await denied(await client(path));
        await denied(await client(path,"PUT",{test:true}));
      }
      console.log("PASS public read; old SDK operations + private paths denied:",uid || "guest");
    }
    const q = (action,version,fields={}) => ({schema:1,requestId:randomUUID(),action,version,...fields});
    const send = async (req,conn=db,uid="admin") => {
      const user = await verifyAdmin("Bearer demo",async () => ({uid,firebase:{sign_in_provider:"google.com"}}),"admin,second");
      return manage(conn,req,user.uid,now);
    };
    const draw = q("draw",0,{date,replaceId:null});
    await assert.rejects(send(draw,db,"member"),{status:403});
    // Drop server transaction before commit. No browser submitted winner/pool
    // survives; a later replay must see either zero results or the stored stamp.
    const interrupted = {ref:key=>key !== "guildDraw" ? db.ref(key) : {
      transaction:async callback=>{
        callback((await root.get()).val());
        throw Error("interrupted-before-commit");
      },
    }};
    await assert.rejects(send(draw,interrupted),/interrupted-before-commit/);
    assert.deepEqual((await root.child("main").get()).val(),fixture());
    assert.equal((await root.child("siteWriter").get()).exists(),false);
    const results = await Promise.allSettled([send(draw),send(draw,getDatabase(other),"second")]);
    assert.equal(results.filter(x=>x.status === "fulfilled").length,1,JSON.stringify(results));
    const winner = results[0].status === "fulfilled" ? "admin" : "second";
    const replay = await send(draw,db,winner);
    const history = (await root.child("main/history").get()).val();
    assert.equal(history.length,1);
    assert.equal(replay.recordId,history[0].id);
    const expected = history[0].memberIdentity.reserves.map(m=>m.memberId);
    await send(q("reserve",1,{date,operation:"filled",queue:expected,expected:expected[0],replaced:""}));
    const edit = q("edit",2,{memberId:"1001",gameName:"new",lineNameHint:"demo"});
    const concurrent = await Promise.allSettled([send(edit),send({...edit,gameName:"other"},getDatabase(other),"second")]);
    assert.equal(concurrent.filter(r=>r.status==="fulfilled").length,1);
    await assert.rejects(send(q("active",2,{memberId:"1002",active:false})));
    console.log("PASS OFF: concurrent draws, stale version, replay, legacy reserve and member contention");
    await seed(db,now);
    const request = q("draw",0,{date:tomorrow,replaceId:null});
    const saved = await send(request);
    assert.deepEqual(await send(request),saved);
    const live = root.child("reserveAuthority/live");
    const original = (await live.get()).val();
    const records = (await root.child("main/history").get()).val();
    assert.equal(records[0].id,original.records[tomorrow].id);
    assert.deepEqual(records[0].memberIdentity.reserves.map(m => m.memberId),original.tomorrowReserveOriginalQueue);
    await assert.rejects(send(q("deleteHistory",1,{ids:[records[1].id]})));
    await root.child("sailingDays/"+date).update({t0:+now-34200000,openAt:+now-1800000});
    const skip = q("reserve",1,{date,operation:"skipped",expected:original.reserveQueue[0],queue:original.reserveQueue,replaced:""});
    const busy = getDatabase(other).ref("guildDraw/reserveAuthority/live/reserveCalls/"+date+"/busy");
    await busy.transaction(()=>"LINE");
    await assert.rejects(send(skip));
    await busy.remove();
    await send(skip);
    await send(skip);
    const after = (await live.get()).val();
    const guest=await (await fetch(url("guildDraw/main/publicReserve"))).json();
    assert.equal(guest.today.slots[0].status,"skipped");
    assert.equal(guest.sourceVersion,after.publicVersion);
    assert.doesNotMatch(JSON.stringify(guest),/nonce|claim|receipt|busy|audit|flight|lineUserId|adminUid/i);
    assert.equal(after.reserveUses.length,1);
    assert.deepEqual((await root.child("main/history/1/reserveUses").get()).val(),after.reserveUses);
    assert.deepEqual(after.frozen,original.frozen);
    // Keep the same active one-hour window for the race.
    const runtime=require("../lib/sailingRuntime");
    const settings=(await root.child("lineSettings").get()).val();
    const line=()=>runtime.command(getDatabase(other),settings,
      {source:{type:"group",groupId:settings.defaultGroupId,userId:"demo"},webhookEventId:"one"},
      {command:"skip",args:"2"},now);
    const web=send(q("reserve",2,{date,operation:"skipped",expected:after.reserveQueue[0],queue:after.reserveQueue,replaced:""}));
    await Promise.all([web.catch(e=>assert.equal(e.status,409)),line()]);
    await line();
    assert.equal((await live.child("reserveUses").get()).val().length,2);
    assert.equal((await root.child("main/history/1/reserveUses").get()).val().length,2);
    console.log("PASS concurrent website skip and LINE skip + redelivery");
    assert.equal((await root.child("main/history/1/lineSendCount").get()).val(),1);
    console.log("PASS ON: atomic private draw, published freeze, LINE lock, replay and exactly one use");
  } finally {
    await Promise.all([deleteApp(app),deleteApp(other)]);
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
