"use strict";

const {day} = require("./reservePlans");
const {advance, at, closeAt, due, settle, validDate} = require("./sailing");
const {change, dayRef} = require("./sailingRuntime");
const {check, digest, unlock, row} = require("./reserveAuthority");
const {pendingGroupKey, pendingGroupRef, pendingAnnouncementId} = require("./linePendingAnnouncements");

const read = async ref => (await ref.get()).val();
const pending = (db, settings, id) => pendingGroupRef(db, settings.defaultGroupId).child("items/" + id);
const locked = (item, now) => item?.status === "claimed" && item.claim?.leaseUntil > now;
const snapshot = s => ({status: s.status, revision: s.revision, t0: s.t0 || null,
  completedAt: s.completedAt || null, flight: s.flight || null, called: s.called || null,
  issue: s.issue || null, nextDueAt: s.nextDueAt || 0});

function apply(s, input, now, item) {
  const {action, time, date, key, revision} = input;
  const flight = s.flight;
  check(s.date === date && !s.repair, "航次不符或需完成前次結算。");
  if (action === "close") {
    check(!s.completedAt && s.t0 && now<closeAt(s) && !flight && !s.issue && !s.retry, "已結航、尚未發船或有未決通知。");
    s.completedAt = +now;
  } else if (action === "manual") {
    advance(s, now);
    check(s.status === "NEEDS_MANUAL_INTERVENTION" && !s.issue && !s.t0 && !s.departAt &&
      !flight && day(now) === date && now >= at(date, "14:01"), "只有當日逾期未指定航次能人工確認。");
    check(Number.isSafeInteger(time) && time <= now && time >= at(date, "14:01") &&
      day(time) === date, "請確認當日 14:01 後且不在未來的實際發船時間。");
    s.t0 = time;
    s.t0Source = "manual";
    s.remindAt = time + 8 * 3600000;
    s.openAt = time + 9 * 3600000;
  } else {
    check(["sent", "failed"].includes(action) && flight && flight.key === key &&
      revision === s.revision && (flight.revision ?? revision) === revision,
    "原通知或版本不符。");
    // Webhook timeout is 30s; wait for twice the 60s pending lease as well.
    check(+now >= flight.startedAt + 120000 && !locked(item, now), "原請求仍在保護期或持有執行鎖。");
    check(!s.issue || s.issue.startsWith("LINE "), "另有異常，請先核對。");
    check(!s[flight.kind + "SentAt"] && !(flight.kind === "departure" && s.t0),
      "通知已結算。");
    if (action === "sent") {
      check(Number.isSafeInteger(time) && time >= flight.startedAt && time <= now &&
        (!item?.sentAt || Date.parse(item.sentAt) === time), "請提供可信成功時間，與已知收據一致。");
    } else {
      check(!item?.sentAt && item?.status !== "sent" && !flight.acceptedAt, "已有成功紀錄，禁止重送。");
    }
    if (flight.acceptedAt) check(time === flight.acceptedAt, "時間與原成功紀錄不符。");
    delete s.issue;
    settle(s, key, action, new Date(action === "sent" ? time : +now));
    if (flight.kind === "reserve") {
      delete s.retry;
      if (action === "failed" && !s.completedAt && +now < closeAt(s)) {
        s.retry = {...flight, pendingId: flight.pendingId || pendingAnnouncementId("reserve", flight.key)};
      }
    }
    if (flight.kind === "departure" && action === "sent") s.t0Source = "verified-line";
  }
  advance(s, now);
  return flight;
}

