"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {MemoryDb} = require("../testSupportDb");
const {parseBotCommand} = require("../lib/line");
const {day, consume, skip} = require("../lib/reservePlans");
const {renderPendingDraw} = require("../lib/reserveRuntime");
const {consumePendingAnnouncements} = require("../lib/linePendingRuntime");
const {pendingGroupRef} = require("../lib/linePendingAnnouncements");
const {sendWithDrawMentionFallback} = require("../lib/lineDrawMentions");
const runtime = require("../lib/sailingRuntime");
const {setTime, fromDraw, due, at, hm} = require("../lib/sailing");

const D = "2026-12-17";
const now = (time, date = D) => new Date(at(date, time));
const before = time => now(time, "2026-12-16");
const after = time => now(time, "2026-12-18");
const snap = id => ({memberId: String(id), nameSnapshot: "角色" + id});
const draw = {id: "draw17", date: D, lineSentAt: before("16:00").toISOString(), lineSendCount: 1,
  memberIdentity: {captain: snap(1), guardian: snap(2), cabin4: [3,4,5,6,7].map(snap),
    reserves: [8,9,10,11,12].map(snap)}};
const config = {enabled: true, startDate: D, deputies: ["14","15"]};

async function setup(seed = true) {
  const settings = {sailing: {...config}, adminLineUserIds: {admin: true}, defaultGroupId: "G"};
  const members = {}, lineBindings = {};
  for (let i = 1; i <= 30; i++) {
    members[i] = {memberId: String(i), gameName: "角色" + i, active: true};
    lineBindings["b" + i] = {memberId: String(i), lineUserId: "user" + i, lineGroupId: "G"};
  }
  lineBindings.b14.lineUserId = "user13";
  const db = new MemoryDb({guildDraw: {lineBindings, linePersonality: {enabled: false},
    main: {members, presidentMemberId: "13", memberIdentityVersion: 1,
      reservePlanDate: D, reserveQueue: ["8","9","10","11","12"], history: [draw]}}});
  if (seed) await runtime.publish(db, settings, draw, before("16:00"));
  const state = (date = D) => db.value.guildDraw.sailingDays?.[date];
  let seq = 0;
  const items = () => Object.values(pendingGroupRef(db, "G").value()?.items || {});
  const tick = t => runtime.tick(db, settings, t);
  async function run(t, text = "", userId = "user1", options = {}) {
    const event = {source: {type: "group", groupId: options.group || "G", userId},
      type: "message", replyToken: "mock", webhookEventId: options.key || "ev" + ++seq};
    const parsed = parseBotCommand(text);
    const command = parsed && await runtime.command(db, settings, event, parsed, t);
    const payload = [];
    await consumePendingAnnouncements({db, event, now: t, clock: () => options.accepted || t,
      defaultGroupId: "G", normalMessages: command?.message ? [command.message] : [],
      sailing: {command, prepare: (item, key) => runtime.prepare(db, settings, item, key, t),
        finish: (entry, result, ts) => runtime.finish(db, entry, result, ts),
        publish: record => runtime.publish(db, settings, record, t)},
      sendReply: async (messages, _, drawMessages = new Map()) =>
        sendWithDrawMentionFallback({messages, drawMessages, checkGroup: async () => {},
          checkMember: async id => {
            if (options.invalid?.includes(id)) throw Object.assign(new Error(), {lineStatus: 404});
          },
          send: async data => {
            if (options.during) await options.during();
            if (options.fail) throw Object.assign(new Error("mock"), {lineStatus: options.fail});
            payload.push(...data);
          }})});
    return {payload, text: payload.map(m => m.text).join("\n"),
      users: payload.flatMap(m => Object.values(m.substitution || {}).map(x => x.mentionee.userId))};
  }
  return {db, settings, state, tick, items, run};
}

