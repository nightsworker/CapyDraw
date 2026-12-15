"use strict";

const {day, nextDay} = require("./reservePlans");
const {decideLineSyncAccess} = require("./line-sync");
const {normalizeMemberId} = require("./memberIdentity");
const {advance, at, due, enabled, fromDraw, hm, remaining, setTime, settle, unavailable} = require("./sailing");
const {bindingMap, render} = require("./sailingMessages");
const {buildPendingAnnouncement, enqueuePendingAnnouncement, pendingGroupRef,
  pendingGroupKey, pendingEventKey, webhookEventId} = require("./linePendingAnnouncements");

const read = async ref => (await ref.get()).val();
const busy = "⚠️ 通知處理中或結果待核對，請稍後再試。";
const reply = text => ({message: {type: "text", text}});
const dayRef = (db, date) => db.ref("guildDraw/sailingDays/" + date);
const callsRef = (db, date) => db.ref("guildDraw/main/reserveCalls/" + date);

// The dispatcher probes only this scalar. Zero means no more timer work.
function nextDue(s) {
  if (s.issue || s.flight) return 0;
  const queued = s.queued?.kind;
  if (s.t0) {
    if (s.status.startsWith("REPLACEMENT_")) return 0;
    return queued === "cabin" || s.cabinSentAt ? s.openAt : s.remindAt;
  }
  const end = at(nextDay(s.date), "00:00");
  if (s.departAt) return queued === "departure" ? end : s.departAt;
  if (queued === "escalation" || s.escalationSentAt) return end;
  if (queued === "takeover" || s.takeoverSentAt) return at(s.date, "14:01");
  if (queued === "morning" || s.morningSentAt) return at(s.date, "12:30");
  return at(s.date, "08:00");
}

// null must reach the server on a cold SDK instance. Never use a stale get()
// as the mutation base; only return results from the final transaction attempt.
async function change(ref, fn) {
  let value;
  const tx = await ref.transaction(current => {
    value = undefined;
    if (current === null || current === undefined) return null;
    const before = JSON.stringify(current);
    value = fn(current);
    current.nextDueAt = nextDue(current);
    if (JSON.stringify(current) !== before) return current;
  });
  return {value, state: tx.snapshot.val()};
}

async function publish(db, settings, record, now = new Date()) {
  const initial = fromDraw(record, settings.sailing, now);
  if (!initial || !settings.defaultGroupId) return;
  initial.group = pendingGroupKey(settings.defaultGroupId);
  initial.nextDueAt = nextDue(initial);
  await dayRef(db, initial.date).transaction(old => {
    if (!old) return initial;
    if (old.recordId !== initial.recordId || old.group !== initial.group) {
      return {...old, issue: "公告或正式群組已變更，請人工核對", nextDueAt: 0,
        status: "NEEDS_MANUAL_INTERVENTION"};
    }
  });
}

function active(s, settings) {
  return s && enabled(s.date, settings.sailing) && s.group === pendingGroupKey(settings.defaultGroupId);
}

async function queue(db, settings, s, now) {
  if (!active(s, settings)) return;
  const job = due(s, now);
  if (!job || s.queued?.id === job.id) return job?.id;
  const item = buildPendingAnnouncement({
    type: "sailing", id: job.id, occurrenceDate: s.date,
    createdAt: now.toISOString(), scheduledFor: new Date(job.time).toISOString(),
    message: {type: "text", text: job.kind},
  });
  await enqueuePendingAnnouncement(pendingGroupRef(db, settings.defaultGroupId),
    {...item, revision: s.revision, kind: job.kind});
  await change(dayRef(db, s.date), current => {
    if (due(current, now)?.id === job.id) {
      current.queued = {...job, queuedAt: +now};
      current.updatedAt = +now;
    }
  });
  return job.id;
}

async function tick(db, settings, now) {
  if (!settings.sailing?.enabled || !settings.defaultGroupId) return;
  const today = day(now);
  // Optional one-record startup import. Reject stale array indices after unshift.
  const seed = settings.sailing.seed;
  if (seed?.date === nextDay(today) && enabled(seed.date, settings.sailing) &&
      Number.isSafeInteger(seed.index) && seed.index >= 0 &&
      now.getUTCMinutes() % 5 === 0 && !await read(dayRef(db, seed.date).child("recordId"))) {
    const record = await read(db.ref("guildDraw/main/history/" + seed.index));
    if (record?.id === seed.recordId && record.date === seed.date) await publish(db, settings, record, now);
  }
  await Promise.all([today, nextDay(today, -1)].map(async date => {
    if (!enabled(date, settings.sailing)) return;
    const ref = dayRef(db, date);
    const deadline = await read(ref.child("nextDueAt"));
    if (!deadline || now < deadline) return;
    let s = await read(ref);
    if (!active(s, settings)) return;
    const next = {...s};
    advance(next, now);
    if (next.status !== s.status || next.effective !== s.effective) {
      ({state: s} = await change(ref, current => {
        advance(current, now);
        current.updatedAt = +now;
      }));
    }
    await queue(db, settings, s, now);
  }));
}

