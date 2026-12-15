"use strict";

const plans = require("./reservePlans");
const {buildDrawLineMessage} = require("./line");

async function syncReservePlans(mainRef, now = new Date()) {
  return mainRef.transaction(current => {
    // A new Admin SDK instance starts with an empty local cache. Returning
    // null keeps the transaction alive so the server can retry with real data.
    if (current === null) return null;
    if (!current || (!Object.keys(current.members || {}).length && !(current.guildMembers || []).length)) return;
    const working = JSON.parse(JSON.stringify(current));
    plans.ensure(working, {now});
    return JSON.stringify(working) === JSON.stringify(current) ? undefined : working;
  });
}

async function syncReservePlansIfNeeded(mainRef, now = new Date()) {
  // Writer contract: every supported mutation of reserve inputs either runs
  // plans.ensure() before its root write/transaction, or calls the full sync
  // before publishing a draw. Therefore a current persisted marker proves the
  // dated plans were reconciled; process memory is never part of correctness.
  const markerSnapshot = await mainRef.child(plans.SYNC_MARKER_KEY).get();
  if (plans.isSyncMarkerCurrent(markerSnapshot.val(), now)) {
    return {status: "current", transaction: null};
  }
  const transaction = await syncReservePlans(mainRef, now);
  const marker = transaction && transaction.snapshot &&
    transaction.snapshot.child(plans.SYNC_MARKER_KEY).val();
  return {
    status: transaction && transaction.committed ? "synced" :
      plans.isSyncMarkerCurrent(marker, now) ? "current-after-race" : "not-synced",
    transaction,
  };
}

function renderPendingDraw(record, item, bindings, groupId, sailing = false) {
  const {message, mentionFallbacks} = buildDrawLineMessage(
    record, bindings || {}, groupId, {useCurrentReserves: true, sailing});
  const originalText = item.message && item.message.text || "";
  const prefix = originalText.includes("\n\n") ? originalText.split("\n\n")[0] : "";
  return {
    ...item,
    mentionFallbacks,
    message: {...message, text: prefix ? `${prefix}\n\n${message.text}` : message.text},
    reserveSnapshot: {
      names: record.reserves || [],
      identity: record.memberIdentity && record.memberIdentity.reserves || record.reserves || [],
    },
  };
}

module.exports = {syncReservePlans, syncReservePlansIfNeeded, renderPendingDraw};
