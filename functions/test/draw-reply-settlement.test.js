"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {audit,preview} = require("../scripts/auditDrawSettlement");
const {drawClaimKey,markDrawPublished,claimDrawSend} = require("../lib/drawLineDelivery");
const {report} = require("../lib/drawReplySettlement");
const {parseBotCommand} = require("../lib/line");

const date = "2026-12-16";
const member = n => ({memberId:String(n),nameSnapshot:"M"+n});
const memberIdentity = {captain:member(1),guardian:member(2),cabin4:[3,4,5,6,7].map(member),
  reserves:[8,9,10,11,12].map(member)};
const record = {id:"r",date,memberIdentity};
const rows = list => list.map((m,i)=> (i+1)+". "+m.nameSnapshot);
const message = {text:["header","","12/16船長：M1","守護天使：M2","","第四船艙：",
  ...rows(memberIdentity.cabin4),"","補位順序：",...rows(memberIdentity.reserves)].join("\n")};
function fixture() {
  const items = {}, runs = {};
  for (const id of ["a","b"]) {
    const sentAt = "2026-12-15T08:0"+(id==="a"?1:2)+":00.000Z";
    items[id] = {id,drawRecordId:"r",runKey:id,type:"draw",message:{...message},
      reserveSnapshot:{identity:memberIdentity.reserves},sentAt,status:"sent",sentVia:"reply"};
    runs[id] = {status:"sent-via-reply",sentAt,targetDrawDate:date};
  }
  return {history:[{...record}],groups:{g:{items}},group:"g",runs,logs:[],
    claims:{[drawClaimKey("r")]:{recordId:"r",owner:"reply",status:"sending",leaseUntil:1}}};
}
test("repair approval becomes stale on claim or history mutation",()=>{
  const data = fixture();
  const first = preview(data);
  data.claims[drawClaimKey("r")].attempt = 4;
  const second = preview(data);
  assert.notDeepEqual(first.receipts,second.receipts);
  data.history[0].specialDay = true;
  assert.notDeepEqual(second.receipts,preview(data).receipts);
});

test("audit counts distinct successes and preserves actual last delivery without writes",()=>{
  const data = fixture();
  const before = structuredClone(data);
  const [result] = audit(data);
  assert.equal(result.proposed.lineSendCount,2);
  assert.equal(result.proposed.lineSentAt,data.runs.b.sentAt);
  assert.deepEqual(data,before);
  assert.deepEqual(audit(data),[result]);
});
for (const [label,change] of Object.entries({
  published:d=>Object.assign(d.history[0],{lineSentAt:d.runs.a.sentAt,lineSendCount:1}),
  mismatch:d=>{d.groups.g.items.a.message.text="changed";},
  ambiguous:d=>{d.history.push(record);},
  incomplete:d=>{delete d.groups.g.items.a.reserveSnapshot;},
  unknown:d=>{d.groups={};},
  conflict:d=>{d.runs.b.status="failed";},
  foreign:d=>{d.group="other";},
})) test("dry run excludes "+label,()=>{
  const data = fixture();
  change(data);
  assert.ok(!audit(data)[0].proposed);
});

function ref(value) {
  return {async transaction(fn){
    const next = fn(value);
    if (next!==undefined) value = next;
    return {committed:next!==undefined,snapshot:{val:()=>value}};
  }};
}
test("expired reply claim blocks automatic resend but permits explicit manual republish",async()=>{
  const r = ref({owner:"reply",status:"sending",leaseUntil:1});
  assert.equal((await claimDrawSend(r,{recordId:"r",owner:"reply"})).reason,"unverified-reply");
  assert.ok((await claimDrawSend(r,{recordId:"r",owner:"manual",allowRepublish:true})).claimed);
});
test("receipt blocks another send until DB-only recovery",async()=>{
  const r = ref({owner:"reply",status:"publication-pending",receipt:{pendingId:"p"}});
  for(const allowRepublish of [true,false]) assert.equal((await claimDrawSend(r,
    {recordId:"r",allowRepublish})).claimed,false);
});
test("manual republish after reply counts separately",async()=>{
  const r = ref(record);
  const opts = {recordId:"r",drawDate:date};
  await markDrawPublished(r,{...opts,pendingId:"p"});
  assert.equal((await markDrawPublished(r,opts)).lineSendCount,2);
});
test("warning log excludes credentials and LINE IDs",()=>{
  const output=[];
  report(x=>output.push(x),{recordId:"U"+"a".repeat(32),drawDate:date,pendingId:"p",replyToken:"SECRET"},
    "history",false,"transaction-failed");
  assert.ok(output[0].recoveryRequired);
  assert.doesNotMatch(JSON.stringify(output),/SECRET|aaaa/u);
});
test("legacy parser routes remain unchanged",()=>{
  assert.equal(parseBotCommand("!清單").command,"binding-list");
  assert.equal(parseBotCommand("代!"),null);
  assert.equal(parseBotCommand("!說明").command,"help");
});