for(const [seconds,kind] of [[28800,"cabin"],[32399,"cabin"],[32400,"opening"],[35999,"opening"],[36000,null],[36001,null]]) {
  test("ten-hour boundary +"+seconds,async()=>{
    const {run,state,tick}=await setup();
    const start=now("09:00");
    await run(start,"!發船時間 立刻");
    const time=new Date(+start+seconds*1000);
    assert.equal(due(state(),time)?.kind||null,kind);
    const result=await run(time,"!補位 2","admin");
    assert.deepEqual(result.users,kind==="opening"?["user9"]:[]);
    await tick(time);
    if(seconds>=36000)assert.equal(state().completedAt,+start+36000000);
  });
}
test("delayed opening uses officers and current rank status only once",async()=>{
  const {run,tick,items,state}=await setup();
  await run(now("09:00"),"!發船時間 現在");
  await tick(now("18:00"));
  await tick(now("18:01"));
  assert.equal(items().filter(x=>x.kind==="opening").length,1);
  await run(now("18:02"),"!補位 2","admin");
  const result=await run(now("18:21"));
  assert.deepEqual(result.users,["user13","user15"]);
  assert.match(result.text,/剩餘約 39 分鐘/);
  assert.match(result.text,/2. 角色9 ｜ 已通知/);
  assert.equal(state().openingSentAt,+now("18:21"));
  await tick(now("18:22"));
  assert.equal((await run(now("18:23"))).text,"");
});
test("opening timeout freezes delivery even across expiry",async()=>{
  const {run,tick,state}=await setup();
  await run(now("09:00"),"!發船時間 立刻");
  await tick(now("18:00"));
  await assert.rejects(run(now("18:10"),"","user1",{fail:"timeout"}));
  assert.equal(state().flight.kind,"opening");
  assert.equal((await run(now("18:11"))).text,"");
  await tick(now("19:01"));
  assert.equal(state().flight.kind,"opening");
  assert.ok(state().completedAt);
});
test("automatic close cancels unclaimed opening and cabin; no auto consumption",async()=>{
  const {run,tick,items,state}=await setup();
  await run(now("09:00"),"!發船時間 立刻");
  for(const time of ["17:00","18:00","19:00"])await tick(now(time));
  assert.deepEqual(items().filter(x=>x.kind!=="departure").map(x=>x.status),["cancelled","cancelled"]);
  assert.ok(!state().used);
  assert.equal((await run(now("19:01"))).text,"");
});

for (const arg of ["9:30","09:30","13:30","14:00","00:00","現在","馬上","立刻",
  "14:01","24:00","25:00","12:60","","12:1","8:00 多餘","-1","9:30:00"]) {
  test("departure validation " + arg, () => {
    const parsed = parseBotCommand("！發船時間 " + arg);
    assert.deepEqual(parsed, parseBotCommand("!發船時間 " + arg));
    const s = fromDraw(draw, config, now("00:00"));
    const result = setTime(s, parsed.args, new Set(["1"]), now("00:00"));
    const ok = ["9:30","09:30","13:30","14:00","00:00","現在","馬上","立刻"].includes(arg);
    assert.equal(Boolean(s.departAt), ok, result);
    assert.ok(result);
  });
}

test("fullwidth only for departure, published ID and start-date gates", () => {
  for (const text of ["！清單","！補位 2","發船時間 9:30"]) assert.equal(parseBotCommand(text), null);
  assert.equal(parseBotCommand("!清單").command, "binding-list");
  for (const change of [{lineSendCount: 0}, {memberIdentity: {}}, {date: "2026-12-15"}]) {
    assert.equal(fromDraw({...draw, ...change}, config, now("10:00")), null);
  }
  const rendered = enabled => renderPendingDraw(draw, {message: {text: "明日\n\n內容"}}, {}, "G", enabled);
  assert.match(rendered(true).message.text, /明日船長.*!發船時間/u);
  assert.doesNotMatch(rendered(false).message.text, /!發船時間/u);
});

