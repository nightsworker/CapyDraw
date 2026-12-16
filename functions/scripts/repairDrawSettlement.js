"use strict";

// Offline preparation + explicit one-off administration. Never imported by Functions.
const fs = require("node:fs");
const path = require("node:path");
const {createHash} = require("node:crypto");
const {parseArgs} = require("node:util");
const {audit} = require("./auditDrawSettlement");
const {pruneRunHistory} = require("../lib/lineSchedule");
const {drawClaimKey, roleDigest, markDrawPublished, listHistoryEntries} = require("../lib/drawLineDelivery");
const {settleReceipt,HISTORICAL_SOURCE} = require("../lib/drawReplySettlement");
const {pendingGroupKey} = require("../lib/linePendingAnnouncements");

const project = "capydraw-7f7de";
const instance = project + "-default-rtdb.asia-southeast1.firebasedatabase.app";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const canonical = v => Array.isArray(v) ? v.map(canonical) :
  v && typeof v === "object" ?
    Object.fromEntries(Object.keys(v).sort().map(k => [k,canonical(v[k])])) : v;
const digest = v => sha(JSON.stringify(canonical(v ?? null)));
const check = (ok, reason) => { if (!ok) throw new Error(reason); };
const inScope = date => /^2026-(11-(2\d|30)|12-(0[1-7]|09|1[0-6]))$/u.test(date);
const historyPath = "guildDraw/main/history";
const HISTORY_LIMIT = 512;
const claimPath = "guildDraw/lineSchedules/drawClaims/";
const dataOf = (snapshot, logs) => ({
  history:snapshot.main.history, groups:snapshot.linePendingAnnouncements,
  group:pendingGroupKey(snapshot.lineSettings.defaultGroupId),
  claims:snapshot.lineSchedules.drawClaims, runs:snapshot.lineSchedules.tomorrowRuns, logs,
});

function locate(history, id, date) {
  const found = listHistoryEntries(history).filter(x => x.record &&
    (x.record.id === id || x.record.date === date));
  check(found.length === 1 && found[0].record.id === id && found[0].record.date === date,
    "missing-or-ambiguous-record");
  return found[0];
}

function delivery(groups, group, id, pendingId) {
  const items = Object.values(groups).flatMap(g => Object.values(g.items || {}))
    .filter(i => i.id === pendingId || (i.type === "draw" && i.drawRecordId === id));
  check(items.length === 1 && items[0].id === pendingId && groups[group]?.items?.[pendingId] === items[0],
    "ambiguous-or-foreign-delivery");
  return items[0];
}

// This particular cohort has exactly one successful delivery per record. Reject,
// rather than infer, any second delivery or new evidence not in the review.
function buildPlan(snapshot, logs) {
  const data = dataOf(snapshot, logs);
  const rows = audit(data).filter(r => r.proposed);
  return rows.map(row => {
    const {recordId, drawDate} = row;
    const evidence = row.evidence[0];
    check(inScope(drawDate) && row.proposed.lineSendCount === 1 && evidence.log === true &&
      evidence.roster && evidence.formal, "outside-approved-cohort");
    const {pendingId, sentAt} = evidence;
    check(/^[\w-]+$/u.test(pendingId), "invalid-pending-key");
    const item = delivery(data.groups, data.group, recordId, pendingId);
    const {record} = locate(data.history, recordId, drawDate);
    const claim = data.claims[drawClaimKey(recordId)];
    check(!claim.receipt && !claim.publishedCount && !claim.sentAt && claim.leaseUntil > 0 &&
      Date.parse(claim.claimedAt) <= Date.parse(sentAt) && Date.parse(sentAt) < claim.leaseUntil &&
      !["lineSentAt","lineSendCount","lineReplyReceipts","lastLineSendStatus","lastLineSendMode"]
        .some(k => Object.hasOwn(record,k)), "unexpected-publication-state");
    return {recordId, drawDate, pendingId, sentAt, lineSendCount:1, group:data.group,
      roles:roleDigest(record), recordHash:digest(record), claimHash:digest(claim),
      pendingHash:digest(item), runHash:digest(data.runs[item.runKey]),
      logTime:logs.find(l => l.id === pendingId).time, claimStatus:claim.status};
  }).sort((a,b) => a.drawDate.localeCompare(b.drawDate));
}

