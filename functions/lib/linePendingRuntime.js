"use strict";

const {isDrawPublishedToLine} = require("./drawKnowledge");
const {
  claimDrawSend,
  drawClaimKey,
  findHistoryRecord,
  finishDrawClaim,
  listHistoryEntries,
} = require("./drawLineDelivery");
const {saveReceipt, settleReceipt, report} = require("./drawReplySettlement");
const {
  claimPendingBatch,
  isPendingCarrierEvent,
  pendingGroupRef,
  settlePendingBatch,
  webhookEventId,
} = require("./linePendingAnnouncements");

function normalReplyMessages(value) {
  return (Array.isArray(value) ? value : [])
    .filter((message) => message && typeof message === "object" && message.type)
    .slice(0, 5);
}

function pendingClaimCapacity(normalCount) {
  return normalCount >= 5 ? 1 : Math.max(1, 5 - normalCount);
}

function replyPayload(normalMessages, pendingMessages) {
  const pending = (Array.isArray(pendingMessages) ? pendingMessages : []).slice(0, 5);
  const normal = normalReplyMessages(normalMessages).slice(0, Math.max(0, 5 - pending.length));
  return [...normal, ...pending].slice(0, 5);
}

async function prepareClaimedPending({claim, historyRef, drawClaimsRef, now, renderDraw, logSettlement}) {
  const ready = [];
  const cancelledIds = [];
  const releasedIds = [];
  const drawClaims = new Map();
  let historyValue = null;
  let historyLoaded = false;

  for (const item of claim.items) {
    if (item.type !== "draw") {
      ready.push(item);
      continue;
    }
    if (!historyLoaded) {
      historyValue = (await historyRef.get()).val();
      historyLoaded = true;
    }
    const found = findHistoryRecord(historyValue, item.drawRecordId);
    if (!found || isDrawPublishedToLine(found.record) || claim.sentDrawIds?.has(item.drawRecordId) ||
        listHistoryEntries(historyValue).filter(x => x.record?.id === item.drawRecordId).length !== 1) {
      cancelledIds.push(item.id);
      continue;
    }
    const drawClaim = await claimDrawSend(drawClaimsRef.child(drawClaimKey(item.drawRecordId)), {
      recordId: item.drawRecordId,
      owner: "reply",
      retryNamespace: `reply:${item.id}`,
      allowRepublish: false,
      now,
    });
    if (!drawClaim.claimed) {
      if (["publication-pending","unverified-reply"].includes(drawClaim.reason)) {
        report(logSettlement,{recordId:found.record.id,drawDate:found.record.date,pendingId:item.id},
          "claim",false,drawClaim.reason);
        cancelledIds.push(item.id);
      } else if (drawClaim.reason === "already-sent") cancelledIds.push(item.id);
      else releasedIds.push(item.id);
      continue;
    }
    const claimRef = drawClaimsRef.child(drawClaimKey(item.drawRecordId));
    try {
      ready.push(renderDraw ? await renderDraw(found.record, item) : item);
      drawClaims.set(item.id, {claim:drawClaim, claimRef, record:found.record, recordRef:historyRef.child(found.key)});
    } catch {
      // No request left this process. A safe render retry must not look
      // like a crashed invocation with unknown LINE delivery.
      await finishDrawClaim(claimRef,drawClaim,"failed",{now,errorType:"draw-render-failed"});
      releasedIds.push(item.id);
    }
  }
  return {ready, cancelledIds, releasedIds, drawClaims};
}

async function finishDownstreamState({db, item, drawState, sentAt, logSettlement}) {
  const warnings = [];
  if (item.type === "draw" && drawState) {
    try {
      if (!drawState.saved) drawState.saved = await saveReceipt(drawState,item,sentAt,logSettlement);
      await settleReceipt(drawState,logSettlement);
    } catch {
      if (!drawState.saved) report(logSettlement,drawState.receipt,"receipt",false,"receipt-retry-failed");
      warnings.push("publication-failed");
    }
  }
  if (item.runPath) {
    const scheduledMs = Date.parse(item.scheduledFor);
    await db.ref(item.runPath).update({
      status: "sent-via-reply",
      sentAt,
      updatedAt: sentAt,
      replyDelayMs: Number.isFinite(scheduledMs) ? Math.max(0, Date.parse(sentAt) - scheduledMs) : null,
    });
  }
  if (item.type === "fixed" && item.scheduleId) {
    await db.ref(`guildDraw/lineSchedules/items/${item.scheduleId}`).update({
      lastRunAt: sentAt,
      lastRunStatus: "sent-via-reply",
    });
  } else if (item.type === "draw") {
    await db.ref("guildDraw/lineSchedules/tomorrowDraw").update({
      lastRunAt: sentAt,
      lastRunStatus: "sent-via-reply",
    });
  }
  return warnings;
}

