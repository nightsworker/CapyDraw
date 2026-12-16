"use strict";

const {day, nextDay} = require("./reservePlans");
const {decideLineSyncAccess} = require("./line-sync");
const targets=require("./reserveTargets");
const {normalizeMemberId} = require("./memberIdentity");
const {advance, at, due, enabled, fromDraw, hm, remaining, setTime, settle, unavailable} = require("./sailing");
const {bindingMap, render} = require("./sailingMessages");
const {closeAt, validDate} = require("./sailing");
const authority = require("./reserveAuthority");
const publicView = require("./publicReserve");
const {drawClaimKey, roleDigest} = require("./drawLineDelivery");
const {retrySettlement, report, HISTORICAL_SOURCE} = require("./drawReplySettlement");
const {isDrawPublishedToLine} = require("./drawKnowledge");
const {buildPendingAnnouncement, enqueuePendingAnnouncement, pendingGroupRef,
  pendingGroupKey, pendingEventKey, webhookEventId} = require("./linePendingAnnouncements");

const read = async ref => (await ref.get()).val();
const busy = "⚠️ 通知處理中或結果待核對，請稍後再試。";
const reply = text => ({message: {type: "text", text}});
const dayRef = (db, date) => db.ref("guildDraw/sailingDays/" + date);
const callsRef = (db, date) => db.ref("guildDraw/main/reserveCalls/" + date);