test("advance booking, restart, delayed actual acceptance and 8h/9h gates", async () => {
  const {run, tick, items, state} = await setup();
  assert.match((await run(before("16:03"), "!發船時間 現在")).text, /明天/u);
  assert.match((await run(before("16:05"), "!發船時間 10:30")).text, /12\/17/u);
  await tick(now("08:00"));
  assert.equal(items().length, 0);
  await tick(now("10:30"));
  assert.ok(!state().t0);
  const reply = await run(now("10:41"), "", "user9", {accepted: now("10:42")});
  assert.deepEqual(reply.users, ["user13","user15"]);
  assert.match(reply.text, /今日船長：角色1/u);
  assert.equal(state().t0, +now("10:42"));
  await tick(now("18:41"));
  assert.equal(items().length, 1);
  await tick(now("18:42"));
  await tick(now("18:42"));
  assert.equal(items().length, 2);
  const cabin = await run(now("19:27"));
  assert.match(cabin.text, /15 分鐘/u);
  assert.deepEqual(cabin.users, [3,4,5,6,7].map(i => "user" + i));
  assert.match((await run(now("19:41"), "!補位 1", "admin")).text, /19:42/u);
  await tick(now("19:42"));
  assert.equal(state().status, "REPLACEMENT_OPEN");
  assert.ok((await run(now("19:42"), "!補位 1", "admin")).users.includes("user8"));
});

test("takeover is independent of scheduler and carrier", async () => {
  const {run, state, tick} = await setup();
  await tick(now("08:00"));
  assert.deepEqual((await run(now("08:00"))).users, ["user1"]);
  assert.match((await run(now("12:35"), "!發船時間 13:00")).text, /已移交/u);
  const r = await run(now("12:40"), "!發船時間 馬上", "user2");
  assert.match(r.text, /今日船長：角色2/u);
  assert.equal(state().effective, "2");
  assert.equal(hm(state().remindAt), "20:40");
  assert.equal(hm(state().openAt), "21:40");
});

test("12:29 booking keeps captain; 14:08 carrier is valid", async () => {
  const {run, state, tick} = await setup();
  await run(now("12:29"), "!發船時間 14:00");
  await tick(now("12:30"));
  await tick(now("14:01"));
  assert.equal(state().effective, "1");
  const result = await run(now("14:08"));
  assert.doesNotMatch(result.text, /異常/u);
  assert.equal(state().t0, +now("14:08"));
});

test("14:00 last minute allowed, 14:01 escalation only mentions president", async () => {
  const {run, state, tick} = await setup();
  await tick(now("12:30"));
  assert.equal(state().effective, "2");
  await tick(now("14:01"));
  const r = await run(now("14:01"), "!發船時間 現在", "user2");
  assert.match(r.text, /已超過/u);
  assert.match(r.text, /異常/u);
  assert.doesNotMatch(r.text, /請今日守護/u);
  assert.deepEqual(r.users, ["user13"]);
  assert.ok(!state().t0);
  const other = await setup();
  await other.run(new Date(+now("14:00") + 59000), "!發船時間 14:00", "user2");
  assert.ok(other.state().t0);
});

test("no permission by admin, wrong group, missing binding, ambiguous binding", async () => {
  const {db, run, state} = await setup();
  const book = (id, options) => run(now("10:00"), "!發船時間 11:00", id, options);
  await book("admin");
  await book("user2");
  await book("user1", {group: "elsewhere"});
  db.value.guildDraw.lineBindings.other = {lineUserId: "different", memberId: "1", lineGroupId: "G"};
  await book("user1");
  assert.equal(state().revision, 0);
  db.value.guildDraw.lineBindings.other.lineUserId = "user1";
  db.value.guildDraw.lineBindings.b2.lineUserId = "user1";
  await book("user1");
  assert.equal(state().revision, 1);
});

test("rescheduling pending invalidates old notice; claimed and accepted block edits", async () => {
  const {run, state, tick, items} = await setup();
  assert.match((await run(now("09:30"), "!發船時間 09:00")).text, /過去/u);
  await run(now("09:30"), "!發船時間 10:00");
  await tick(now("10:00"));
  const r = await run(now("10:15"), "!發船時間 11:00");
  assert.match(r.text, /調整/u);
  assert.doesNotMatch(r.text, /時間到/u);
  assert.equal(items().find(item => item.kind === "departure").status, "cancelled");
  await tick(now("11:00"));
  await run(now("11:00"), "", "user1", {during: async () => {
    assert.match((await run(now("11:00"), "!發船時間 13:00")).text, /暫時/u);
  }});
  assert.match((await run(now("11:01"), "!發船時間 12:00")).text, /已啟動/u);
  assert.equal(state().t0, +now("11:00"));
});