function manifestFor(snapshot, logs, baseline, report) {
  const entries = buildPlan(snapshot, logs);
  // Retention may drop the oldest run between the original review and the
  // new snapshot. Only recognize exact deterministic eviction, never edits.
  const oldRuns = baseline.lineSchedules.tomorrowRuns;
  const runs = snapshot.lineSchedules.tomorrowRuns;
  const retained = pruneRunHistory({...oldRuns,...runs});
  const previous = buildPlan(baseline, logs).map(e => {
    const key = baseline.linePendingAnnouncements[e.group].items[e.pendingId].runKey;
    if (oldRuns[key] && !runs[key] && !retained[key] && digest(retained) === digest(runs)) {
      return {...e,runHash:digest(null)};
    }
    return e;
  });
  const reviewed = report.split(/\r?\n/u).map(l => l.split(" | "))
    .filter(r => r[2] === "A" && r[7]?.includes("Z"));
  check(entries.length === 26 && reviewed.length === 26 && digest(entries) === digest(previous) &&
    entries.every(e => reviewed.some(r => r[0] === e.drawDate && r[1] === e.recordId &&
      r[6].includes(e.sentAt + " " + e.pendingId + " "))), "baseline-mismatch");
  return {version:1, project, instance, snapshotHash:digest(snapshot), evidenceHash:digest(logs), entries};
}

function states(entry, original, claim) {
  const {recordId,drawDate,pendingId,roles,sentAt} = entry;
  const receipt = {recordId,drawDate,pendingId,roles,sentAt,minimumCount:1,
    source:HISTORICAL_SOURCE,group:entry.group,
    pendingHash:entry.pendingHash,logTime:entry.logTime};
  const pending = {...claim,status:"publication-pending",leaseUntil:0,updatedAt:sentAt,receipt};
  const sent = {...pending,status:"sent",sentAt,publishedCount:1};
  const published = {...original,lineSentAt:sentAt,lineSendCount:1,lastLineSendStatus:"sent",
    lastLineSendMode:"reply",lineReplyReceipts:{[pendingId]:sentAt}};
  return {receipt,pending,sent,published};
}

const get = async ref => (await ref.get()).val();

// Preserve Hotfix cold-cache semantics and CAS within each exact child.
// Abort on any drift, including membership, ordering, or an unrelated row edit.
function guarded(ref, expected, desired, stage) {
  return {transaction:async update => {
    const tx = await ref.transaction(current => {
      if (current === null) return null;
      if (digest(current) !== digest(expected)) return;
      const next = update(current);
      if (next && digest(next) === digest(desired)) return next;
    });
    check(tx.committed && digest(tx.snapshot.val()) === digest(desired), "cas-conflict-" + stage);
    return tx;
  }};
}

async function inspect(db, entry, state) {
  const {recordId,drawDate,pendingId} = entry;
  const claimRef = db.ref(claimPath + drawClaimKey(recordId));
  const [history, claim, groups, groupId] = await Promise.all([
    get(db.ref(historyPath).orderByKey().limitToFirst(HISTORY_LIMIT + 1)),
    get(claimRef), get(db.ref("guildDraw/linePendingAnnouncements")),
    get(db.ref("guildDraw/lineSettings/defaultGroupId")),
  ]);
  // Never infer uniqueness from a truncated page. The extra row is a sentinel.
  check(Object.values(history || {}).filter(Boolean).length <= HISTORY_LIMIT,"history-limit-exceeded");
  check(groupId && pendingGroupKey(groupId) === entry.group, "group-changed");
  const item = delivery(groups, entry.group, recordId, pendingId);
  check(digest(item) === entry.pendingHash, "pending-changed");
  const run = await get(db.ref("guildDraw/lineSchedules/tomorrowRuns/" + item.runKey));
  check(digest(run) === entry.runHash, "run-changed");
  const {record,key} = locate(history,recordId,drawDate);
  const published = digest(record) === digest(state.published);
  check(published || digest(record) === entry.recordHash, "history-changed");
  const phase = digest(claim) === entry.claimHash ? "original" :
    digest(claim) === digest(state.pending) ? "pending" :
      digest(claim) === digest(state.sent) ? "sent" : null;
  check(phase && !(published && phase === "original"), "claim-or-publication-changed");
  return {recordRef:db.ref(historyPath + "/" + key),claimRef,phase,published};
}