async function failDrawClaims(drawClaims, error, now = new Date()) {
  await Promise.all([...drawClaims.values()].map(({claim, claimRef}) =>
    finishDrawClaim(claimRef, claim, "failed", {
      now,
      errorType: error && (error.code || error.lineStatus || error.name),
    })));
}

async function consumePendingAnnouncements({
  logSettlement,
  db,
  event,
  defaultGroupId,
  normalMessages = [],
  sendReply,
  ensurePlans,
  renderDraw,
  now = new Date(),
} = {}) {
  const normal = normalReplyMessages(normalMessages);
  if (!isPendingCarrierEvent(event, defaultGroupId)) {
    if (normal.length && event && event.replyToken) {
      await sendReply(normal, {pendingIds: []});
    }
    return {status: normal.length ? "normal-only" : "ineligible", messages: normal,
      sentPending: []};
  }

  const groupRef = pendingGroupRef(db, defaultGroupId);
  const claim = await claimPendingBatch(groupRef, {
    eventId: webhookEventId(event),
    maxItems: pendingClaimCapacity(normal.length),
    now,
  });
  if (!claim.claimed) {
    if (normal.length) await sendReply(normal, {pendingIds: []});
    return {status: normal.length ? "normal-only" : claim.reason, claim, messages: normal,
      sentPending: []};
  }

  const historyRef = db.ref("guildDraw/main/history");
  if (ensurePlans && claim.items.some(item => item.type === "draw")) await ensurePlans();
  const drawClaimsRef = db.ref("guildDraw/lineSchedules/drawClaims");
  const prepared = await prepareClaimedPending({claim, historyRef, drawClaimsRef, now, renderDraw, logSettlement});
  const messages = replyPayload(normal, prepared.ready.map((item) => item.message));
  if (!messages.length) {
    await settlePendingBatch(groupRef, claim, {
      cancelledIds: prepared.cancelledIds,
      releasedIds: prepared.releasedIds,
      sentAt: now.toISOString(),
    });
    return {status: "nothing-to-send", claim, sentPending: []};
  }

  try {
    await sendReply(messages, {pendingIds: prepared.ready.map((item) => item.id)},
      new Map(prepared.ready.filter((item) => item.type === "draw" && item.mentionFallbacks)
        .map((item) => [item.message, item.mentionFallbacks])));
  } catch (error) {
    await failDrawClaims(prepared.drawClaims, error, new Date());
    await settlePendingBatch(groupRef, claim, {
      cancelledIds: prepared.cancelledIds,
      releasedIds: [...prepared.releasedIds, ...prepared.ready.map((item) => item.id)],
      sentAt: new Date().toISOString(),
      error: String(error && (error.code || error.lineStatus || error.name) || "reply-failed"),
    });
    throw error;
  }

  const sentAt = new Date().toISOString();
  const sentIds = prepared.ready.map((item) => item.id);
  const warnings = [];
  for (const item of prepared.ready) {
    const state = prepared.drawClaims.get(item.id);
    if (!state) continue;
    try {
      state.saved = await saveReceipt(state,item,sentAt,logSettlement);
    } catch {
      report(logSettlement,state.receipt,"receipt",false,"receipt-write-failed");
    }
  }
  try {
    const settled = await settlePendingBatch(groupRef, claim, {
      sentIds,
      cancelledIds: prepared.cancelledIds,
      releasedIds: prepared.releasedIds,
      sentAt,
    });
    for (const [id,state] of prepared.drawClaims) {
      if (!settled?.settledItems.some(x => x.id === id && x.status === "sent")) {
        warnings.push("pending-not-committed");
        report(logSettlement,state.receipt,"pending",false,"pending-not-committed");
      }
    }
  } catch (error) {
    if (!prepared.drawClaims.size) throw error;
    warnings.push("pending-settlement-failed");
    for (const state of prepared.drawClaims.values()) {
      report(logSettlement,state.receipt,"pending",false,"pending-write-failed");
    }
  }
  for (const item of prepared.ready) {
    const drawState = prepared.drawClaims.get(item.id);
    try {
      warnings.push(...await finishDownstreamState({db,item,drawState,sentAt,logSettlement}));
    } catch (error) {
      if (!prepared.drawClaims.size) throw error;
      warnings.push("run-update-failed");
      if (drawState) report(logSettlement,drawState.receipt,"run",false,"run-update-failed");
    }
  }
  return {
    status: sentIds.length ? "sent-via-reply" : "normal-only",
    claim,
    messages,
    sentPending: prepared.ready,
    cancelledIds: prepared.cancelledIds,
    leftoverNormalCount: Math.max(0, normal.length - (messages.length - sentIds.length)),
    warnings,
  };
}

module.exports = {
  consumePendingAnnouncements,
  normalReplyMessages,
  pendingClaimCapacity,
  prepareClaimedPending,
  replyPayload,
};