test("stale morning and immediate departure share one carrier with fallback", async () => {
  const {run, tick} = await setup();
  await tick(now("08:00"));
  const result = await run(now("08:05"), "!發船時間 現在", "user1", {invalid: ["user13"]});
  assert.equal(result.payload.length, 2);
  assert.doesNotMatch(result.text, /早安/u);
  assert.match(result.text, /時間到/u);
  assert.deepEqual(result.users, ["user15"]);
});

for (const fail of [400, 429, 500, "timeout"]) {
  test("delivery failure " + fail + " never fabricates T0", async () => {
    const {run, state} = await setup();
    await assert.rejects(run(now("10:00"), "!發船時間 立刻", "user1", {fail}));
    assert.ok(!state().t0);
    await run(now("10:17"));
    assert.equal(Boolean(state().t0), fail === 400 || fail === 429);
    if (!state().t0) assert.match(state().issue, /核對/u);
  });
}

test("yesterday open after midnight; 8h failure retries; 9h gate not delayed", async () => {
  const {run, tick, state} = await setup();
  await run(now("11:00"), "!發船時間 14:00");
  await tick(now("14:00"));
  await run(now("16:30"));
  await tick(after("00:30"));
  await assert.rejects(run(after("00:30"), "", "user1", {fail: 400}));
  assert.match((await run(after("00:40"))).text, /50 分鐘/u);
  assert.equal(day(state().openAt), "2026-12-18");
  assert.match((await run(after("01:30"), "!補位 +2", "admin")).text, /2026-12-17/u);
});

test("next publication never steals current reminders or reserve calls", async () => {
  const {db, run, tick, settings, state} = await setup();
  await run(now("11:00"), "!發船時間 13:00");
  await tick(now("13:00"));
  await run(now("13:00"));
  await runtime.publish(db, settings, {...draw, date: "2026-12-18", id: "draw18",
    memberIdentity: {...draw.memberIdentity, captain: snap(20)}}, now("16:00"));
  await run(now("16:05"), "!發船時間 10:00", "user20");
  assert.equal(state("2026-12-18").departAt, +after("10:00"));
  await tick(now("21:00"));
  assert.match((await run(now("21:00"))).text, /2026-12-17/u);
  assert.equal((await run(now("22:00"), "!補位 +2", "admin")).users.length, 2);
});

test("reserve order, permissions, counts, deduplication and exhausted list", async () => {
  const {run, tick, state} = await setup();
  assert.match((await run(now("07:00"), "!補位 1", "admin")).text, /尚未啟動/u);
  await run(now("09:00"), "!發船時間 立刻");
  await tick(now("17:00"));
  const call = (count, options) => run(now("18:00"), "!補位 " + (Number.isInteger(count) && count>0 ? "+"+count : count), "admin", options);
  assert.match((await run(now("18:00"), "!補位 1")).text, /僅限/u);
  for (const n of [0,-1,1.5,6,"","3 2"]) assert.match((await call(n)).text, /有效/u);
  const first = await call(2, {key: "repeat"});
  assert.deepEqual(first.users, ["user8","user9"]);
  assert.match(first.text, /儘快上四艙/u);
  assert.doesNotMatch(first.text, /最後提醒/u);
  assert.equal((await call(2, {key: "repeat"})).text, "");
  assert.deepEqual((await call(1)).users, ["user10"]);
  assert.match((await call(3)).text, /僅剩 2/u);
  assert.deepEqual((await call(2)).users, ["user11","user12"]);
  assert.match((await call(1)).text, /自行指派/u);
  assert.equal(Object.keys(state().called).length, 5);
});

