"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {verifyAdmin}=require("../lib/admin");
const source=require("node:fs").readFileSync(require.resolve("../index"),"utf8");
const middleware=source.slice(source.indexOf("function allowedOrigins"),source.indexOf("async function callLine("));
const serve=require("node:vm").runInNewContext(middleware+"\nwithAdminRequest",{
  verifyAdmin,ADMIN_UID:{value:()=>"admin,second"},ALLOWED_ORIGIN:{value:()=>"https://example.org"},
  getAuth:()=>({verifyIdToken:async token=>{
    if(["invalid","expired"].includes(token))throw {code:"auth/"+token};
    return {uid:token==="member"?"member":"admin",firebase:{sign_in_provider:token==="other"?"password":"google.com"}};
  }}),json:(res,n)=>res.status(n)
});
const names=["getLineSchedules","getAutomationSettings","getLineGroups","createLineSchedule",
  "updateLineSchedule","deleteLineSchedule","setLineScheduleEnabled","updateTomorrowDrawAutomation",
  "removeLineBinding","setDefaultLineGroup","setLineBotAdmin","backfillDrawLinePublished"];
for(const [i,key] of names.entries())test(key+" authorization and CORS matrix",async()=>{
  const method=i<3?"GET":"POST";
  assert(source.split("exports."+key+" =")[1].split("exports.")[0].includes("withAdminRequest(req, res, ["+JSON.stringify(method)+"]"));
  for(const [token,expected,verb,origin] of [["",401],["invalid",401],["expired",401],["other",403],
    ["member",403],["good",200],["good",405,method==="GET"?"POST":"GET"],["",204,"OPTIONS"],["good",403,method,"https://invalid.example"]]){
    let status,hit=false;
    await serve({method:verb||method,body:{admin:true,uid:"admin"},
      get:h=>h==="origin"?origin||"https://example.org":token?"Bearer "+token:""},
    {set(){},status(v){status=v;return this},send(){}},[method],async()=>{hit=true;status=200;});
    assert.equal(status,expected);
    assert.equal(hit,expected===200);
  }
});
