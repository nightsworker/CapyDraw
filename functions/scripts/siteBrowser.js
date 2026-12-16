"use strict";

const {spawn} = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const {setTimeout:wait} = require("node:timers/promises");
const {day,nextDay} = require("../lib/reservePlans");

module.exports = async function browser(origin,db) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),"capydraw-chrome-"));
  const chrome = spawn("C:/Program Files/Google/Chrome/Application/chrome.exe",
    ["--headless=new","--disable-background-networking","--no-first-run","--disable-sync",
      "--remote-debugging-port=0","--user-data-dir="+temp,"about:blank"],{windowsHide:true,stdio:"ignore"});
  let ws;
  try {
    const file = path.join(temp,"DevToolsActivePort");
    for (let i=0;i<60 && !fs.existsSync(file);i++) await wait(200);
    const port = Number(fs.readFileSync(file,"utf8").split("\n")[0]);
    const list = await (await fetch("http://127.0.0.1:"+port+"/json/list")).json();
    ws = new WebSocket(list.find(x=>x.type==="page").webSocketDebuggerUrl);
    await new Promise(resolve=>ws.onopen=resolve);
    let n=0;
    const callbacks = new Map();
    ws.onmessage = event=>{
      const msg = JSON.parse(event.data);
      if (msg.id) callbacks.get(msg.id)(msg.result);
      if (msg.method === "Runtime.exceptionThrown") console.error(msg.params.exceptionDetails.exception.description);
    };
    const call = (method,params={})=>new Promise(resolve=>{
      callbacks.set(++n,resolve);
      ws.send(JSON.stringify({id:n,method,params}));
    });
    const js = async expression=>{
      const r = await call("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true});
      if (r.exceptionDetails) throw Error(r.exceptionDetails.exception.description);
      return r.result.value;
    };
    const until = async condition=>{
      for (let i=0;i<50;i++) {
        if (await js(condition)) return;
        await wait(125);
      }
      throw Error(condition+" "+await js('JSON.stringify([window.messages,...Array.from(document.querySelectorAll(".danger,.status-text,#sailingStatus,#authMessage"),x=>x.textContent.slice(0,150))])'));
    };
    await call("Runtime.enable");
    await call("Page.navigate",{url:origin});
    await wait(500);
    await until('document.getElementById("membersTableWrap")?.innerText.includes("1001")');
    assert.ok(await js('$("drawBtn").disabled'));
    await js('window.messages=[];window.alert=x=>messages.push(x);window.confirm=()=>true;window.prompt=(q,d)=>q.includes("發船時間")?todayString()+" 15:00":q.includes("副會長")?"1012":q.includes("台灣時間")?d.trim()+" 15:01:00.000":"demo";$("lineSignInBtn").click()');
    await until('lineAdminAuthorized && privateReserve && reserveProjection && !$("drawBtn").disabled');
    console.log("PASS Chrome anonymous read-only -> local Google substitute");
    await js('$("presidentSearch").value="1013";$("presidentSearch").oninput()');
    assert.equal(await js('Array.from($("presidentMemberId").options).filter(o=>!o.hidden).length'),1);
    await js('$("drawDate").value=ReservePlans.nextDay(todayString());$("drawBtn").click()');
    await until('$("drawMessage").innerText.includes("抽籤完成")');
    const read = async key => (await db.ref("guildDraw/"+key).get()).val();
    assert.equal((await read("main/history/0")).date,nextDay(day()));
    for (const [i,button] of ["useReserveBtn","skipReserveBtn"].entries()) {
      await js('$("'+button+'").click()');
      await until('!websiteSaving && state.reserveUses.length==='+ (i+1));
    }
    assert.deepEqual((await read("reserveAuthority/live/reserveUses")).map(x=>x.action),["filled","skipped"]);
    console.log("PASS Chrome draw, fill and skip through management endpoint");
    await js('$("newMemberId").value="9999";$("newMemberLineName").value="test";$("newMemberGameName").value="demo";$("addMemberBtn").click()');
    await until('!websiteSaving && state.members["9999"]');
    assert.equal(await read("main/members/9999/gameName"),"demo");
    await js('document.querySelector("[data-edit-member=\'9999\']").click()');
    await until('!websiteSaving && state.members["9999"].lineNameHint==="demo"');
    await js('document.querySelector("[data-toggle-member=\'9999\']").click()');
    await until('!websiteSaving && state.members["9999"].active===false');
    await js('$("captainExcludedAddSelect").value="1008";$("captainExcludedAddBtn").click()');
    await until('!websiteSaving && state.captainExcludedMembers.includes("1008")');
    await js('$("newWeekdayRestrictionBtn").click();$("weekdayRestrictionMemberId").value="1008";document.querySelector(".weekday-role-checkbox").checked=true;document.querySelector(".weekday-block-checkbox").checked=true;$("saveWeekdayRestrictionBtn").click()');
    await until('!websiteSaving && Object.keys(state.roleWeekdayRestrictions).length===1');
    console.log("PASS Chrome edit, deactivate, exclusion and weekday restriction");
    await js('$("reserveReview").click()');
    await until('messages.some(m=>m.includes("已完成"))');
    await js('$("officerSetup").click()');
    await until('!!$("deputySearch")');
    assert.ok(await js('$("deputyList").textContent.includes("已綁定")'));
    await js('$("deputySearch").value="1012";$("deputySearch").oninput();$("deputyList").querySelector("input").click();$("voyageNext").click()');
    await until('messages.some(m=>m.includes("已儲存副會長"))');
    assert.deepEqual(await read("lineSettings/sailing/deputies"),["1012"]);
    await js('$("sailingRefresh").click()');
    const action = async label=>{
      const selector = 'Array.from($("sailingStatus").querySelectorAll("button")).find(b=>b.textContent==="'+label+'")';
      await until('!!'+selector);
      await js(selector+".click()");
      await until('!!$("vNote")');
      if(label==="補登實際發船時間"){
        await js('$("vH").value="15";$("vM").value="00";$("vReason").selectedIndex=1;$("vReason").dispatchEvent(new Event("input",{bubbles:true}))');
        assert.ok(await js('$("vPreview").textContent.includes(ReservePlans.nextDay(todayString())+" 00:00")'));
      } else {
        await js('$("vNote").value="demo";if($("vMs")) $("vMs").value="123"');
      }
      await js('$("voyageNext").click()');
      await until('!('+selector+')');
    };
    await call("Emulation.setDeviceMetricsOverride",{width:390,height:844,mobile:true,deviceScaleFactor:1});
    await action("補登實際發船時間");
    await action("手動結航");
    assert.ok(await read("sailingDays/"+day()+"/completedAt"));
    await action("確認已送達");
    await js('$("demoText").value="!補位名單 "+ReservePlans.nextDay(todayString(),-1);demoCommand("command")');
    assert.ok(await js('$("demoReply").textContent.includes("已開放")'));
    await js('$("demoText").value="!跳過 2 "+ReservePlans.nextDay(todayString(),-1);demoCommand("command")');
    assert.ok(await js('$("demoReply").textContent.includes("第 2 位")'));
    console.log("PASS mobile preview, cross-date command and list");
    assert.equal((await read("sailingDays/"+nextDay(day(),-1)+"/t0"))%1000,123);
    assert.equal(await read("sailingDays/"+nextDay(day(),-1)+"/t0Source"),"verified-line");
    console.log("PASS Chrome member, inputs, deputies, manual T0, close, recovery");
  } finally {
    ws?.close();
    chrome.kill();
  }
};