// The dispatcher probes only this scalar. Zero means no more timer work.
function nextDue(s) {
  if (s.completedAt) return 0;
  if (s.issue || s.flight || s.repair) return closeAt(s);
  const queued = s.queued?.kind;
  if (s.t0) {
    if (s.status.startsWith("REPLACEMENT_")) return queued==="opening" || s.openingSentAt ? closeAt(s) : s.openAt;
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
  let failure;
  const tx = await ref.transaction(current => {
    failure = null;
    value = undefined;
    if (current === null || current === undefined) return null;
    const before = JSON.stringify(current);
    const closed = current.completedAt;
    try {
      value = fn(current);
    } catch (error) {
      failure = error;
      return;
    }
    current.nextDueAt = nextDue(current);
    if (!closed && current.completedAt) current.publicClosePending=true;
    if (JSON.stringify(current) !== before) return current;
  });
  if (failure) throw failure;
  return {value, state: tx.snapshot.val()};
}

async function matchesGroup(db, settings, receipt) {
  if (receipt.group) return receipt.group === pendingGroupKey(settings.defaultGroupId);
  // Earlier hotfix receipts have no group hash. Require matching private delivery evidence.
  if (!/^[\w-]+$/u.test(receipt.pendingId)) return false;
  const item = await read(pendingGroupRef(db, settings.defaultGroupId).child("items/" + receipt.pendingId));
  return item?.type === "draw" && item.status === "sent" && item.drawRecordId === receipt.recordId &&
    item.sentAt === receipt.sentAt && item.sentVia === "reply";
}

async function publish(db, settings, record, now = new Date(), {requireClaim = false} = {}) {
  if (settings.privateReserve === false || !settings.defaultGroupId ||
      !enabled(record?.date, settings.sailing) ||
      ![day(now), nextDay(day(now))].includes(record?.date) || !isDrawPublishedToLine(record)) return;
  const initial = fromDraw(record, settings.sailing, now);
  // Eligible but malformed publications must surface in settlement warnings.
  authority.check(initial, "航次資料不完整。");
  initial.group = pendingGroupKey(settings.defaultGroupId);
  // The dispatcher can observe history before the Reply claim is committed.
  const claim = await read(db.ref("guildDraw/lineSchedules/drawClaims/" + drawClaimKey(record.id)));
  if (claim?.owner === "reply" && claim.receipt?.source === HISTORICAL_SOURCE) return;
  if (requireClaim || claim || record.lineReplyReceipts || record.lastLineSendMode === "reply") {
    authority.check(claim?.status === "sent" && claim.recordId === record.id &&
      ["manual", "reply"].includes(claim.owner), "抽籤公告尚未完成結算。");
    if (claim.owner === "reply") {
      const r = claim.receipt;
      authority.check(r?.recordId === record.id && r.drawDate === record.date &&
        await matchesGroup(db, settings, r) && r.sentAt === record.lineSentAt &&
        r.roles === roleDigest(record) && record.lineReplyReceipts?.[r.pendingId] === r.sentAt &&
        Number(record.lineSendCount) >= r.minimumCount &&
        (!r.reserveSnapshot || JSON.stringify((r.reserveSnapshot.identity || []).map(x => x.memberId)) ===
          JSON.stringify(initial.reserves)), "私有送達收據與公告不符。");
    }
  }
  if (settings.privateReserve) {
    const ref = authority.base(db, settings);
    const [frozen, stored] = await Promise.all([
      read(ref.child("frozen/" + initial.date)), read(ref.child("records/" + initial.date)),
    ]);
    authority.check(authority.sameRoster(stored, record) &&
      JSON.stringify(frozen || []) === JSON.stringify(initial.reserves),
    "已公布補位與私有名單不符。");
  }
  initial.nextDueAt = nextDue(initial);
  const tx = await dayRef(db, initial.date).transaction(old => old ? undefined : initial);
  const existing = tx.snapshot.val();
  authority.check(existing?.recordId === initial.recordId && existing.group === initial.group,
    "既有航次與公告不符，請人工核對。");
  return tx.committed ? "created" : "existing";
}

async function recoverPublication(db, settings, recordId, date, log, now = new Date()) {
  authority.check(recordId && settings.privateReserve === true && settings.defaultGroupId &&
    validDate(date) && enabled(date, settings.sailing) &&
    [day(now), nextDay(day(now))].includes(date), "航次尚未啟用或日期不符。");
  let status;
  let receipt;
  await retrySettlement(db, recordId, log, {
    verifyReceipt: async r => {
      authority.check(r.drawDate === date && await matchesGroup(db, settings, r),
        "送達日期或正式群組不符。");
      receipt = r;
    },
    onPublished: async record => {
      try {
        status = await publish(db, settings, record, now, {requireClaim:true});
        authority.check(status, "航次資料不完整。");
        report(log, receipt, "sailing", true);
      } catch (error) {
        report(log, receipt, "sailing", false, "sailing-initialization-failed");
        throw error;
      }
    },
  });
  return {status};
}

function active(s, settings) {
  return s && enabled(s.date, settings.sailing) && s.group === pendingGroupKey(settings.defaultGroupId);
}

// Only touch the IDs recorded for this voyage. A claimed or uncertain item is never revoked here.
async function cancelNotices(db,settings,s,now) {
  const ids=new Set([s.queued?.id,s.retry?.pendingId,...Object.keys(s.noticeIds||{})]);
  for(const id of ids) {
    if(!id || id===s.flight?.pendingId) continue;
    await pendingGroupRef(db,settings.defaultGroupId).child("items/"+id).transaction(item=>{
      if(!item) return null;
      if(item.type==="sailing" && item.occurrenceDate===s.date && item.status==="pending" &&
          !item.claim && !item.sentAt && !item.awaitingSettlement)
        return {...item,status:"cancelled",cancelledAt:now.toISOString()};
    });
  }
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
  const {state}=await change(dayRef(db, s.date), current => {
    if (due(current, now)?.id === job.id) {
      current.queued = {...job, queuedAt: +now};
      current.noticeIds={...current.noticeIds,[job.id]:true};
      current.updatedAt = +now;
    }
  });
  // An admin can close while the pending item is being inserted.
  if(state?.completedAt) await cancelNotices(db,settings,{...state,queued:job},now);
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
  await Promise.all([today, nextDay(today, -1), nextDay(today, -2)].map(async date => {
    if (!enabled(date, settings.sailing)) return;
    const ref = dayRef(db, date);
    if(settings.privateReserve) await publicView.flushClose(db,date,now);
    const deadline = await read(ref.child("nextDueAt"));
    if (!deadline || now < deadline) return;
    let s = await read(ref);
    if (!active(s, settings)) return;
    const next = {...s};
    advance(next, now);
    if(next.completedAt) await cancelNotices(db,settings,s,now);
    if (next.status !== s.status || next.effective !== s.effective) {
      ({state: s} = await change(ref, current => {
        advance(current, now);
        current.updatedAt = +now;
      }));
    }
    if(settings.privateReserve && s.completedAt) await publicView.flushClose(db,date,now);
    await queue(db, settings, s, now);
  }));
}

async function nearby(db, settings, now, offset) {
  const dates = [day(now), nextDay(day(now), offset)];
  return (await Promise.all(dates.filter(date => enabled(date, settings.sailing))
    .map(date => read(dayRef(db, date))))).filter(s => active(s, settings));
}

function published(s,now) {
  return s?.recordId && Date.parse(s.publishedAt) <= +now && (s.reserves || []).every(id=>s.names?.["m"+id]);
}
const uncertain = s => s.flight || s.issue || s.retry || s.repair;
const openForSkip = (s,now) => s.t0 && s.openAt && now >= s.openAt && now < closeAt(s) && !s.completedAt;
function listText(s,row,now) {
  const pending = [];
  const lines = (s.reserves || []).map((id,i)=>{
    const k = "m"+id;
    const label = (i+1)+". "+s.names[k];
    const status = row?.confirmed?.[k] || s.used?.[k];
    const called = s.called?.[k] || row?.called?.[k];
    const uncertainCall = s.flight?.ids?.includes(id) || s.repair?.flight?.ids?.includes(id) ||
      (row?.busy || uncertain(s)) && !called;
    if (!status && !called && !uncertainCall) pending.push(label);
    return label+" ｜ "+(status==="filled" ? "已補上" : status==="skipped" ? "已跳過" :
      uncertainCall ? "異常待核對" : called ? "已呼叫，等待補上" : "尚未呼叫");
  });
  const closed = s.completedAt || s.openAt && now >= closeAt(s);
  const ready = openForSkip(s,now) && !uncertain(s) && !row?.busy;
  return ["補位名單 ｜ "+s.date,...lines,"開放時間（台灣）："+(s.openAt ? day(s.openAt)+" "+hm(s.openAt) : "未定"),
    closed ? "已結航" : uncertain(s) || row?.busy ? "異常待核對" : ready ? "已開放" : "尚未開放",
    "剩餘可呼叫："+(ready ? pending.length : 0)+" 人","下一位："+(ready && pending[0] || "暫無"),
    "截止："+(s.t0 ? day(closeAt(s))+" "+hm(closeAt(s)) : "未定"),targets.help].join("\n");
}

async function reserveTools(db,settings,parsed,now,key,event) {
  const listing = parsed.command==="reserve-list";
  const fill = parsed.command==="fill";
  const action = fill ? "filled" : "skipped";
  const verb = fill ? "!補上" : "!跳過";
  if (!settings.privateReserve) return reply("尚未啟用私有補位。");
  const query=listing ? {date:parsed.args} : targets.parse(parsed.args);
  if(query.error) return reply(query.error);
  const {date}=query;
  if (date && !validDate(date)) return reply("請輸入有效日期 YYYY-MM-DD。");
  const today = day(now);
  const dates = date ? [date] : [today,nextDay(today,-1),...(listing ? [nextDay(today)] : [])];
  const days = (await Promise.all(dates.map(d=>read(dayRef(db,d)))))
    .filter(s=>active(s,settings) && published(s,now) && dates.includes(s.date));
  if (listing) {
    const chosen = days.find(s=>openForSkip(s,now)) || days[0];
    if (!chosen) return reply("沒有已發布的航次。");
    return reply(listText(chosen,await authority.inspect(db,settings,chosen.date),now));
  }
  if (event.deliveryContext?.isRedelivery || days.some(s=>s.events?.[key])) return {};
  const eligible = days.filter(s=>openForSkip(s,now));
  if (!eligible.length) return reply("尚未開放補位、已結航或無已發布航次。");
  if (eligible.length>1) return reply("請指定航次日期，例如 "+verb+" 2 "+today);
  const s = eligible[0];
  const roster=s.reserves || [];
  let message, ids;
  const tx = await db.ref("guildDraw").transaction(root=>{
    message = null;
    if (root===null) return null;
    const policy = root.lineSettings;
    const voyage = root.sailingDays?.[s.date];
    const live = root.reserveAuthority?.live;
    if (voyage?.events?.[key]) return;
    if (!date && [today,nextDay(today,-1)].some(d=>d!==s.date &&
        active(root.sailingDays?.[d],settings) && openForSkip(root.sailingDays[d],now))) {
      message="請指定航次日期。";
      return;
    }
    if (!policy?.privateReserve || policy.defaultGroupId!==settings.defaultGroupId ||
        !decideLineSyncAccess(policy.defaultGroupId,event.source.groupId,policy.adminLineUserIds,event.source.userId).allowed ||
        !active(voyage,policy) || !published(voyage,now) || !openForSkip(voyage,now) ||
        voyage.recordId!==s.recordId || live?.records?.[s.date]?.id!==s.recordId ||
        JSON.stringify(voyage.reserves)!==JSON.stringify(roster) ||
        JSON.stringify(live?.frozen?.[s.date])!==JSON.stringify(roster) || uncertain(voyage)) {
      message = busy;
      return;
    }
    const done=id=>live.reserveCalls?.[s.date]?.confirmed?.["m"+id] || voyage.used?.["m"+id];
    const selection=targets.select(voyage,query,query.count ? roster.filter(id=>!done(id)) : roster);
    if(selection.error){message=selection.error;return;}
    ids=selection.ids;
    const previous=ids.map(done).find(Boolean);
    if(previous){
      message=previous==="filled" ? "已補上，不可重複處理。" : "已跳過，不重複處理。";
      return;
    }
    try {
      const site = require("./website");
      for(const expected of ids){
        site.applyAtomic(root,{action:"reserve",operation:action,date:s.date,expected,replaced:"",
          queue:site.queueFor(live,s.date)},now,{rankedFill:fill});
        voyage.used = {...voyage.used,["m"+expected]:action};
      }
      voyage.events = {...voyage.events,[key]:+now};
      advance(voyage,now);
      voyage.nextDueAt=nextDue(voyage);
      voyage.updatedAt=+now;
      return root;
    } catch {
      message = busy;
      return;
    }
  });
  if (!tx.committed) return message ? reply(message) : {};
  return reply(s.date+(fill ? " 已補上" : " 已跳過")+ids.map(id=>
    "原始第 "+(roster.indexOf(id)+1)+" 位："+s.names["m"+id]).join("、"));
}

async function command(db, settings, event, parsed, now = new Date()) {
  const {groupId, userId} = event.source;
  if (!groupId || groupId !== settings.defaultGroupId || !userId || event.source.type !== "group") {
    return reply("⚠️ 僅限正式群組可識別的成員使用。");
  }
  if (!settings.sailing?.enabled) return reply("每日發船自動化尚未啟用。");
  const key = pendingEventKey(webhookEventId(event));
  if (["reserve","skip","fill","reserve-list"].includes(parsed.command)) {
    if (!decideLineSyncAccess(settings.defaultGroupId, groupId, settings.adminLineUserIds, userId).allowed) {
      return reply("⚠️ 此指令僅限管理員使用。");
    }
    if (parsed.command !== "reserve") return reserveTools(db,settings,parsed,now,key,event);
    const query=targets.parse(parsed.args);
    if(query.error) return reply(query.error);
    if(event.deliveryContext?.isRedelivery) return {};
    return reserve(db,settings,now,key,query,query.date);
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

// Only the private mode coordinates calls and confirmations across clients.
async function reserve(db, settings, now, key, query, selected) {
  const nearbyDays = await nearby(db, settings, now, -1);
  const days = nearbyDays.filter(s => (!selected || s.date === selected) && !s.completedAt &&
    (!s.openAt || now < closeAt(s)));
  if (selected && !days.length) return reply("⚠️ 指定航次已結航或不存在。");
  const eligible = days.filter(s => s.t0 && now >= s.openAt && !s.flight && !s.issue && !s.repair && !s.retry);
  if (!eligible.length && days.some(s => s.flight || s.issue || s.repair || s.retry)) return reply(busy);
  if (days.some(s => s.events?.[key])) return {};
  let open = eligible.filter(s => remaining(s).length);
  // Website confirmations live outside sailingDays. Only disambiguate
  // overlapping dates; recheck the chosen day under the normal lock below.
  if (open.length > 1) {
    const rows = await Promise.all(open.map(s => read(authority.row(db, settings, s.date))));
    open = open.filter((s, i) => !rows[i]?.busy && remaining(s).some(id => !rows[i]?.called?.["m" + id] &&
      !["filled", "skipped"].includes(rows[i]?.confirmed?.["m" + id])));
  }
  if (eligible.length && !open.length) return reply("⚠️ 補位成員均已用盡，剩餘缺額請由管理員自行指派。");
  if (open.length > 1) return reply("⚠️ 目前有兩個航次尚可補位，請指定補位日期。\n無法確定目標，例：!補位 " +
    "+2 " + open[0].date);
  if(!days.length && nearbyDays.some(s=>s.completedAt || s.t0 && now>=closeAt(s)))
    return reply("⚠️ 補位已截止，航次已結航。");
  if (!days.length) return reply("⚠️ 無法確定補位航次日期，請管理員核對。");
  if (!open.length) {
    const waiting = days.find(s => s.t0 && now < s.openAt);
    return reply(waiting ? "⚠️ 目前尚未開放補位，預計於 " +
      (waiting.date !== day(waiting.openAt) ? day(waiting.openAt) + " " : "") +
      hm(waiting.openAt) + " 開放。" : "⚠️ 今日尚未啟動發船流程，目前無法使用補位指令。");
  }
  const [target] = open;
  const {date} = target;
  const users = bindingMap(await read(db.ref("guildDraw/lineBindings")), settings.defaultGroupId);
  const ref = authority.row(db, settings, date);
  // Website consumes on the parent live transaction; child lock conflicts
  // force the parent to revalidate the selected rank.
  const lock = await ref.transaction(row => {
    if (row?.busy) return;
    return {...row, busy: settings.privateReserve ? key : true};
  });
  if (!lock.committed) return reply(busy);
  try {
    const confirmed = lock.snapshot.val().confirmed || {};
    // A web action that committed before the lock may have shortened today's
    // queue. Never substitute a newly drawn member for a published rank.
    if (date === day(now)) {
      const [planDate, queue] = await Promise.all(["reservePlanDate", "reserveQueue"]
        .map(field => read(authority.base(db, settings).child(field))));
      const expected = (target.reserves || []).filter(id => !confirmed["m" + id]);
      if (planDate !== date || expected.some((id, index) => queue?.[index] !== id)) {
        return reply("⚠️ 今日補位順位與公布名單不符，請管理員核對。");
      }
    }
    const {value} = await change(dayRef(db, date), s => {
      if (s.events?.[key]) return {};
      if (!active(s, settings) || s.completedAt || s.issue || s.flight || s.repair || !s.t0 ||
          now < s.openAt || now >= closeAt(s)) return reply(busy);
      for (const id of s.reserves || []) {
        if (lock.snapshot.val().called?.["m" + id]) {
          s.called ||= {};
          s.called["m" + id] = lock.snapshot.val().called["m" + id];
        }
        const action = confirmed["m" + id];
        if (["filled", "skipped"].includes(action)) {
          s.used ||= {};
          s.used["m" + id] = action;
        }
      }
      const available = remaining(s);
      advance(s, now);
      if (!available.length) return reply("⚠️ 補位成員均已用盡，剩餘缺額請由管理員自行指派。");
      const {ids,error}=targets.select(s,query,available);
      if(error) return reply(error);
      s.flight = {key, kind: "reserve", ids, startedAt: +now, revision: s.revision,
        privateReserve: Boolean(settings.privateReserve)};
      s.events = {...s.events, [key]: +now};
      s.updatedAt = +now;
      return {...render(s, "reserve", now, users, [], ids, available.length - ids.length), date, key};
    });
    return value || reply(busy);
  } finally {
    const stored = await read(dayRef(db, date).child("flight"));
    if (stored?.key !== key) {
      if (settings.privateReserve) await authority.unlock(db, date, key, [], now);
      else await ref.update({busy: null});
    }
  }
}

async function prepare(db, settings, item, key, now) {
  const date = item.occurrenceDate;
  if (!enabled(date, settings.sailing)) return {release: true};
  const ref = dayRef(db, date);
  const snapshot = await read(ref);
  if (snapshot?.repair) return {release: true};
  if (item.kind === "reserve") {
    if (!active(snapshot, settings) || snapshot.retry?.pendingId !== item.id) return null;
    if (snapshot.completedAt || now >= closeAt(snapshot)) return null;
    const users = bindingMap(await read(db.ref("guildDraw/lineBindings")), settings.defaultGroupId);
    const owner = snapshot.retry.owner || snapshot.retry.key;
    if ((await read(authority.row(db, settings, date)))?.busy !== owner) return {release: true};
    const {value} = await change(ref, s => {
      if (s.flight || s.issue || s.repair || s.completedAt || s.revision !== item.revision ||
          s.retry?.pendingId !== item.id || !s.retry.ids.every(id => remaining(s).includes(id))) return;
      const ids = s.retry.ids;
      s.flight = {...s.retry, owner, key, startedAt: +now};
      return {...item, date, key, ...render(s, "reserve", now, users, [], ids, remaining(s).length - ids.length)};
    });
    return value;
  }
  const valid = s => {
    if (!active(s, settings) || s.repair || s.revision !== item.revision || date !== s.date) return false;
    const job = due(s, now);
    return job && job.id === item.id && job.kind === item.kind && job.time === Date.parse(item.scheduledFor);
  };
  if(item.kind==="opening" && (snapshot?.flight || snapshot?.retry || snapshot?.issue) &&
      !snapshot.completedAt && now<closeAt(snapshot)) return {release:true};
  if (!valid(snapshot)) return null;
  const users = bindingMap(await read(db.ref("guildDraw/lineBindings")), settings.defaultGroupId);
  const officers = [];
  const names = {};
  if (["departure", "escalation","opening"].includes(item.kind)) {
    const chief = normalizeMemberId(await read(db.ref("guildDraw/main/presidentMemberId")));
    const deputies = settings.sailing.deputies;
    if (!chief || (item.kind === "departure" && (!Array.isArray(deputies) || !deputies.length ||
        deputies.some(id => !normalizeMemberId(id))))) return {release: true};
    officers.push(...new Set([chief, ...(item.kind !== "escalation" ? (deputies||[]).map(String) : [])]));
    if (officers.length > 20 || (item.kind === "departure" && officers.length < 2)) return {release: true};
    await Promise.all(officers.map(async id => {
      names["m" + id] = await read(db.ref("guildDraw/main/members/" + id + "/gameName")) ||
        (id === chief ? "會長" : "副會長 #" + id);
    }));
  }
  const {value} = await change(ref, s => {
    if(item.kind==="opening" && (s.flight || s.retry || s.repair || s.issue) &&
        !s.completedAt && now<closeAt(s)) return {release:true};
    if (!valid(s)) return;
    advance(s, now);
    s.flight = {key, kind: item.kind, startedAt: +now, pendingId: item.id, revision: s.revision};
    s.updatedAt = +now;
    if(item.kind==="opening") return {snapshot:s};
    return {...item,date,key,...render({...s,names:{...s.names,...names}},item.kind,now,users,officers)};
  });
  // Read the private projection AFTER acquiring the flight: concurrent website
  // transactions must now retry and cannot change confirmations under us.
  if(value?.snapshot){
    try {
      const calls=await authority.inspect(db,settings,date);
      const s=value.snapshot;
      return {...item,date,key,...render({...s,names:{...s.names,...names},
        used:{...s.used,...calls?.confirmed},called:{...s.called,...calls?.called}},item.kind,now,users,officers)};
    } catch(error) {
      await finish(db,{date,key},"failed",now);
      throw error;
    }
  }
  return value;
}

async function finish(db, entry, result, now) {
  const {date, key} = entry;
  const {value} = await change(dayRef(db, date), s => {
    if (s.flight?.key !== key) return;
    const {kind, ids, privateReserve, owner} = s.flight;
    if (s.retry && result === "failed") {
      delete s.flight;
      return;
    }
    if (result === "sent") delete s.retry;
    if (kind === "reserve" && privateReserve && result !== "unknown") {
      s.repair = {flight: s.flight, id: key, time: +now, sent: result === "sent"};
    }
    settle(s, key, result, now);
    s.updatedAt = +now;
    return kind === "reserve" ? {ids, privateReserve, owner} : null;
  });
  if (value && result !== "unknown") {
    const updates = {busy: null};
    if (result === "sent") for (const id of value.ids) updates["called/m" + id] = +now;
    if (value.privateReserve) {
      await authority.unlock(db, date, value.owner || key, result === "sent" ? value.ids : [], now);
      await change(dayRef(db, date), s => {
        if (s.repair?.id === key) delete s.repair;
      });
    }
    else await callsRef(db, date).update(updates);
  }
}

async function view(db, settings, now = new Date(), date) {
  if (date) authority.check(validDate(date), "日期不正確");
  const days = await Promise.all((date ? [date] : [-1, 0, 1].map(i => nextDay(day(now), i)))
    .map(d => read(dayRef(db, d))));
  return Promise.all(days.filter(s => s && s.group === pendingGroupKey(settings.defaultGroupId)).map(async s => {
    const row = await authority.inspect(db, settings, s.date);
    const item = s.flight?.pendingId ?
      await read(pendingGroupRef(db, settings.defaultGroupId).child("items/" + s.flight.pendingId)) : null;
    const missing = Object.keys(s.called || {}).some(key => !row?.called?.[key]);
    const warning = s.flight ? "發送中或待核對：" + s.flight.kind + " " +
      new Date(s.flight.startedAt).toLocaleString("zh-TW", {timeZone: "Asia/Taipei",hourCycle:"h23"}) :
      row?.busy ? "補位鎖尚未解除，請核對通知與結算" :
      missing ? "網站缺少已呼叫紀錄，請核對補位資料" : "";
    return {
      date: s.date, captain: s.captain, effective: s.effective, takeoverAt: s.takeoverAt,
      departAt: s.departAt, t0: s.t0, remindAt: s.remindAt, cabinSentAt: s.cabinSentAt,
      closeAt:closeAt(s),openingSentAt:s.openingSentAt,now:+now,
      lockedUntil:item?.claim?.leaseUntil || 0,
      openAt: s.openAt, called: Object.keys(s.called || {}).map(k => k.slice(1)),
      reserves: s.reserves || [], status: s.status,
      confirmed: row?.confirmed || {}, t0Source: s.t0Source, completedAt: s.completedAt,
      repair: s.repair?.id, repairAt: s.repair?.flight.startedAt,
      flight: s.flight && {...s.flight, active: +now < s.flight.startedAt + 120000 ||
        Boolean(item?.claim?.leaseUntil > now), acceptedAt: s.flight.acceptedAt || Date.parse(item?.sentAt) || null,
        outcome: item?.sentAt || s.flight.acceptedAt ? "已有成功收據，待結算" : s.issue || "尚未完成結算"},
      issue: [s.issue, warning].filter(Boolean).join("；") ||
        (!s.departAt && s.status === "NEEDS_MANUAL_INTERVENTION" ? "逾時未指定" : ""),
    };
  }));
}

module.exports = {cancelNotices, command, finish, prepare, publish, recoverPublication, tick, view, change, dayRef, nextDue};
