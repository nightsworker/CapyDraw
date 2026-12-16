"use strict";

const {day, nextDay} = require("./reservePlans");
const {normalizeMemberId} = require("./memberIdentity");
const {isDrawPublishedToLine} = require("./drawKnowledge");
const {pendingAnnouncementId} = require("./linePendingAnnouncements");

const HOUR = 3600000;
const at = (date, time) => Date.parse(date + "T" + time + ":00+08:00");
const hm = ms => new Date(ms + 8 * HOUR).toISOString().slice(11, 16);
const formatError = "請使用 24 小時制指定發船時間，\n例如「!發船時間 10:30」，\n或輸入「!發船時間 立刻」。";
const unavailable = "⚠️ 目前尚未取得有效的發船名單，請等候抽籤公告公布。";

function enabled(date, config) {
  const start = config?.startDate;
  return config?.enabled === true && /^\d{4}-\d\d-\d\d$/u.test(start) &&
    Number.isFinite(at(start, "00:00")) && day(at(start, "00:00")) === start && date >= start;
}

function rosterFor(record, config, now) {
  const date = record?.date;
  if (!record?.id || !enabled(date, config) ||
      ![day(now), nextDay(day(now))].includes(date)) return null;
  const {captain, guardian, cabin4} = record.memberIdentity || {};
  const reserves = record.lineReserveIdentity || record.memberIdentity?.reserves || [];
  if (!Array.isArray(cabin4) || cabin4.length !== 5 || !Array.isArray(reserves) ||
      reserves.length > 5) return null;
  const roster = [captain, guardian, ...cabin4, ...reserves];
  const ids = roster.map(x => normalizeMemberId(x?.memberId));
  if (ids.includes(null) || new Set(ids).size !== ids.length ||
      roster.some(x => !x.nameSnapshot)) return null;
  return {
    date, recordId: record.id, publishedAt: record.lineSentAt,
    captain: ids[0], guardian: ids[1], effective: ids[0],
    cabin: ids.slice(2, 7), reserves: ids.slice(7),
    names: Object.fromEntries(roster.map((x, i) => ["m" + ids[i], x.nameSnapshot])),
    revision: 0, createdAt: +now, updatedAt: +now, status: "WAITING_CAPTAIN",
  };
}

function fromDraw(record, config, now) {
  return isDrawPublishedToLine(record) && Date.parse(record.lineSentAt) <= now ?
    rosterFor(record, config, now) : null;
}

function validDate(date) {
  return typeof date === "string" && /^\d{4}-\d\d-\d\d$/u.test(date) &&
    Number.isFinite(at(date, "00:00")) && day(at(date, "00:00")) === date;
}

function closeAt(s) {
  return s.t0 ? s.t0 + 10 * HOUR : 0;
}

function advance(s, now) {
  const midnight = at(s.date, "00:00");
  if (s.completedAt || (s.openAt && now >= closeAt(s))) {
    s.completedAt ||= closeAt(s);
    if (s.retry && !s.flight && !s.repair) {
      s.repair = {flight:s.retry, id:s.retry.key, sent:false, time:+now};
      delete s.retry;
    }
    s.status = "COMPLETED";
    return;
  }
  if (s.issue || s.flight) return;
  if (s.t0) {
    s.status = now >= s.openAt ?
      (remaining(s).length ? "REPLACEMENT_OPEN" : "REPLACEMENT_EXHAUSTED") :
      now >= s.remindAt && !s.cabinSentAt ? "CABIN4_REMINDER_DUE" : "DEPARTURE_NOTICE_SENT";
  } else if (now >= midnight + 24 * HOUR) {
    s.issue = "航次已跨日，請人工核對";
    s.status = "NEEDS_MANUAL_INTERVENTION";
  } else if (s.requestedAt) {
    s.status = now >= s.departAt ? "DEPARTURE_NOTICE_PENDING" : "DEPARTURE_SCHEDULED";
  } else if (now >= midnight + 12.5 * HOUR) {
    s.effective = s.guardian;
    s.takeoverAt ||= midnight + 12.5 * HOUR;
    s.status = now >= at(s.date, "14:01") ? "NEEDS_MANUAL_INTERVENTION" : "WAITING_GUARDIAN";
  }
}

function remaining(s) {
  return (s.reserves || []).filter(id => !s.called?.["m" + id] && !s.used?.["m" + id]);
}

