"use strict";

// Standalone integration check. Uses only a disposable loopback namespace.
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {initializeApp, deleteApp} = require("firebase-admin/app");
const {getDatabase} = require("firebase-admin/database");
const runtime = require("../lib/sailingRuntime");
const {consumePendingAnnouncements} = require("../lib/linePendingRuntime");
const {pendingGroupRef} = require("../lib/linePendingAnnouncements");
const {renderPendingDraw} = require("../lib/reserveRuntime");
const {consume} = require("../lib/reservePlans");
const {parseBotCommand} = require("../lib/line");

async function main() {
  const host = process.env.FIREBASE_DATABASE_EMULATOR_HOST;
  assert.match(host || "", /^127\.0\.0\.1:\d+$/u);
  const projectId = "demo-sail-" + randomUUID().slice(0, 8);
  const apps = ["a", "b"].map(name => initializeApp({
    projectId, databaseURL: "http://" + host + "?ns=" + projectId,
  }, name));
  try {
    const [a, b] = apps.map(app => getDatabase(app));
    const D = "2026-12-17";
    const t = time => new Date(D + "T" + time + ":00+08:00");
    const snap = id => ({memberId: String(id), nameSnapshot: "Test" + id});
    const draw = {id: "17", date: D, lineSentAt: t("00:00").toISOString(), lineSendCount: 1,
      memberIdentity: {captain: snap(1), guardian: snap(2), cabin4: [3,4,5,6,7].map(snap),
        reserves: [8,9,10,11,12].map(snap)}};
    const settings = {defaultGroupId: "G", adminLineUserIds: {admin: true},
      sailing: {enabled: true, startDate: D, deputies: ["14"]}};
    const mainRef = a.ref("guildDraw/main");
    const ref = a.ref("guildDraw/sailingDays/" + D);
    const row = mainRef.child("reserveCalls/" + D);
    const legacy = {presidentMemberId: "13", reservePlanDate: D,
      reserveQueue: ["8","9","10","11","12"], history: [draw]};
    await mainRef.set(legacy);
    await a.ref("guildDraw/lineBindings/b").set({memberId: "1", lineUserId: "admin", lineGroupId: "G"});
    await runtime.publish(a, settings, draw, t("07:00"));
    await runtime.tick(a, settings, t("08:00"));
    const event = () => ({type: "message", webhookEventId: randomUUID(), replyToken: "mock",
      source: {type: "group", groupId: "G", userId: "admin"}});
    const book = (db, text, now) => runtime.command(db, settings, event(), parseBotCommand(text), now);
    const cmd = await book(b, "!發船時間 立刻", t("09:00"));
    const reply = (db, command, now, interrupt = false) => consumePendingAnnouncements({
      db, event: event(), defaultGroupId: "G", normalMessages: command ? [command.message] : [],
      now, clock: () => now,
      sailing: {command, prepare: (item, key) => runtime.prepare(db, settings, item, key, now),
        finish: async (entry, result, ts) => {
          if (interrupt) throw Error("simulated post-acceptance outage");
          await runtime.finish(db, entry, result, ts);
        }},
      sendReply: async messages => {
        assert.ok(messages.length <= 5);
        assert.doesNotMatch(JSON.stringify(messages), /早安/u);
        return {status: 200};
      },
    });
    await reply(b, cmd, t("09:00"));
    assert.equal((await ref.child("t0").get()).val(), +t("09:00"));
    console.log("PASS cold SDK, stale morning, merged Reply, T0");
    await runtime.publish(a, settings, {...draw, id: "18", date: "2026-12-18"}, t("16:00"));
    settings.sailing.enabled = false;
    await runtime.tick(a, settings, t("17:00"));
    assert.equal((await ref.child("queued/kind").get()).val(), "departure");
    settings.sailing.enabled = true;
    await runtime.tick(b, settings, t("17:00"));
    await reply(a, null, t("17:05"));
    assert.equal((await ref.child("cabinSentAt").get()).val(), +t("17:05"));
    console.log("PASS flag OFF/ON, overlapping dates");
    const calls = await Promise.all([a,b].map(db => book(db, "!補位 1", t("18:00"))));
    assert.equal(calls.filter(c => c.date).length, 1);
    const entry = calls.find(c => c.date);
    let blocked = false;
    await mainRef.transaction(state => {
      if (!state) return null;
      try { consume(state, {expected: "8", now: t("18:00")}); }
      catch (e) { assert.match(e.message, /核對/u); blocked = true; return; }
      return state;
    });
    assert.ok(blocked);
    console.log("PASS concurrent claims and website transaction guard");
    const outcome = await reply(b, entry, t("18:01"), true);
    assert.deepEqual(outcome.warnings, ["sailing-settlement"]);
    assert.ok((await ref.child("flight").get()).exists());
    assert.equal((await row.child("busy").get()).val(), true);
    await mainRef.set(legacy);
    assert.equal((await row.get()).exists(), false);
    assert.ok(!(await book(a, "!補位 1", t("18:02"))).date);
    console.log("PASS reproduced stale set removing busy; private flight blocks repeat");
    const tomorrow = new Date("2026-12-18T09:00:00+08:00");
    const next = a.ref("guildDraw/sailingDays/2026-12-18");
    const instant = await book(a, "!發船時間 現在", tomorrow);
    const accepted = await reply(a, instant, tomorrow, true);
    assert.deepEqual(accepted.warnings, ["sailing-settlement"]);
    assert.equal(accepted.sentPending.length, 1);
    const stuck = (await next.get()).val();
    assert.equal(stuck.flight.kind, "departure");
    const receipt = require("../lib/linePendingAnnouncements").pendingGroupRef(a, "G")
      .child("items/" + stuck.flight.pendingId + "/awaitingSettlement");
    assert.equal((await receipt.get()).val(), true);
    assert.equal(stuck.nextDueAt, 0);
    assert.ok(!stuck.t0);
    const later = new Date(+tomorrow + 120000);
    await runtime.tick(b, settings, later);
    const normal = {message: {type: "text", text: "normal reply"}};
    const result = await reply(b, normal, later);
    assert.deepEqual(result.messages, [normal.message]);
    assert.match((await runtime.view(b, settings, later)).find(s => s.date === stuck.date).issue, /核對/u);
    console.log("PASS post-200 missing T0, no resend after lease, visible warning, normal reply");
    const admin = require("../lib/sailingAdmin");
    const auth = require("../lib/reserveAuthority");
    const correction = {date: stuck.date, action: "sent", reason: "mock HTTP receipt",
      revision: stuck.revision, key: stuck.flight.key, time: +tomorrow};
    const preview = await admin.manage(a, settings, correction, "tester", later);
    correction.token = preview.token;
    await admin.manage(b, settings, correction, "tester", later);
    assert.ok(!(await receipt.get()).exists());
    assert.equal((await next.child("t0").get()).val(), +tomorrow);
    assert.ok((await admin.manage(a, settings, correction, "tester", later)).alreadyApplied);
    console.log("PASS repair post-200 receipt, original T0, idempotent audit");

    // Use a fresh date for cutover. The previous legacy scenario is isolated.
    const date = "2026-12-19";
    const when = time => new Date(date + "T" + time + ":00+08:00");
    const members = Object.fromEntries(Array.from({length: 32}, (_, i) =>
      [String(i + 1), {memberId: String(i + 1), gameName: "M" + (i + 1), active: true}]));
    const record = {...draw, date, id: "new", lineReserveIdentity: draw.memberIdentity.reserves};
    const tomorrowIds = ["16","17","18","19","20"];
    const future = {...record, date: "2026-12-20", id: "future", lineReserveIdentity: tomorrowIds.map(snap)};
    const fixture = {...legacy, members, memberIdentityVersion: 1, reservePoolVersion: 2,
      reservePlanDate: date, reserveOriginalQueue: legacy.reserveQueue, reserveQueue: legacy.reserveQueue.slice(1),
      tomorrowReserveDate: future.date, tomorrowReserveQueue: tomorrowIds, tomorrowReserveOriginalQueue: tomorrowIds,
      reservePool: Object.keys(members).filter(id => !["8","13"].includes(id)), reserveUsedPool: ["8"],
      reserveUses: [{date, memberId: "8", action: "skipped", member: "M8"}], history: [record, future]};
    await mainRef.set(fixture);
    const dry = await auth.migrate(a, null, when("08:00"));
    const live = a.ref("guildDraw/reserveAuthority/live");
    assert.ok(!(await live.get()).exists());
    await auth.migrate(b, dry.fingerprint, when("08:00"));
    assert.ok((await auth.migrate(a, dry.fingerprint, when("08:00"))).existing);
    settings.privateReserve = true;
    const migrated = (await live.get()).val();
    const publicRef=mainRef.child("publicReserve");
    const initialView=(await publicRef.get()).val();
    assert.deepEqual(initialView.today.slots.map(s=>s.memberId),fixture.reserveOriginalQueue);
    assert.deepEqual(initialView.tomorrow.slots.map(s=>s.memberId),tomorrowIds);
    assert.equal(initialView.today.slots[0].status,"skipped");
    assert.deepEqual(initialView.available,fixture.reservePool);
    assert.deepEqual(initialView.used,fixture.reserveUsedPool);
    console.log("MIGRATION bytes",Buffer.byteLength(JSON.stringify(initialView)),Buffer.byteLength(JSON.stringify(migrated)));
    for (const k of ["reservePool","reserveUsedPool","reserveUses","reserveQueue","tomorrowReserveQueue"]) {
      assert.deepEqual(migrated[k], fixture[k]);
    }
    await mainRef.set({...fixture, reserveUses: [], reserveQueue: legacy.reserveQueue, reserveUsedPool: []});
    assert.deepEqual((await live.get()).val(), migrated);
    await mainRef.child("members/9/active").set(false);
    assert.ok((await auth.reviewInputs(b)).changed.includes("9"));
    await runtime.publish(a, settings, record, when("08:00"));
    const go = await book(b, "!發船時間 立刻", when("09:00"));
    await reply(a, go, when("09:00"));
    const call = await book(a, "!補位 +1 " + date, when("18:00"));
    assert.equal(call.date, date, call.message.text);
    assert.match(call.message.text, /Test9/u);
    await mainRef.set(fixture);
    for (const action of ["filled", "skipped"]) {
      await assert.rejects(auth.operate(b, {action, date, expected: "9"}, when("18:00")), /鎖定/u);
    }
    await reply(b, call, when("18:01"));
    assert.equal((await publicRef.child("today/slots/1/status").get()).val(),"called");
    await auth.operate(b, {action: "filled", date, expected: "9"}, when("18:02"));
    await mainRef.set({...fixture, reserveUses: []});
    const again = await book(a, "!補位 +1", when("18:03"));
    assert.match(again.message.text, /Test10/u);
    await reply(b, again, when("18:03"));
    const frozen = await auth.resolve(b, future, when("18:04"));
    await assert.rejects(auth.resolve(b, {...future, memberIdentity:{...future.memberIdentity,
      captain:snap("31")}}, when("18:04")), /不允許/u);
    assert.deepEqual(frozen.memberIdentity.reserves.map(x => x.memberId), tomorrowIds);
    assert.deepEqual((await live.child("reserveUsedPool").get()).val(), ["8", "9"]);
    const publicFuture = mainRef.child("history/1");
    await publicFuture.set({id:future.id, date:future.date, memberIdentity:future.memberIdentity});
    const sendTime = when("18:05");
    const itemRef = pendingGroupRef(a, "G").child("items/future");
    await itemRef.set({id:"future", type:"draw", drawRecordId:future.id, status:"pending",
      scheduledFor:sendTime.toISOString(), message:{type:"text", text:"mock"}});
    let sends = 0;
    const [web, line, announcement] = await Promise.allSettled([
      auth.operate(b, {action:"skipped", date, expected:"10"}, when("18:05")),
      book(a, "!補位 +1", when("18:05")),
      consumePendingAnnouncements({db:b, event:event(), defaultGroupId:"G", now:sendTime, clock:() => sendTime,
        renderDraw:async (r, item) => renderPendingDraw(await auth.resolve(b, r, sendTime), item, {}, "G"),
        sailing:{publish:async () => { throw Error("simulated voyage outage"); }},
        sendReply:async () => { sends++; return {status:200}; }}),
    ]);
    if (announcement.status === "rejected") throw announcement.reason;
    assert.deepEqual(announcement.value.warnings, ["sailing-initialization-failed"]);
    const voyage = runtime.dayRef(a, future.date);
    assert.ok(!(await voyage.get()).exists());
    const published = (await publicFuture.get()).val();
    assert.equal(published.lineSendCount, 1);
    // Cold clients, no cached state from either the sender or the operator.
    const fresh = ["restart1","restart2"].map(name => initializeApp({
      projectId, databaseURL: "http://" + host + "?ns=" + projectId,
    }, name));
    apps.push(...fresh);
    const recoveries = await Promise.all(fresh.map(app => getDatabase(app)).map(db =>
      runtime.recoverPublication(db, settings, future.id, future.date, null, sendTime)));
    assert.deepEqual(recoveries.map(r => r.status).sort(), ["created", "existing"]);
    assert.deepEqual((await voyage.child("reserves").get()).val(), tomorrowIds);
    assert.deepEqual((await itemRef.child("reserveSnapshot/identity").get()).val(), published.lineReserveIdentity);
    assert.deepEqual((await publicFuture.get()).val(), published);
    assert.equal(sends, 1);
    console.log("PASS cross-date Reply vs reserve, failed hook, concurrent DB-only voyage recovery");
    if (web.status === "rejected") assert.match(web.reason.message, /鎖定/u);
    assert.equal(line.status, "fulfilled");
    assert.match(line.value.message.text, /Test11/u);
    await reply(b, line.value, when("18:06"));
    assert.equal((await live.child("reserveUses").get()).val().filter(u => u.memberId === "10").length,
      web.status === "fulfilled" ? 1 : 0);
    console.log("PASS simultaneous website skip and LINE call");
    const midnight = new Date("2026-12-20T00:00:00+08:00");
    await auth.sync(a, midnight);
    assert.equal((await publicRef.child("today/date").get()).val(),future.date);
    assert.deepEqual((await live.child("reserveQueue").get()).val(), tomorrowIds);
    await runtime.tick(b, settings, midnight);
    assert.equal((await a.ref("guildDraw/sailingDays/" + date + "/status").get()).val(), "COMPLETED");
    console.log("PASS migration, stale set, private lock, website consume, frozen list, rollover, completion");
    console.log("Live bytes", Buffer.byteLength(JSON.stringify((await live.get()).val())));
    const manualTime = new Date("2026-12-20T16:30:00+08:00");
    const checkTime = new Date("2026-12-20T17:00:00+08:00");
    await runtime.publish(a, settings, published, checkTime);
    const manual = {date:future.date, action:"manual", reason:"fixture", time:+manualTime};
    const plan = await admin.manage(b, settings, manual, "tester", checkTime);
    await admin.manage(a, settings, {...manual, token:plan.token}, "tester", checkTime);
    const cross = a.ref("guildDraw/sailingDays/" + future.date);
    assert.equal((await cross.child("openAt").get()).val(),Date.parse("2026-12-21T01:30:00+08:00"));
    await runtime.tick(b, settings, new Date("2026-12-22T00:00:00+08:00"));
    assert.equal((await cross.child("status").get()).val(),"COMPLETED");
    const completed = (await cross.get()).val();
    assert.equal((await runtime.recoverPublication(b, settings, future.id, future.date, null, checkTime)).status,
      "existing");
    assert.deepEqual((await cross.get()).val(), completed);
    assert.equal(completed.completedAt,+manualTime+36000000);
    assert.equal((await publicRef.child("today/closed").get()).val(),true);
    console.log("PASS manual T0, cross-midnight opening and ten-hour close");
  } finally {
    await Promise.all(apps.map(app => deleteApp(app)));
  }
}

main().catch(err => { console.error(err); process.exitCode = 1; });