test("concurrent reserve, failed reply, website confirmation and pool fairness", async () => {
  const {run, db, state, settings} = await setup();
  const main = db.value.guildDraw.main;
  await run(now("09:00"), "!發船時間 立刻");
  const call = options => run(now("18:00"), "!補位 +2", "admin", options);
  await assert.rejects(call({fail: 400}));
  assert.ok(!state().called);
  const options = {now: now("18:00"), pick: () => 0};
  const first = await call({during: async () => {
    assert.match((await call()).text, /核對/u);
    assert.throws(() => consume(structuredClone(main), options), /核對/u);
  }});
  assert.deepEqual(first.users, ["user8","user9"]);
  assert.deepEqual(main.reserveQueue, ["8","9","10","11","12"]);
  assert.ok(main.reserveCalls[D].called.m8);
  consume(main, {...options, expected: "8"});
  const tomorrow = [...main.tomorrowReserveQueue];
  skip(main, {...options, expected: "9"});
  skip(main, {...options, expected: "10"});
  assert.deepEqual(main.tomorrowReserveQueue, tomorrow);
  assert.deepEqual(main.reserveUsedPool, ["8","9","10"]);
  assert.deepEqual((await call()).users, ["user11","user12"]);
  const view = await runtime.view(db, settings, now("19:00"));
  assert.doesNotMatch(JSON.stringify(view), /user13|adminLineUserIds|lineUserId|replyToken/u);
});

test("disabled, old and unpublished cannot seed; explicit startup record works", async () => {
  const {db, settings, tick, state, run, items} = await setup(false);
  settings.sailing.enabled = false;
  await runtime.publish(db, settings, draw, before("16:00"));
  await tick(now("08:00"));
  await run(now("08:00"), "!發船時間 立刻");
  assert.ok(!state());
  settings.sailing.enabled = true;
  await runtime.publish(db, settings, {...draw, lineSentAt: null}, before("16:00"));
  assert.match((await run(before("16:01"), "!發船時間 09:00")).text, /等候/u);
  settings.sailing.seed = {date: D, index: 0, recordId: draw.id};
  await tick(before("16:05"));
  assert.ok(state());
  await tick(now("08:00"));
  settings.sailing.enabled = false;
  await run(now("08:05"));
  assert.equal(items()[0].status, "pending");
  assert.ok(!state().morningSentAt);
});

test("no new full-main, history or writes in idle ticks; stale midnight departure blocked", async () => {
  const {db, tick, state, run} = await setup();
  const original = db.ref.bind(db);
  db.ref = path => {
    const ref = original(path);
    if (/main$|history/u.test(path)) {
      ref.get = ref.transaction = () => assert.fail(path);
    }
    return ref;
  };
  await tick(now("06:00"));
  assert.equal(db.queues.size, 1);
  await run(now("11:00"), "!發船時間 14:00");
  await tick(now("14:00"));
  assert.ok(!due(state(), after("00:01")));
  await tick(after("00:01"));
  assert.equal((await run(after("00:02"))).text, "");
  assert.ok(state().issue);
});

test("same carrier cannot authorize unpublished draw; settlement authorizes next event", async () => {
  const {db, state, run} = await setup(false);
  const record = db.value.guildDraw.main.history[0];
  delete record.lineSentAt;
  delete record.lineSendCount;
  await pendingGroupRef(db, "G").child("items/draw").set({
    id: "draw", type: "draw", status: "pending", drawRecordId: record.id,
    message: {type: "text", text: "明日公告"}, scheduledFor: before("16:00").toISOString(),
  });
  const carrier = await run(before("16:05"), "!發船時間 09:30");
  assert.match(carrier.text, /等候/u);
  assert.match(carrier.text, /明日公告/u);
  assert.equal(state().revision, 0);
  await run(before("16:06"), "!發船時間 09:30");
  assert.equal(state().revision, 1);
});

test("reserve timeout keeps uncertain lock; same event or next event cannot reuse ranks", async () => {
  const {run, state, db} = await setup();
  await run(now("09:00"), "!發船時間 立刻");
  await assert.rejects(run(now("18:00"), "!補位 1", "admin", {fail: "timeout"}));
  assert.ok(state().issue);
  assert.ok(!state().called);
  assert.ok(db.value.guildDraw.main.reserveCalls[D].busy);
  assert.match((await run(now("18:01"), "!補位 1", "admin")).text, /核對/u);
});

