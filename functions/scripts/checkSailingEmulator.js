"use strict";

// Standalone integration check. Uses only a disposable loopback namespace.
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {initializeApp, deleteApp} = require("firebase-admin/app");
const {getDatabase} = require("firebase-admin/database");
const runtime = require("../lib/sailingRuntime");
const {consumePendingAnnouncements} = require("../lib/linePendingRuntime");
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
    assert.equal(stuck.nextDueAt, 0);
    assert.ok(!stuck.t0);
    const later = new Date(+tomorrow + 120000);
    await runtime.tick(b, settings, later);
    const normal = {message: {type: "text", text: "normal reply"}};
    const result = await reply(b, normal, later);
    assert.deepEqual(result.messages, [normal.message]);
    assert.match((await runtime.view(b, settings, later)).find(s => s.date === stuck.date).issue, /核對/u);
    console.log("PASS post-200 missing T0, no resend after lease, visible warning, normal reply");
  } finally {
    await Promise.all(apps.map(app => deleteApp(app)));
  }
}

main().catch(err => { console.error(err); process.exitCode = 1; });