function due(s, now) {
  if (s.issue || s.flight || s.completedAt || (s.openAt && now >= closeAt(s))) return null;
  let kind, time;
  if (s.t0) {
    if (now >= s.openAt) {
      kind = "opening";
      time = s.openAt;
    } else {
      if (s.cabinSentAt) return null;
      kind = "cabin";
      time = s.remindAt;
    }
  } else if (day(now) !== s.date) return null;
  else if (s.departAt) {
    kind = "departure";
    time = s.departAt;
  } else if (now >= at(s.date, "14:01")) {
    kind = "escalation";
    time = at(s.date, "14:01");
  } else if (now >= at(s.date, "12:30")) {
    kind = "takeover";
    time = at(s.date, "12:30");
  } else {
    kind = "morning";
    time = at(s.date, "08:00");
  }
  if (now < time || s[kind + "SentAt"]) return null;
  const id = pendingAnnouncementId("sailing", [s.date, s.recordId, kind, s.revision, time].join(":"));
  return {id, kind, time};
}

function setTime(s, args, memberIds, now) {
  if (s.t0) return "⚠️ 今日發船流程已啟動，無法再修改發船時間。";
  if (s.flight || s.issue || s.repair) return "⚠️ 公告發送中或待人工核對，暫時無法修改。";
  advance(s, now);
  const tomorrow = s.date === nextDay(day(now));
  if (!tomorrow && s.date !== day(now)) return unavailable;
  if (now >= at(s.date, "14:01")) return "⚠️ 已超過今日發船時間上限，請聯絡會長協助處理。";
  if (!memberIds.has(s.effective)) {
    return s.takeoverAt && memberIds.has(s.captain) ?
      "⚠️ 今日發船權限已移交守護天使，請由守護天使指定發船時間。" :
      "⚠️ 目前只有指定的船長或接替船長的守護天使可以使用此指令喔！";
  }
  const instant = ["立刻", "馬上", "現在"].includes(args);
  if (tomorrow && instant) return "⚠️ 明天的船還不能現在發啦！\n請先指定明日的發船時間，例如「!發船時間 10:30」。";
  if (!instant && !/^(?:[01]?\d|2[0-3]):[0-5]\d$/u.test(args)) return formatError;
  const time = instant ? hm(+now) : args.padStart(5, "0");
  if (time > "14:00") return "⚠️ 發船時間最晚只能指定到 14:00，請重新指定時間喔！";
  const target = at(s.date, time);
  if (target + 60000 <= now) return "⚠️ " + time +
    " 已經過去了，請重新指定尚未到達的時間。\n如果現在就可以發船，請輸入「!發船時間 立刻」。";
  const old = s.departAt;
  s.departAt = target;
  s.requestedAt = +now;
  s.requestedBy = s.effective;
  s.revision++;
  delete s.queued;
  advance(s, now);
  if (old) return "✅ 發船時間已由 " + hm(old) + " 調整為 " + time + "，\n本喵會按照新的時間通知。";
  if (tomorrow) return "🚢 收到！已將明日（" + s.date.slice(5).split("-").map(Number).join("/") +
    "）發船時間設定為 " + time + "。\n時間到了本喵會通知會長及副會長！";
  return "🚢 收到！已將今日發船時間設定為 " + time + "，\n時間到了本喵會自動通知會長及副會長協助發船！";
}

function settle(s, key, result, now) {
  if (s.flight?.key !== key) return;
  const {kind, ids} = s.flight;
  if (result === "unknown") {
    s.issue = "LINE 送達結果不明，請人工核對";
    s.status = "NEEDS_MANUAL_INTERVENTION";
    return;
  }
  delete s.flight;
  if (result === "sent") {
    if (kind === "departure" && !s.t0) {
      s.t0 = +now;
      s.t0Source = "line";
      s.remindAt = +now + 8 * HOUR;
      s.openAt = +now + 9 * HOUR;
    }
    if (kind === "reserve") {
      s.called ||= {};
      for (const id of ids) s.called["m" + id] = +now;
    } else s[kind + "SentAt"] = +now;
  }
  advance(s, now);
}

module.exports = {advance, at, due, enabled, fromDraw, rosterFor, hm, remaining, setTime, settle, unavailable,
  closeAt, validDate};