// Persist intent before touching a second RTDB path. Replaying a request
// completes only its outstanding projection, never sends a LINE message.
async function reconcile(db, settings, date, repair, now) {
  const {flight, sent, time, id} = repair;
  if (flight.kind === "reserve") {
    const ref = row(db, settings, date);
    if (flight.pendingId && sent) {
      const tx = await pending(db, settings, flight.pendingId).transaction(item => {
        if (!item) return null;
        if (item.id !== flight.pendingId || item.kind !== "reserve" || item.occurrenceDate !== date ||
            item.revision !== flight.revision || locked(item, now)) return;
        return {...item, status:"sent", claim:null, awaitingSettlement:null,
          sentAt:new Date(time).toISOString(), sentVia:"reply"};
      });
      check(tx.committed, "原補位公告不符或仍在執行。");
    }
    const state = await read(ref);
    const owner = flight.owner || flight.key;
    const s = await read(dayRef(db, date));
    if (!sent && s.retry && !s.completedAt && now<closeAt(s)) {
      check(state?.busy === owner, "原補位鎖不符。");
      const itemRef = pending(db, settings, s.retry.pendingId);
      const tx = await itemRef.transaction(old => {
        if (old && (old.status === "sent" || old.sentAt || locked(old, now))) return;
        return {type: "sailing", kind: "reserve", occurrenceDate: date, id: s.retry.pendingId,
          revision: s.revision, status: "pending", scheduledFor: new Date(flight.startedAt).toISOString(),
          createdAt: new Date(flight.startedAt).toISOString(), message: {type: "text", text: "reserve"}};
      });
      check(tx.committed, "原補位通知已變更。");
    } else if (state?.busy === owner) {
      await unlock(db, date, owner, sent ? flight.ids : [], time);
    } else check(!state?.busy && (!sent || flight.ids.every(i => state?.called?.["m" + i])),
      "補位鎖已變更，請人工核對。");
  } else {
    const ref = pending(db, settings, flight.pendingId);
    const current = await read(dayRef(db, date));
    const valid = due(current, now)?.id === flight.pendingId;
    const tx = await ref.transaction(item => {
      if (!item) {
        if (!sent && valid) return {type: "sailing", kind: flight.kind, id: flight.pendingId,
          occurrenceDate: date, revision: current.revision, status: "pending",
          scheduledFor: new Date(due(current, now).time).toISOString(),
          createdAt: new Date(flight.startedAt).toISOString(), message: {type: "text", text: flight.kind}};
        return null;
      }
      if (!item || item.id !== flight.pendingId || item.type !== "sailing" || item.occurrenceDate !== date ||
          item.revision !== current.revision || locked(item, now) || (!sent && (item.sentAt || item.status === "sent"))) return;
      const retry=!sent && valid && item.status!=="pending";
      return {...item,...(retry ? {retryOf:flight.key,retryGeneration:(item.retryGeneration||0)+1,
        previousCancellation:item.cancelledAt || null} : {}),status: sent ? "sent" : valid ? "pending" : "cancelled",
        claim: null, awaitingSettlement:null, cancelledAt: sent || valid ? null : item.cancelledAt || now.toISOString(),
        sentAt: sent ? new Date(time).toISOString() : null,
        sentVia: sent ? "reply" : null, error: null};
    });
    check(tx.committed && (tx.snapshot.val() || sent || !valid), "原公告不存在或已變更，請人工核對。");
  }
  await change(dayRef(db, date), s => {
    if (s.repair?.id === id) delete s.repair;
  });
}

