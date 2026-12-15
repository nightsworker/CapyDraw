"use strict";

const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {initializeApp, deleteApp} = require("firebase-admin/app");
const {getDatabase} = require("firebase-admin/database");
const {consumePendingAnnouncements} = require("../lib/linePendingRuntime");
const {pendingGroupRef} = require("../lib/linePendingAnnouncements");
const {drawClaimKey} = require("../lib/drawLineDelivery");

async function main() {
  const host = process.env.FIREBASE_DATABASE_EMULATOR_HOST;
  assert.match(host || "", /^127\.0\.0\.1:\d+$/u);
  const projectId = "demo-draw-" + randomUUID().slice(0, 8);
  const apps = ["writer","cold","race"].map(name => initializeApp({
    projectId, databaseURL: "http://" + host + "?ns=" + projectId,
  }, name));
  try {
    const [a,b,c] = apps.map(app => getDatabase(app));
    const draw = {id:"record", date:"2026-12-16", captain:"A", guardian:"B", cabin4:["C"]};
    const history = db => db.ref("guildDraw/main/history");
    const group = db => pendingGroupRef(db,"G");
    const ref = db => db.ref("guildDraw/lineSchedules/drawClaims/" + drawClaimKey(draw.id));
    const item = {id:"p1",type:"draw",status:"pending",drawRecordId:draw.id,
      scheduledFor:new Date().toISOString(),message:{type:"text",text:"mock"}};
    const setup = async () => {
      await a.ref("guildDraw").set({main:{history:[draw]}});
      await group(a).child("items/p1").set(item);
    };
    let replies = 0;
    const log = [];
    const run = (db,sendReply = async () => { replies++; },extra={}) => consumePendingAnnouncements({
      logSettlement:data=>log.push(data),...extra,
      db, defaultGroupId:"G", sendReply,
      event:{type:"message",webhookEventId:randomUUID(),replyToken:"mock",source:{type:"group",groupId:"G"}},
    });
    await setup();
    assert.equal((await history(b).get()).val()[0].id,draw.id);
    const seen = [];
    const legacy = await history(b).child("0").transaction(current => {
      seen.push(current);
      if (!current || typeof current !== "object") return;
      return {...current,lineSendCount:1};
    });
    assert.deepEqual(seen,[null]);
    assert.equal(legacy.committed,false);
    console.log("PASS legacy: history.get saw record; cold callback null, committed=false");
    const {retrySettlement} = require("../lib/drawReplySettlement");
    const {markDrawPublished} = require("../lib/drawLineDelivery");
    const {isDrawPublishedToLine} = require("../lib/drawKnowledge");
    const {audit} = require("./auditDrawSettlement");
    const value = async r => (await r.get()).val();
    const row = () => value(history(a).child("0"));
    const first = await run(c);
    assert.deepEqual(first.warnings,[]);
    assert.equal((await value(ref(a))).status,"sent");
    assert.ok(isDrawPublishedToLine(await row()));
    await Promise.all([retrySettlement(b,draw.id),retrySettlement(c,draw.id)]);
    assert.equal((await row()).lineSendCount,1);
    assert.equal(replies,1);
    console.log("PASS cold Reply, committed publication, duplicate concurrent retries, AI");
    await assert.rejects(markDrawPublished(history(b).child("99"),{recordId:"missing",drawDate:draw.date}));
    assert.equal(await value(history(a).child("99")),null);
    await setup();
    await assert.rejects(run(b,async()=>{throw Error("mock failure");}));
    assert.ok(!isDrawPublishedToLine(await row()));
    assert.equal((await value(ref(a))).status,"failed");
    console.log("PASS missing record and rejected LINE never published");
    await setup();
    const other = {...draw,id:"other"};
    const moved = await run(b,async()=>{
      replies++;
      await a.ref("guildDraw/main").set({history:[other,draw]});
    });
    assert.deepEqual(moved.warnings,["publication-failed"]);
    assert.ok(log.some(x=>x.stage==="history" && !x.committed && x.recoveryRequired));
    assert.equal((await value(ref(a))).status,"publication-pending");
    assert.ok(!isDrawPublishedToLine(await row()));
    await ref(a).update({leaseUntil:1});
    await group(a).child("items/p2").set({...item,id:"p2"});
    await run(c);
    assert.equal(replies,2);
    await retrySettlement(c,draw.id);
    assert.equal((await value(history(a).child("1"))).lineSendCount,1);
    assert.ok(!isDrawPublishedToLine(await row()));
    await a.ref("guildDraw/main").set({history:[draw]});
    assert.ok(!isDrawPublishedToLine(await row()));
    await retrySettlement(b,draw.id);
    assert.equal((await row()).lineSendCount,1);
    assert.equal(replies,2);
    console.log("PASS reordered history, expired lease, legacy overwrite, DB-only recovery");
    await setup();
    await Promise.all([run(b),run(c)]);
    assert.equal(replies,3);
    assert.equal((await row()).lineSendCount,1);
    const before = await value(a.ref("guildDraw"));
    const input = {history:before.main.history,groups:before.linePendingAnnouncements,
      group:Object.keys(before.linePendingAnnouncements)[0],claims:before.lineSchedules.drawClaims,runs:{},logs:[]};
    assert.equal(audit(input)[0].category,"D");
    assert.ok(!audit(input)[0].proposed);
    assert.ok(!audit({...input,history:[draw],groups:{}})[0].proposed);
    assert.deepEqual(await value(a.ref("guildDraw")),before);
    console.log("PASS two concurrent webhooks, audit read-only, complete and uncertain excluded");
    await setup();
    const original = await value(a.ref("guildDraw/main"));
    await Promise.all([run(c),a.ref("guildDraw/main").set(original)]);
    await retrySettlement(b,draw.id);
    assert.equal((await row()).lineSendCount,1);
    assert.equal(replies,4);
    console.log("PASS concurrent whole main.set and settlement");
    await setup();
    const {sendWithDrawMentionFallback} = require("../lib/lineDrawMentions");
    const {parseBotCommand} = require("../lib/line");
    assert.equal(parseBotCommand("!清單").command,"binding-list");
    assert.equal(parseBotCommand("代!"),null);
    const normal = {type:"text",text:"list"};
    await run(b,(messages,_diagnostics,drawMessages)=>sendWithDrawMentionFallback({
      messages,drawMessages,checkGroup:async()=>{},
      checkMember:async()=>{throw Object.assign(new Error("left"),{lineStatus:404});},
      send:async payload=>{
        assert.deepEqual(payload[0],normal);
        assert.ok(!payload[1].text.includes("{mention0}"));
        replies++;
      },
    }),{normalMessages:[normal],renderDraw:(_r,i)=>({...i,mentionFallbacks:{mention0:"A"},
      message:{type:"textV2",text:"captain {mention0}",substitution:{
        mention0:{type:"mention",mentionee:{type:"user",userId:"mock"}},
      }}})});
    assert.equal(replies,5);
    assert.equal((await row()).lineSendCount,1);
    console.log("PASS parser, normal reply + invalid mention downgrade");
    await setup();
    await group(a).child("items/older").set({...item,id:"older",status:"sent",sentAt:item.scheduledFor});
    await ref(a).set({status:"sending",owner:"reply",leaseUntil:1});
    await run(b);
    assert.equal(replies,5);
    assert.equal((await group(a).child("items/p1/status").get()).val(),"cancelled");
    console.log("PASS legacy delivery evidence blocks fresh pending after lease expiry");
  } finally {
    await Promise.all(apps.map(app => deleteApp(app)));
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
