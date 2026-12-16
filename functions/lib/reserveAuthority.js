"use strict";

const crypto = require("node:crypto");
const plans = require("./reservePlans");
const publicView = require("./publicReserve");
const {validDate} = require("./sailing");
const {isDrawPublishedToLine} = require("./drawKnowledge");
const {createHistoryMemberSnapshot, memberPlayerName} = require("./memberIdentity");

const root = "guildDraw/reserveAuthority";
const fields = ["reservePool", "reserveUsedPool", "reservePoolVersion", "reserveQueue",
  "reserveOriginalQueue", "reservePlanDate", "reserveSyncMarker", "tomorrowReserveQueue",
  "tomorrowReserveOriginalQueue", "tomorrowReserveDate", "tomorrowReserveSignature", "reserveUses", "reserveCalls"];
const read = async ref => (await ref.get()).val();
const base = (db, settings) => db.ref(settings.privateReserve ? root + "/live" : "guildDraw/main");
const row = (db, settings, date) => base(db, settings).child("reserveCalls/" + date);
const pick = (source, keys) => Object.fromEntries(keys.filter(k => source[k] !== undefined && source[k] !== null).map(k => [k, source[k]]));
const digest = data => crypto.createHash("sha256").update(JSON.stringify(data)).digest("hex");
function check(condition, message) {
  if (!condition) throw Object.assign(new Error(message), {status: 409});
}

function sameRoster(a, b) {
  const ids = ({captain, guardian, cabin4} = {}) =>
    [captain, guardian, ...(cabin4 || [])].map(m => m?.memberId);
  return a?.id === b.id && a?.date === b.date &&
    digest(ids(a.memberIdentity)) === digest(ids(b.memberIdentity));
}

function compact(record) {
  const identity = record.memberIdentity || {};
  return {id: record.id, date: record.date, cabin4: record.cabin4 || [],
    memberIdentity: pick(identity, ["captain", "guardian", "cabin4"])};
}

