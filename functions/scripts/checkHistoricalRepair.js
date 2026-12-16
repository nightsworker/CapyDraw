"use strict";

// Never initialize a production app or accept a remote database URL.
const {randomUUID} = require("node:crypto");
const {initializeApp, deleteApp} = require("firebase-admin/app");
const {getDatabase} = require("firebase-admin/database");
const {loadBundle,repairOne,digest,states,dataOf,verifyPilot} = require("./repairDrawSettlement");
const {audit} = require("./auditDrawSettlement");
const {drawClaimKey} = require("../lib/drawLineDelivery");

function check(ok, label) {
  if (!ok) throw Error(label);
}
const equal = (a,b,label) => check(digest(a) === digest(b),label);
const read = async ref => (await ref.get()).val();

async function main(dir) {
  const host = process.env.FIREBASE_DATABASE_EMULATOR_HOST;
  check(/^127\.0\.0\.1:\d+$/u.test(host || ""), "loopback-required");
  const {snapshot, entries, fingerprint} = loadBundle(dir);
  let rejected = false;
  try { loadBundle(dir,"0".repeat(64)); } catch (error) {
    rejected = error.message === "unapproved-manifest";
  }
  check(rejected && fingerprint.length === 64,"approval-guard");
  const projectId = "demo-repair-" + randomUUID().slice(0,8);
  const app = initializeApp({projectId,databaseURL:"http://" + host + "?ns=" + projectId});
  try {
    const db = getDatabase(app);
    const root = db.ref("guildDraw");
    const url = await require("./siteRules").install(host,projectId);
    check(!(await read(root)), "namespace-not-empty");
    await root.set(snapshot);
    equal(await read(root),snapshot,"restore-mismatch");
    console.log("PASS isolated restore: complete guildDraw fingerprint");
    const one = entries.find(e => e.drawDate === "2026-12-16");
    const key = drawClaimKey(one.recordId);
    const idx = Object.keys(snapshot.main.history).find(k => snapshot.main.history[k].id === one.recordId);
    const record = root.child("main/history/" + idx);
    const claim = root.child("lineSchedules/drawClaims/" + key);
    const item = root.child("linePendingAnnouncements/" + one.group + "/items/" + one.pendingId);
    const original = snapshot.main.history[idx];
    const initialClaim = snapshot.lineSchedules.drawClaims[key];
    const proposal = states(one,original,initialClaim);
    const run = (e,apply = true) => repairOne(db,e,snapshot,apply);
    const blocked = async () => {
      try { await verifyPilot(db,entries,snapshot); } catch (err) {
        return err.message === "pilot-not-verified";
      }
      return false;
    };
    check(await blocked(),"pilot-required");
    const refuse = async (ref,change,reason) => {
      const before = await read(ref);
      await ref.set(change);
      const dirty = digest(await read(root));
      let rejected;
      try { await run(one); } catch (err) { rejected = err.message; }
      check(rejected === reason && dirty === digest(await read(root)),"unsafe-" + reason);
      await ref.set(before);
    };
    for (const e of entries) check(await run(e,false) === "eligible","unexpected-dry-run");
    equal(await read(root),snapshot,"dry-run-wrote-data");
    await refuse(record.child("id"),"replaced","missing-or-ambiguous-record");
    await refuse(item.child("message/text"),"altered","pending-changed");
    await refuse(record.child("specialDay"),!original.specialDay,"history-changed");
    await refuse(claim.child("attempt"),999,"claim-or-publication-changed");
    const runKey = (await read(item)).runKey;
    await refuse(root.child("lineSchedules/tomorrowRuns/" + runKey),null,"run-changed");
    console.log("PASS 26 dry-run, stale identity, announcement, manifest and claim rejected");
    // Interrupt the real hotfix after history commits, before final claim CAS.
    let interrupted = false;
    const fault = {ref(p) {
      const ref = db.ref(p);
      if (p.endsWith("/" + key)) {
        const transaction = ref.transaction.bind(ref);
        ref.transaction = async fn => {
          if ((await read(ref))?.status === "publication-pending") {
            interrupted = true;
            throw Error("injected-interruption");
          }
          return transaction(fn);
        };
      }
      return ref;
    }};
    try { await repairOne(fault,one,snapshot,true); } catch (err) {
      check(err.message === "injected-interruption","unexpected-failure");
    }
    check(interrupted,"missing-interruption");
    equal(await read(record),proposal.published,"partial-history");
    equal(await read(claim),proposal.pending,"partial-receipt");
    check(await blocked(),"partial-pilot");
    check(await run(one) === "repaired","resume-failed");
    await verifyPilot(db,entries,snapshot);
    equal(await read(claim),proposal.sent,"claim-not-restored");
    console.log("PASS interrupted after history; resumed remaining claim only");
    for (const e of entries.filter(e => e !== one)) check(await run(e) === "repaired","batch-failure");

    const expected = structuredClone(snapshot);
    for (const e of entries) {
      const h = expected.main.history;
      const k = Object.keys(h).find(i => h[i].id === e.recordId);
      const c = expected.lineSchedules.drawClaims;
      const id = drawClaimKey(e.recordId);
      // Independent allowlist, not the repair planner's expected result.
      Object.assign(h[k],{lineSentAt:e.sentAt,lineSendCount:1,lastLineSendStatus:"sent",
        lastLineSendMode:"reply",lineReplyReceipts:{[e.pendingId]:e.sentAt}});
      Object.assign(c[id],{status:"sent",leaseUntil:0,updatedAt:e.sentAt,sentAt:e.sentAt,publishedCount:1,
        receipt:{recordId:e.recordId,drawDate:e.drawDate,pendingId:e.pendingId,roles:e.roles,
          sentAt:e.sentAt,minimumCount:1,group:e.group,pendingHash:e.pendingHash,logTime:e.logTime,
          source:"historical-reply-reconstruction-v1"}});
    }
    const final = await read(root);
    equal(final,expected,"outside-allowlist");
    const rows = audit(dataOf(final,[]));
    const totals = [rows.length,rows.filter(r => r.category === "D").length,
      rows.filter(r => r.category === "A").length,
      Object.values(final.lineSchedules.drawClaims).filter(c => c.status === "sending").length];
    equal(totals,[218,29,94,94],"totals");
    console.log("PASS 26 repairs, history/complete/anomalies/sending",totals,"zero other changes");
    for (const e of entries) check(await run(e) === "already-settled","duplicate");
    equal(await read(root),expected,"replay-changes");
    const staleWrite = await fetch(url("guildDraw/main"),{
      method:"PUT",body:JSON.stringify(snapshot.main),redirect:"error",
    });
    check([401,403].includes(staleWrite.status),"legacy-write-permitted");
    equal(await read(root),expected,"legacy-overwrite");
    console.log("PASS anonymous stale main.set denied after 26 repairs; full fingerprint unchanged");
    // Admin fault injection only; a real browser cannot do this.
    await root.child("main").set(snapshot.main);
    check(await blocked(),"overwritten-pilot");
    equal(await read(claim),proposal.sent,"private-claim-lost");
    for (const e of entries) check(await run(e) === "repaired","recovery");
    equal(await read(root),expected,"post-overwrite-mismatch");
    console.log("PASS 26 idempotent retries and 26 DB-only recoveries after legacy overwrite");
  } finally {
    await deleteApp(app);
  }
}

main(process.argv[2]).catch(err => {
  console.error(/^[a-z-]+$/u.test(err.message) ? err.message : "emulator-failed");
  process.exitCode = 1;
});