test("two simultaneous reserve commands and two departure carriers", async () => {
  const {run, tick} = await setup();
  await run(now("08:00"), "!發船時間 09:00");
  await tick(now("09:00"));
  const replies = await Promise.all([run(now("09:00")), run(now("09:00"))]);
  assert.equal(replies.filter(r => r.text.includes("時間到")).length, 1);
  const call = () => run(now("18:00"), "!補位 +2", "admin");
  const users = (await Promise.all([call(), call()])).flatMap(r => r.users);
  assert.equal(users.length, new Set(users).size);
  assert.ok(users.includes("user8"));
});

test("late morning superseded by guardian, late cabin reminder expires even with no scheduler", async () => {
  const {run, tick, state} = await setup();
  await tick(now("08:00"));
  await tick(now("12:30"));
  const takeover = await run(now("12:31"));
  assert.deepEqual(takeover.users, ["user2"]);
  await run(now("12:40"), "!發船時間 現在", "user2");
  await tick(now("20:40"));
  assert.equal((await run(now("21:50"))).text, "");
  assert.ok(!state().cabinSentAt);
  assert.equal(state().openAt, +now("21:40"));
});

test("multiple open dates reject; failed officer preflight cannot forge a receipt", async () => {
  const {db, settings, run, state} = await setup();
  delete settings.sailing.deputies;
  await run(now("10:00"), "!發船時間 現在");
  assert.ok(!state().t0);
  settings.sailing.deputies = ["14","15"];
  await run(now("16:30"));
  await runtime.publish(db, settings, {...draw, date: "2026-12-18", id: "18"}, now("16:35"));
  await run(after("00:30"), "!發船時間 現在");
  // Simulate an overlapping imported voyage for ambiguity protection.
  state().t0=+after("00:30");
  state().openAt=+after("09:30");
  assert.match((await run(after("10:00"), "!補位 +2", "admin")).text, /無法確定/u);
  const main = db.value.guildDraw.main;
  main.reservePlanDate = "2026-12-18";
  main.reserveCalls = {[D]: {confirmed: Object.fromEntries(main.reserveQueue.map(id => ["m" + id, "skipped"]))}};
  assert.match((await run(after("10:01"), "!補位 +2", "admin")).text, /2026-12-18/u);
});

test("previous-day website confirmation leaves current queue intact", async () => {
  const {db, run, tick} = await setup();
  const main = db.value.guildDraw.main;
  main.history[0].lineReserveIdentity = draw.memberIdentity.reserves;
  await run(now("11:00"), "!發船時間 14:00");
  await tick(now("14:00"));
  await run(now("16:30"));
  await run(after("01:30"), "!補位 +2", "admin", {invalid: ["user8","user9"]});
  main.reservePlanDate = "2026-12-18";
  main.reserveQueue = ["17","18","19","20","21"];
  const options = {previousDate: D, now: after("01:40"), pick: () => 0};
  consume(main, {...options, expected: "8"});
  skip(main, {...options, expected: "9"});
  assert.deepEqual(main.reserveQueue, ["17","18","19","20","21"]);
  assert.deepEqual(main.reserveUsedPool, ["8","9"]);
  assert.equal(main.reserveUses[0].date, D);
});

test("confirmed T0 survives off/on and republication", async () => {
  const {run, settings, db, state, tick} = await setup();
  await run(now("10:00"), "!發船時間 10:00");
  settings.sailing.enabled = false;
  await tick(now("18:00"));
  settings.sailing.enabled = true;
  await runtime.publish(db, settings, draw, now("18:05"));
  assert.equal(state().t0, +now("10:00"));
  assert.ok(!state().cabinSentAt);
});

test("private receipt survives lost public projection; admin sees stuck or missing marker", async () => {
  const {run, settings, db, state} = await setup();
  await run(now("09:00"), "!發船時間 立刻");
  await run(now("18:00"), "!補位 1", "admin");
  const issue = async () => (await runtime.view(db, settings, now("18:01")))[0].issue;
  db.value.guildDraw.main.reserveCalls[D] = {busy: true};
  assert.match(await issue(), /補位鎖/u);
  delete db.value.guildDraw.main.reserveCalls;
  assert.match(await issue(), /缺少已呼叫/u);
  assert.deepEqual((await run(now("18:02"), "!補位 +1", "admin")).users, ["user9"]);
  assert.ok(state().called.m8);
});