async function nearby(db, settings, now, offset) {
  const dates = [day(now), nextDay(day(now), offset)];
  return (await Promise.all(dates.filter(date => enabled(date, settings.sailing))
    .map(date => read(dayRef(db, date))))).filter(s => active(s, settings));
}

async function command(db, settings, event, parsed, now = new Date()) {
  const {groupId, userId} = event.source;
  if (!groupId || groupId !== settings.defaultGroupId || !userId || event.source.type !== "group") {
    return reply("⚠️ 僅限正式群組可識別的成員使用。");
  }
  if (!settings.sailing?.enabled) return reply("每日發船自動化尚未啟用。");
  const key = pendingEventKey(webhookEventId(event));
  if (parsed.command === "reserve") {
    if (!decideLineSyncAccess(settings.defaultGroupId, groupId, settings.adminLineUserIds, userId).allowed) {
      return reply("⚠️ 此指令僅限管理員使用。");
    }
    if (!/^[1-5]$/u.test(parsed.args)) return reply("⚠️ 請輸入有效的補位人數，例如「!補位 2」。");
    return reserve(db, settings, now, key, Number(parsed.args));
  }
  const days = await nearby(db, settings, now, 1);
  const target = days.at(-1);
  if (!target) return reply(unavailable);
  const users = bindingMap(await read(db.ref("guildDraw/lineBindings")), groupId);
  const ids = new Set([...users].filter(([, user]) => user === userId).map(([id]) => id));
  if (!ids.size) return reply("⚠️ 無法確認正式群組的會員綁定。");
  const {value, state} = await change(dayRef(db, target.date), s => {
    if (!active(s, settings) || s.events?.[key]) return;
    const before = s.revision;
    const text = setTime(s, parsed.args, ids, now);
    if (s.revision !== before) {
      s.events = {...s.events, [key]: +now};
      s.updatedAt = +now;
    }
    return text;
  });
  if (!value) return {};
  const preferredId = state.events?.[key] ? await queue(db, settings, state, now) : null;
  return {...reply(value), preferredId};
}

// The public marker coordinates only ordinary website actions. It never
// supplies an identity, authorization, delivery receipt or reserve candidate.
async function reserve(db, settings, now, key, count) {
  const days = await nearby(db, settings, now, -1);
  const eligible = days.filter(s => s.t0 && now >= s.openAt &&
    (day(now) === s.date || day(s.openAt) === day(now)));
  if (days.some(s => s.events?.[key])) return {};
  let open = eligible.filter(s => remaining(s).length);
  // Website confirmations live outside sailingDays. Only disambiguate
  // overlapping dates; recheck the chosen day under the normal lock below.
  if (open.length > 1) {
    const rows = await Promise.all(open.map(s => read(callsRef(db, s.date))));
    open = open.filter((s, i) => rows[i]?.busy || s.flight || remaining(s).some(id =>
      !["filled", "skipped"].includes(rows[i]?.confirmed?.["m" + id])));
  }
  if (eligible.length && !open.length) return reply("⚠️ 補位成員均已用盡，剩餘缺額請由管理員自行指派。");
  if (open.length > 1 || !days.length) return reply("⚠️ 無法確定補位航次日期，請管理員核對。");
  if (!open.length) {
    const waiting = days.find(s => s.t0 && now < s.openAt);
    return reply(waiting ? "⚠️ 目前尚未開放補位，預計於 " +
      (waiting.date !== day(waiting.openAt) ? day(waiting.openAt) + " " : "") +
      hm(waiting.openAt) + " 開放。" : "⚠️ 今日尚未啟動發船流程，目前無法使用補位指令。");
  }
  const [target] = open;
  const {date} = target;
  const users = bindingMap(await read(db.ref("guildDraw/lineBindings")), settings.defaultGroupId);
  const ref = callsRef(db, date);
  // Website consume() checks this in its existing main transaction. If the
  // website won first, its confirmed member IDs are already in this same node.
  const lock = await ref.transaction(row => {
    if (row?.busy) return;
    return {...row, busy: true};
  });
  if (!lock.committed) return reply(busy);
  const confirmed = lock.snapshot.val().confirmed || {};
  // A web action that committed before the lock may have shortened today's
  // queue. Never substitute a newly drawn member for a published rank.
  if (date === day(now)) {
    const [planDate, queue] = await Promise.all(["reservePlanDate", "reserveQueue"]
      .map(field => read(db.ref("guildDraw/main/" + field))));
    const expected = target.reserves.filter(id => !confirmed["m" + id]);
    if (planDate !== date || expected.some((id, index) => queue?.[index] !== id)) {
      await ref.update({busy: null});
      return reply("⚠️ 今日補位順位與公布名單不符，請管理員核對。");
    }
  }
  const {value} = await change(dayRef(db, date), s => {
    if (s.events?.[key]) return {};
    if (!active(s, settings) || s.issue || s.flight || !s.t0 || now < s.openAt) return reply(busy);
    for (const id of s.reserves || []) {
      const action = confirmed["m" + id];
      if (["filled", "skipped"].includes(action)) {
        s.used ||= {};
        s.used["m" + id] = action;
      }
    }
    const available = remaining(s);
    advance(s, now);
    if (!available.length) return reply("⚠️ 補位成員均已用盡，剩餘缺額請由管理員自行指派。");
    if (available.length < count) return reply("⚠️ 今日僅剩 " + available.length + " 位補位成員，請重新輸入補位人數。");
    const ids = available.slice(0, count);
    s.flight = {key, kind: "reserve", ids, startedAt: +now};
    s.events = {...s.events, [key]: +now};
    s.updatedAt = +now;
    return {...render(s, "reserve", now, users, [], ids, available.length - count), date, key};
  });
  if (!value?.date) await ref.update({busy: null});
  return value || reply(busy);
}