async function manage(db, settings, input, uid, now = new Date()) {
  const {date, action, reason, time, key, revision, token} = input;
  check(uid && validDate(date) && settings.defaultGroupId && typeof reason === "string" &&
    reason.trim() && reason.length <= 300, "請確認日期、身分並提供原因／送達證據。");
  const ref = dayRef(db, date);
  const original = await read(ref);
  check(original?.group === pendingGroupKey(settings.defaultGroupId), "找不到正式群航次。");
  const request = [uid, date, action, reason, time, key, revision];
  if (action === "resume") {
    check(original.repair && original.repair.id === key &&
      +now >= original.repair.flight.startedAt + 120000, "結算已完成或仍在保護期。");
    const proof = digest([request, original]);
    if (!token) return {token: proof, status: "同步原結算，不發送訊息"};
    check(token === proof, "請重新預覽");
    await reconcile(db, settings, date, original.repair, now);
    await change(ref, s => {
      s.audit ||= {};
      s.audit[token] = {uid, reason, action, at: +now, key, before: "pending", after: "synced"};
    });
    return {status: "synced"};
  }
  const id = digest([...request, token]);
  if (original.audit?.[id]) {
    if (original.repair?.id === id) await reconcile(db, settings, date, original.repair, now);
    return {alreadyApplied: true};
  }
  const item = original.flight?.pendingId ? await read(pending(db, settings, original.flight.pendingId)) : null;
  const stamp = s => digest([request, s, item]);
  const preview = structuredClone(original);
  apply(preview, input, now, item);
  if (!token) return {token: stamp(original), status: preview.status,
    t0: preview.t0, remindAt: preview.remindAt, openAt: preview.openAt};
  check(token === stamp(original), "資料已變更，請重新預覽。");
  const {state} = await change(ref, s => {
    check(stamp(s) === token, "狀態已變更，請重新預覽。");
    const before = snapshot(s);
    const flight = apply(s, input, now, item);
    s.updatedAt = +now;
    s.audit ||= {};
    s.nextDueAt = require("./sailingRuntime").nextDue(s);
    s.audit[id] = {action, uid, at: +now, reason, before, after: snapshot(s)};
    if (flight) s.repair = {flight, id, sent: action === "sent", time: time || +now};
  });
  check(state?.audit?.[id], "未完成交易。");
  if (state.repair) await reconcile(db, settings, date, state.repair, now);
  if(state.completedAt) await require("./sailingRuntime").cancelNotices(db,settings,state,now);
  if(settings.privateReserve && state.completedAt) await require("./publicReserve").flushClose(db,date,now);
  return {status: state.status};
}

async function officers(db, settings, ids, commit) {
  check(Array.isArray(ids) && ids.length <= 19 && ids.every(id =>
    typeof id === "string" && /^\d{1,20}$/u.test(id)) &&
    new Set(ids).size === ids.length, "請輸入不重複的副會長 Member ID。");
  const chief = String(await read(db.ref("guildDraw/main/presidentMemberId")));
  check(/^\d+$/u.test(chief) && !ids.includes(chief) && settings.defaultGroupId, "會長或正式群設定不正確。");
  const bindings = Object.values(await read(db.ref("guildDraw/lineBindings")) || {})
    .filter(b => b.lineGroupId === settings.defaultGroupId && b.lineUserId);
  const list = await Promise.all([chief, ...ids].map(async id => {
    const member = await read(db.ref("guildDraw/main/members/" + id));
    const matches = bindings.filter(b => String(b.memberId) === id);
    return {id, name: member?.gameName || "查無會員", active: Boolean(member && member.active !== false),
      bound: Boolean(matches.length), duplicate: matches.length > 1 ||
        matches.some(m => bindings.some(b => b !== m && b.lineUserId === m.lineUserId))};
  }));
  if (commit === true) {
    check(ids.length && list.every(m => m.active && m.bound), "請先確認主管為有效、已綁定會員。");
    await db.ref("guildDraw/lineSettings/sailing/deputies").set(ids);
  }
  return {list};
}

async function startDate(db,input,now=new Date()) {
  check(validDate(input.date) && input.date>day(now),"請選擇未公告的未來日期。");
  const tx=await db.ref("guildDraw/lineSettings").transaction(settings=>{
    if(settings===null) return null;
    if(settings.privateReserve!==true || settings.sailing?.enabled ||
        (settings.sailing?.startDate || null)!==input.previous) return;
    return {...settings,sailing:{...settings.sailing,startDate:input.date}};
  });
  check(tx.committed && tx.snapshot.val()?.sailing?.startDate===input.date,"自動化已啟用或設定已變更，請重新核對。");
  return {startDate:input.date};
}

module.exports = {manage, officers, reconcile,startDate};