// Only the one-time import reads legacy history. Never consume it again as
// pool state; immutable archive and rolling transaction state are separate.
async function migrate(db, expected, now = new Date()) {
  const ref = db.ref(root);
  const prior = await read(ref.child("live/version"));
  if (prior) {
    await publicView.reconcile(db,now,true);
    const live=await read(ref.child("live"));
    const shown=await read(db.ref("guildDraw/main/publicReserve"));
    check(live.publicVersion && shown?.sourceVersion===live.publicVersion &&
      shown.today?.date===plans.day(now),"請核對公開投影版本及日期。");
    return {ready: true, existing: true};
  }
  const keys = [...fields, "history", "reservePlans"];
  const data = await Promise.all(keys.map(k => read(db.ref("guildDraw/main/" + k))));
  const source = Object.fromEntries(keys.map((k, i) => [k, data[i]]));
  const today = plans.day(now);
  const tomorrow = plans.nextDay(today);
  const yesterday = plans.nextDay(today, -1);
  check(source.reservePoolVersion === plans.POOL_VERSION && source.reservePlanDate === today &&
    source.tomorrowReserveDate === tomorrow, "先確認補位版本及今日、明日日期。");
  const live = {...pick(source, fields), version: 1, records: {}, reserveCalls: {}, frozen: {}};
  const all = [...(live.reservePool || []), ...(live.reserveUsedPool || [])];
  check(all.length && all.every(id => /^\d+$/u.test(id)) && new Set(all).size === all.length,
    "補位池缺漏、重複或不是 Member ID。");
  const history = Object.values(source.history || {}).filter(Boolean);
  const uses = source.reserveUses || [];
  const archive = {legacy: pick(source, [...fields, "reservePlans"]), records: {}};
  live.reserveUses = uses.filter(x => x.date >= yesterday);
  for (const r of history) {
    if (!validDate(r.date)) continue;
    if (r.reserveUses || r.lineReserveIdentity || r.reserves) {
      archive.records[digest([r.date, r.id])] = pick(r, ["id", "date", "reserveUses", "reserves",
        "reserveRemaining", "lineReserves", "lineReserveIdentity"]);
    }
    if (r.date < yesterday || r.date > tomorrow) continue;
    check(!live.records[r.date], "同日期抽籤不唯一。");
    live.records[r.date] = compact(r);
    if (isDrawPublishedToLine(r)) {
      const ids = (r.lineReserveIdentity || r.memberIdentity?.reserves || []).map(x => x.memberId);
      check(ids.length && ids.length <= 5 && new Set(ids).size === ids.length &&
        ids.every(id => /^\d+$/u.test(id)), "已發布名單缺少 Member ID 或順位重複。");
      live.frozen[r.date] = ids;
      if (r.date !== yesterday) {
        const original = r.date === today ? live.reserveOriginalQueue : live.tomorrowReserveOriginalQueue;
        check(digest(ids) === digest(original || []), "已發布補位順位不符。");
      }
    }
  }
  for (const date of [yesterday, today, tomorrow]) {
    const calls = live.reserveCalls[date] = source.reserveCalls?.[date] || {};
    check(!calls.busy, "尚有補位未結案。");
    for (const use of [...live.reserveUses.filter(u => u.date === date),
      ...(history.find(r => r.date === date)?.reserveUses || [])]) {
      check(/^\d+$/u.test(use.memberId), "近期補位紀錄缺 Member ID。");
      calls.confirmed ||= {};
      const previous = calls.confirmed["m" + use.memberId];
      const action = use.action || "filled";
      check(["filled", "skipped"].includes(action) && (!previous || previous === action), "補位確認紀錄衝突。");
      calls.confirmed["m" + use.memberId] = action;
    }
  }
  const expectedQueue = (live.reserveOriginalQueue || []).filter(id =>
    !live.reserveCalls[today].confirmed?.["m" + id]);
  check(digest(expectedQueue) === digest(live.reserveQueue || []), "今日已處理順位與剩餘名單不符。");
  live.inputs = await context(db);
  check(all.every(id => live.inputs.members[id]), "補位池有未知會員。");
  const fingerprint = digest({live, archive});
  const summary = {fingerprint, uses: uses.length, pool: all.length, records: Object.keys(archive.records).length};
  if (!expected) return {...summary, dryRun: true};
  check(expected === fingerprint, "遷移預覽已過期。");
  publicView.bump(live);
  const tx = await ref.transaction(current => current ? undefined : {live, archive, fingerprint});
  check(tx.committed, "已有資料，禁止覆蓋。");
  const saved=await publicView.publish(db,live,now);
  check(saved?.snapshot.val()?.sourceVersion===live.publicVersion,"公開補位投影尚未就緒。");
  return {...summary, ready: true};
}

async function unlock(db, date, key, ids, now) {
  const tx = await db.ref(root+"/live").transaction(live => {
    if (live === null) return null;
    const r=live?.reserveCalls?.[date];
    if (!r || r.busy !== key) return;
    delete r.busy;
    for (const id of ids) {
      r.called ||= {};
      r.called["m" + id] = +now;
    }
    return ids.length ? publicView.bump(live) : live;
  });
  check(tx.committed, "補位鎖已變更。");
  if(ids.length) {
    // Notification is already settled. A failed display write must not turn
    // a confirmed delivery into a new LINE attempt or strand its repair lock.
    await publicView.publish(db,tx.snapshot.val(),now)
      .catch(()=>console.warn("Reserve projection awaiting version reconciliation"));
  }
}

async function context(db) {
  const keys = ["members", "presidentMemberId", "memberIdentityVersion", "roleWeekdayRestrictions",
    "cabin4ExcludedMembers"];
  const values = await Promise.all(keys.map(k => read(db.ref("guildDraw/main/" + k))));
  check(values[0] && values[1] && values[2], "會員主檔尚未就緒。");
  values[0] = Object.fromEntries(Object.entries(values[0]).filter(([, member]) => member));
  return Object.fromEntries(keys.map((k, i) => [k, values[i]]).filter(([,v]) => v !== null && v !== undefined));
}