async function prepare(db, settings, item, key, now) {
  const date = item.occurrenceDate;
  if (!enabled(date, settings.sailing)) return {release: true};
  const ref = dayRef(db, date);
  const snapshot = await read(ref);
  const valid = s => {
    if (!active(s, settings) || s.revision !== item.revision || date !== s.date) return false;
    const job = due(s, now);
    return job && job.id === item.id && job.kind === item.kind && job.time === Date.parse(item.scheduledFor);
  };
  if (!valid(snapshot)) return null;
  const users = bindingMap(await read(db.ref("guildDraw/lineBindings")), settings.defaultGroupId);
  const officers = [];
  const names = {};
  if (["departure", "escalation"].includes(item.kind)) {
    const chief = normalizeMemberId(await read(db.ref("guildDraw/main/presidentMemberId")));
    const deputies = settings.sailing.deputies;
    if (!chief || (item.kind === "departure" && (!Array.isArray(deputies) || !deputies.length ||
        deputies.some(id => !normalizeMemberId(id))))) return {release: true};
    officers.push(...new Set([chief, ...(item.kind === "departure" ? deputies.map(String) : [])]));
    if (officers.length > 20 || (item.kind === "departure" && officers.length < 2)) return {release: true};
    await Promise.all(officers.map(async id => {
      names["m" + id] = await read(db.ref("guildDraw/main/members/" + id + "/gameName")) ||
        (id === chief ? "會長" : "副會長 #" + id);
    }));
  }
  const {value} = await change(ref, s => {
    if (!valid(s)) return;
    advance(s, now);
    s.flight = {key, kind: item.kind, startedAt: +now, pendingId: item.id};
    s.updatedAt = +now;
    return {...item, date, key, ...render({...s, names: {...s.names, ...names}}, item.kind, now, users, officers)};
  });
  return value;
}

async function finish(db, entry, result, now) {
  const {date, key} = entry;
  const {value} = await change(dayRef(db, date), s => {
    if (s.flight?.key !== key) return;
    const {kind, ids} = s.flight;
    settle(s, key, result, now);
    s.updatedAt = +now;
    return kind === "reserve" ? ids : null;
  });
  if (value && result !== "unknown") {
    const updates = {busy: null};
    if (result === "sent") for (const id of value) updates["called/m" + id] = +now;
    await callsRef(db, date).update(updates);
  }
}

async function view(db, settings, now = new Date()) {
  const days = await Promise.all([-1, 0, 1].map(i => read(dayRef(db, nextDay(day(now), i)))));
  return Promise.all(days.filter(s => s && s.group === pendingGroupKey(settings.defaultGroupId)).map(async s => {
    const row = await read(callsRef(db, s.date));
    const missing = Object.keys(s.called || {}).some(key => !row?.called?.[key]);
    const warning = s.flight ? "發送中或待核對：" + s.flight.kind + " " +
      new Date(s.flight.startedAt).toLocaleString("zh-TW", {timeZone: "Asia/Taipei"}) :
      row?.busy ? "補位鎖尚未解除，請核對通知與結算" :
      missing ? "網站缺少已呼叫紀錄，請核對補位資料" : "";
    return {
      date: s.date, captain: s.captain, effective: s.effective, takeoverAt: s.takeoverAt,
      departAt: s.departAt, t0: s.t0, remindAt: s.remindAt, cabinSentAt: s.cabinSentAt,
      openAt: s.openAt, called: Object.keys(s.called || {}).map(k => k.slice(1)),
      reserves: s.reserves || [], status: s.status,
      issue: [s.issue, warning].filter(Boolean).join("；") ||
        (!s.departAt && s.status === "NEEDS_MANUAL_INTERVENTION" ? "逾時未指定" : ""),
    };
  }));
}

module.exports = {command, finish, prepare, publish, tick, view};
