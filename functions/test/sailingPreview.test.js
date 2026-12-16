"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {simulator,targetTime}=require("../scripts/simulator");
const {at}=require("../lib/sailing");
const {handleSailingEvent}=require("../lib/sailingWebhook");
const date="2026-12-16";
const now=new Date(at(date,"23:59"));
test("preview rejects any non-demo database before use",()=>{
  assert.throws(()=>simulator({app:{options:{projectId:"not-demo"}}},now),/Preview only/);
});
test("preview jumps in Taipei, using settled T0 instead of scheduled time",()=>{
  assert.equal(targetTime(now,"next"),at("2026-12-17","00:00"));
  assert.equal(targetTime(now,10),at("2026-12-17","00:09"));
  assert.equal(targetTime(now,"2026-12-17T09:30"),at("2026-12-17","09:30"));
  assert.equal(targetTime(now,"8h",{}),undefined);
  assert.equal(targetTime(now,"9h",{openAt:123}),123);
});
for(const text of ["!補上 2","!跳過 1","!補位名單","!補位 1","!發船時間 馬上","早安"]) {
  test("shared sailing handler "+text,async()=>{
    const event={type:"message",message:{type:"text",text},replyToken:"test",source:{type:"group",groupId:"G",userId:"guest"}};
    let loads=0;
    const result=await handleSailingEvent({},event,async()=>{
      loads++;
      return {defaultGroupId:"G",sailing:{enabled:text!=="!發船時間 馬上"}};
    },console);
    assert.equal(result.system,text!=="早安");
    assert.equal(loads,result.system?1:0);
    if(result.system)assert.match(result.command.message.text,/管理員|尚未啟用/);
  });
}