async function reviewInputs(db, fingerprint) {
  const inputs = await context(db);
  const ref = db.ref(root + "/live");
  const before = await read(ref.child("inputs"));
  check(before, "尚未完成遷移");
  const hash = digest([before, inputs]);
  const changed = Object.keys({...before.members, ...inputs.members}).filter(id =>
    JSON.stringify(before.members[id]) !== JSON.stringify(inputs.members[id]));
  const settings = ["presidentMemberId", "roleWeekdayRestrictions", "cabin4ExcludedMembers"]
    .filter(k => JSON.stringify(before[k]) !== JSON.stringify(inputs[k]));
  if (!fingerprint) return {fingerprint: hash, changed, settings};
  check(hash === fingerprint, "設定已變更，請重新預覽");
  const tx = await ref.transaction(live => {
    if (live === null) return null;
    if (digest(live.inputs) !== digest(before) || Object.values(live.reserveCalls || {}).some(x => x.busy)) return;
    return publicView.bump({...live, inputs});
  });
  check(tx.committed && tx.snapshot.val(), "設定衝突或補位正在處理");
  await publicView.publish(db,tx.snapshot.val());
  return {updated:true};
}

// Bounded live planner. Never merge public reserve fields into this transaction.
async function operate(db, options = {}, now = new Date()) {
  const ref = db.ref(root + "/live");
  let failure;
  const tx = await ref.transaction(current => {
    failure = null;
    try {
      return current===null ? null : publicView.bump(plan(current, options, now));
    } catch (error) {
      failure = error;
      return;
    }
  });
  if (failure) throw failure;
  const live = tx.snapshot.val();
  check(tx.committed && live?.version === 1, "尚未完成補位遷移。");
  await publicView.publish(db,live,now);
  for (const [date, entry] of Object.entries(live.outbox || {})) {
    await db.ref(root + "/archive/days/" + date).set(entry);
    await ref.child("outbox/" + date).set(null);
  }
  return {live, ctx: {...live.inputs, members: {...live.inputs.members}}};
}

async function resolve(db, record, now = new Date()) {
  if (![plans.day(now), plans.nextDay(plans.day(now))].includes(record.date)) return record;
  const {live, ctx} = await operate(db, {record, freeze: true}, now);
  const ids = live.frozen?.[record.date] || [];
  const members = ids.map(id => ctx.members[id]);
  check(members.every(Boolean), "補位會員資料不完整。");
  return {...record, reserves: members.map(m => memberPlayerName(m)),
    memberIdentity: {...record.memberIdentity, reserves: members.map(m => createHistoryMemberSnapshot(m))}};
}

async function sync(db, now) {
  const current = await read(db.ref(root + "/live/reservePlanDate"));
  if (current === plans.day(now)) {
    await publicView.reconcile(db,now);
    return {status: "current"};
  }
  await operate(db, {}, now);
  return {status: "synced"};
}

function projection(live) {
  const result = pick(live, fields);
  result.reserveCalls = Object.fromEntries(Object.entries(live.reserveCalls || {}).map(([date, r]) =>
    [date, {busy: Boolean(r.busy), confirmed: r.confirmed || {}, called: r.called || {}}]));
  return result;
}

async function inspect(db, settings, date) {
  const current = await read(row(db, settings, date));
  if (current || !settings.privateReserve) return current;
  return read(db.ref(root + "/archive/days/" + date + "/calls"));
}