async function repairOne(db, entry, snapshot, apply) {
  const {recordId,drawDate} = entry;
  const {record} = locate(snapshot.main.history,recordId,drawDate);
  const claim = snapshot.lineSchedules.drawClaims[drawClaimKey(recordId)];
  const state = states(entry,record,claim);
  let live = await inspect(db,entry,state);
  if (live.published && live.phase === "sent") return "already-settled";
  if (!apply) return live.phase === "original" ? "eligible" : "recoverable";
  if (live.phase === "original") {
    await guarded(live.claimRef,claim,state.pending,"receipt").transaction(() => state.pending);
    live = await inspect(db,entry,state);
  }
  check(live.phase !== "original","receipt-lost");
  const recordRef = guarded(live.recordRef,record,state.published,"history");
  const claimRef = guarded(live.claimRef,state.pending,state.sent,"claim");
  if (live.phase === "sent") {
    if (!live.published) await markDrawPublished(recordRef,{...state.receipt,deliveryMode:"reply"});
  } else if (live.published) {
    check(digest(await get(live.recordRef)) === digest(state.published),"history-changed");
    await claimRef.transaction(() => state.sent);
  } else {
    await settleReceipt({receipt:state.receipt,recordRef,claimRef});
  }
  const final = await inspect(db,entry,state);
  check(final.published && final.phase === "sent","post-check-failed");
  return "repaired";
}

function options(args) {
  const str = {type:"string"};
  const {values:v} = parseArgs({args, options:{
    project:str, bundle:str, approval:str, record:str, batch:{type:"boolean"}, apply:{type:"boolean"},
  }});
  check(v.bundle && v.project === project && !(v.batch && v.record),"invalid-project-or-scope");
  if (v.apply) check(/^[a-f0-9]{64}$/u.test(v.approval || "") &&
    (v.batch || Boolean(v.record)), "explicit-approval-and-scope-required");
  return v;
}

function loadBundle(dir, approval) {
  const read = n => fs.readFileSync(path.join(dir,n));
  const required = ["guildDraw.json","delivery-evidence.json","database.rules.json","manifest.json","repair-manifest.json"];
  const sums = read("SHA256SUMS.txt").toString().trim().split(/\r?\n/u);
  for (const name of required) check(sums.includes(sha(read(name))+"  "+name),"backup-checksum-failed");
  const bytes = read("repair-manifest.json");
  const fingerprint = sha(bytes);
  check(approval === undefined || fingerprint === approval,"unapproved-manifest");
  const snapshot = JSON.parse(read("guildDraw.json"));
  const logs = JSON.parse(read("delivery-evidence.json"));
  const plan = JSON.parse(bytes);
  const entries = buildPlan(snapshot,logs);
  check(entries.length === 26 && digest(plan) === digest({version:1,project,instance,
    snapshotHash:digest(snapshot),evidenceHash:digest(logs),entries}),"manifest-mismatch");
  return {snapshot,entries,fingerprint};
}

async function verifyPilot(db,entries,snapshot) {
  const pilot = entries.find(e => e.drawDate === "2026-12-16");
  check(pilot && await repairOne(db,pilot,snapshot,false) === "already-settled","pilot-not-verified");
}

async function main(args) {
  const v = options(args);
  const {snapshot,entries,fingerprint} = loadBundle(v.bundle,v.approval);
  const selected = entries.filter(e => !v.record || e.recordId === v.record);
  check(selected.length && (!v.record || selected.length === 1),"unknown-record");
  check(!process.env.FIREBASE_DATABASE_EMULATOR_HOST,"production-cli-emulator-override");
  const {initializeApp,deleteApp,applicationDefault} = require("firebase-admin/app");
  const {getDatabase} = require("firebase-admin/database");
  const credential = applicationDefault();
  check(await credential.getProjectId() === project,"credential-project-mismatch");
  const app = initializeApp({projectId:project,databaseURL:"https://" + instance,credential});
  try {
    const db = getDatabase(app);
    const mode = v.apply ? "apply" : "dry-run";
    console.log({mode,project,fingerprint,count:selected.length});
    if (v.apply && v.batch) {
      // Never silently include the pilot in the first batch or repair an
      // overwritten pilot without separate single-record approval.
      await verifyPilot(db,entries,snapshot);
      for (const entry of selected) {
        try {
          await repairOne(db,entry,snapshot,false);
        } catch (error) {
          console.error(entry.drawDate,"preflight",safeReason(error));
          throw error;
        }
      }
    }
    for (const entry of selected) {
      if (v.batch && v.apply && entry.drawDate === "2026-12-16") continue;
      try {
        const status = await repairOne(db,entry,snapshot,v.apply === true);
        console.log(entry.drawDate,status);
      } catch (error) {
        console.error(entry.drawDate,"stopped",safeReason(error));
        process.exitCode = 1;
        if (v.apply) break;
      }
    }
  } finally {
    await deleteApp(app);
  }
}

function safeReason(error) {
  return /^[a-z-]{3,64}$/u.test(error.message) ? error.message : "unexpected-error";
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(safeReason(error));
  process.exitCode = 1;
});
module.exports = {manifestFor,loadBundle,options,digest,repairOne,states,dataOf,verifyPilot};
