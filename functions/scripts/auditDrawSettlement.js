"use strict";

// No database writes or LINE requests. The caller provides a read-only snapshot.
const {isDrawPublishedToLine} = require("../lib/drawKnowledge");
const {drawClaimKey} = require("../lib/drawLineDelivery");
const {normalizeLineMember,formatDrawDate} = require("../lib/line");
const {createHash} = require("node:crypto");

function rosterMatches(record,item) {
  const m = record.memberIdentity;
  const reserves = item.reserveSnapshot?.identity;
  if (!m?.captain || !m.guardian || m.cabin4?.length !== 5 || reserves?.length !== 5 ||
      m.reserves?.length !== reserves.length) return false;
  const roster = [m.captain,m.guardian,...m.cabin4,...m.reserves];
  if (new Set(roster.map(x=>x.memberId)).size !== roster.length ||
      !roster.every(x=>x.memberId && x.nameSnapshot)) return false;
  const lines = item.message?.text?.split("\n") || [];
  const name = x => normalizeLineMember(x).gameId.replaceAll("{","{{").replaceAll("}","}}");
  const role = (i,label,x) => {
    const expected = label + name(x);
    const line = lines[i] || "";
    return line === expected || (line.startsWith(expected + " ") &&
      /^(?:\{mention\d+\}|@.+)$/u.test(line.slice(expected.length+1)));
  };
  return role(2,formatDrawDate(record.date)+"船長：",m.captain) &&
    role(3,"守護天使：",m.guardian) &&
    m.cabin4.every((x,i)=>role(i+6,(i+1)+". ",x)) &&
    reserves.every((x,i)=>x.memberId === m.reserves[i].memberId &&
      name(x) === name(m.reserves[i]) && role(i+13,(i+1)+". ",x));
}

function audit({history,groups,group,runs,claims,logs}) {
  const records = Object.values(history).filter(Boolean);
  const all = Object.values(groups).flatMap(g=>Object.values(g.items || {}));
  return records.map(r=>{
    const claim = claims[drawClaimKey(r.id)];
    const items = all.filter(i=>i.type==="draw" && i.drawRecordId===r.id);
    const sent = items.filter(i=>i.status==="sent" && i.sentVia==="reply" &&
      Number.isFinite(Date.parse(i.sentAt))).sort((a,b)=>a.sentAt.localeCompare(b.sentAt));
    const evidence = sent.map(i=>{
      const run = runs[i.runKey];
      const matches = logs.filter(l=>l.id===i.id);
      return {pendingId:i.id,sentAt:i.sentAt,formal:groups[group]?.items?.[i.id]===i,
        run:run ? run.status==="sent-via-reply" && run.sentAt===i.sentAt && run.targetDrawDate===r.date : null,
        log:matches.length ? matches.length===1 && Math.abs(Date.parse(matches[0].time)-Date.parse(i.sentAt))<60000 : null,
        roster:rosterMatches(r,i)};
    });
    const category = isDrawPublishedToLine(r) ? "D" : sent.length ? "A" :
      claim || items.length || r.lineSentAt || r.lineSendCount ? "B" : "C";
    const eligible = category==="A" && !r.lineSentAt && !r.lineSendCount && !r.lineReplyReceipts &&
      records.filter(x=>x.id===r.id || x.date===r.date).length===1 &&
      claim?.recordId===r.id && claim.status==="sending" && claim.owner==="reply" &&
      claim.leaseUntil<Date.now() && sent.length===items.length &&
      new Set(sent.map(i=>i.id)).size===sent.length &&
      evidence.every(e=>e.formal && e.roster && e.run!==false && e.log!==false && (e.run || e.log));
    return {category,drawDate:r.date,recordId:r.id,evidence,lineSentAt:r.lineSentAt||null,
      lineSendCount:r.lineSendCount??null,claim:claim?.status||null,
      proposed:eligible ? {lineSentAt:sent.at(-1).sentAt,lineSendCount:sent.length,claim:"sent",
        lastLineSendStatus:"sent",lastLineSendMode:"reply",receiptIds:sent.map(i=>i.id)} : null};
  });
}

// Re-read all sources before accepting a preview. A future authorized
// writer must repeat the record comparison inside the record transaction.
function preview(data) {
  const rows = audit(data);
  const receipts = rows.filter(x=>x.proposed).map(x=>{
    const record = Object.values(data.history).find(r=>r?.id===x.recordId);
    const claim = data.claims[drawClaimKey(record.id)];
    const fingerprint = createHash("sha256").update(JSON.stringify([record,claim,x])).digest("hex");
    return {recordId:record.id,fingerprint};
  });
  return {rows,receipts};
}

module.exports = {audit,rosterMatches,preview};
