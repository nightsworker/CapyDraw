"use strict";

const {drawClaimKey, markDrawPublished, roleDigest, listHistoryEntries} = require("./drawLineDelivery");
const {isDrawPublishedToLine} = require("./drawKnowledge");

// Reconstructed receipts belong exclusively to the manifest-guarded repair
// tool. They are never live authorization, even on today's date.
const HISTORICAL_SOURCE = "historical-reply-reconstruction-v1";

function report(log, receipt, stage, committed, category = null) {
  const safe = value => typeof value === "string" && /^[\w-]{1,128}$/u.test(value) &&
    !/[UCR][0-9a-f]{32}/iu.test(value) ? value : "invalid";
  log?.({drawRecordId:safe(receipt.recordId), drawDate:safe(receipt.drawDate),
    pendingId:safe(receipt.pendingId), stage, committed, errorCategory:category,
    recoveryRequired:Boolean(category)});
}

async function saveReceipt(state, item, sentAt, log) {
  const {claimRef,claim,record} = state;
  const receipt = {recordId:record.id,drawDate:record.date,roles:roleDigest(record),
    ...(state.group ? {group:state.group} : {}),
    pendingId:item.id,sentAt,reserveSnapshot:item.reserveSnapshot || null,
    minimumCount:Math.max(Number(record.lineSendCount)||0,claim.state.publishedCount||0)+1};
  state.receipt = receipt;
  const tx = await claimRef.transaction(current => {
    if (current === null) return null;
    if (current?.receipt?.pendingId === item.id && current.receipt.sentAt === sentAt &&
        current.status === "publication-pending") return current;
    if (current?.status !== "sending" || current.recordId !== record.id ||
        current.attempt !== claim.state.attempt || current.retryKey !== claim.state.retryKey) return;
    return {...current,status:"publication-pending",receipt,leaseUntil:0,updatedAt:sentAt};
  });
  if (!tx.committed || !tx.snapshot.val()) throw new Error("Receipt conflict");
  report(log,receipt,"receipt",true);
  return receipt;
}

async function settleReceipt({recordRef,claimRef,receipt}, log) {
  let stage = "history";
  try {
    const published = await markDrawPublished(recordRef,{...receipt,deliveryMode:"reply"});
    report(log,receipt,stage,true);
    stage = "claim";
    const tx = await claimRef.transaction(current => {
      if (current === null) return null;
      if (current?.receipt?.pendingId !== receipt.pendingId || current.receipt.sentAt !== receipt.sentAt ||
          current.recordId !== receipt.recordId || !["publication-pending","sent"].includes(current.status)) return;
      return {...current,status:"sent",sentAt:receipt.sentAt,updatedAt:receipt.sentAt,
        publishedCount:published.lineSendCount,leaseUntil:0};
    });
    if (!tx.committed || !tx.snapshot.val()) throw new Error("Stale receipt");
    report(log,receipt,stage,true);
    return published;
  } catch (e) {
    report(log,receipt,stage,false,e.code === "draw_publication_not_committed" ?
      "missing-or-changed-record" : "transaction-failed");
    throw e;
  }
}

// DB-only retry. No send callback, group message, scheduler or Push involved.
async function retrySettlement(db, recordId, log, {verifyReceipt, onPublished} = {}) {
  const claimRef = db.ref("guildDraw/lineSchedules/drawClaims/" + drawClaimKey(recordId));
  const claim = (await claimRef.get()).val();
  if (claim?.recordId !== recordId || claim.owner !== "reply" || claim.receipt?.recordId !== recordId ||
      !["sent","publication-pending"].includes(claim.status)) throw new Error("Missing verified receipt");
  const {receipt} = claim;
  if (receipt.source === HISTORICAL_SOURCE) throw new Error("Historical repair manifest required");
  if (verifyReceipt) await verifyReceipt(receipt);
  const history = db.ref("guildDraw/main/history");
  const matches = listHistoryEntries((await history.get()).val()).filter(x => x.record?.id === recordId);
  if (matches.length !== 1) throw new Error("Missing or ambiguous record");
  const {key, record} = matches[0];
  // A failed downstream hook must not rewrite an already settled publication.
  const settled = claim.status === "sent" && record.date === receipt.drawDate &&
    roleDigest(record) === receipt.roles && record.lineSentAt === receipt.sentAt &&
    record.lineReplyReceipts?.[receipt.pendingId] === receipt.sentAt &&
    isDrawPublishedToLine(record) && Number(record.lineSendCount) >= receipt.minimumCount;
  const published = settled ? record :
    await settleReceipt({claimRef,receipt,recordRef:history.child(key)}, log);
  if (onPublished) await onPublished(published);
  return published;
}

module.exports = {saveReceipt, settleReceipt, retrySettlement, report, HISTORICAL_SOURCE};