function plan(live, options, now) {
  const today = plans.day(now);
  const tomorrow = plans.nextDay(today);
  if (live === null) return null;
  check(live?.version === 1, "尚未完成私有補位遷移。");
  check(live.inputs?.members, "會員規劃設定尚未遷移");
  const ctx = {...live.inputs, members: {...live.inputs.members}};
  live.records ||= {};
  live.frozen ||= {};
  live.reserveCalls ||= {};
  const r = options.record;
  if (r && [today, tomorrow].includes(r.date)) {
    const old = live.records[r.date];
    const prior = live.reserveCalls[r.date];
    if (prior?.called || prior?.busy || prior?.confirmed) {
      check(sameRoster(old, r), "已有補位紀錄，禁止覆蓋抽籤。");
    }
    check(!live.frozen[r.date] || sameRoster(old, r), "已公布名單不允許被覆蓋。");
    if (!live.frozen[r.date]) live.records[r.date] = compact(r);
  }
  const history = Object.values(live.records).map(record => ({
    ...record, memberIdentity: {...record.memberIdentity},
    reserveUses: (live.reserveUses || []).filter(u => u.date === record.date),
    ...(live.frozen[record.date] ? {lineSendCount: 1,
      lineReserveIdentity: live.frozen[record.date].map(memberId => ({memberId}))} : {}),
  }));
  const oldest = plans.nextDay(today, -1);
  // Move closed dates to an outbox atomically; a failed archive write is
  // retried on the next operation. Outstanding locks remain in live.
  for (const d of Object.keys(live.reserveCalls)) {
    if (d >= oldest || live.reserveCalls[d].busy) continue;
    live.outbox ||= {};
    live.outbox[d] = {calls: live.reserveCalls[d],
      uses: (live.reserveUses || []).filter(u => u.date === d)};
    live.reserveUses = (live.reserveUses || []).filter(u => u.date !== d);
    delete live.reserveCalls[d];
  }
  const working = {...ctx, ...pick(live, fields), history};
  for (const key of ["records", "frozen"]) {
    for (const date of Object.keys(live[key])) if (date < oldest) delete live[key][date];
  }
  check(working.reservePlanDate === today || working.tomorrowReserveDate === today,
    "跨越多個未同步日期，請先核對補位池。");
  plans.ensure(working, {now});
  const todayCalls = live.reserveCalls[today];
  if (r?.date === today && !live.frozen[today] && !todayCalls?.confirmed &&
      !todayCalls?.called && !todayCalls?.busy) {
    plans.refresh(working, today, {now});
    working.reserveOriginalQueue = [...working.reserveQueue];
    plans.ensure(working, {now});
  }
  const date = options.date || today;
  const calls = live.reserveCalls[date] || {};
  const original = d => (d === today ? working.reserveOriginalQueue : working.tomorrowReserveOriginalQueue) || [];
  for (const d of [today, tomorrow]) {
    if (live.frozen[d]) check(digest(original(d)) === digest(live.frozen[d]), "已發布名單與會員狀態衝突。");
  }
  if (options.freeze) {
    check(r && [today, tomorrow].includes(r.date), "非當日或明日名單。");
    live.frozen[r.date] = original(r.date);
  }
  if (options.action === "refresh") {
    check(!live.frozen[date] && !calls.busy && !calls.called && !calls.confirmed, "已公布或已處理的補位不能刷新。");
    plans.refresh(working, date, {now});
    if (date === today) working.reserveOriginalQueue = [...working.reserveQueue];
  } else if (options.action) {
    check(["filled", "skipped"].includes(options.action) &&
      typeof options.expected === "string" && /^\d+$/u.test(options.expected) &&
      !calls.busy && !calls.confirmed?.["m" + options.expected], "順位已處理、被鎖定或操作不正確。");
    check(!options.closed || calls.called?.["m" + options.expected], "已結航，只能核對已呼叫者。");
    plans.consume(working, {now, action: options.action, expected: options.expected,
      rankedConfirmation: (options.action === "skipped" || options.rankedFill) && live.frozen[date]?.includes(options.expected),
      previousDate: date === today ? null : date, replaced: options.replaced || ""});
  }
  for (const k of fields) live[k] = working[k] ?? null;
  return live;
}

module.exports = {base, row, unlock, migrate, operate, plan, resolve, projection, sync, check, digest, inspect,
  reviewInputs, sameRoster};
