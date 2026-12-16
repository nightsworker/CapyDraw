"use strict";

// Test-only loopback process, excluded from the Functions artifact.
const http = require("node:http");
const path = require("node:path");
const fs = require("node:fs");
const {randomUUID} = require("node:crypto");
const {spawn} = require("node:child_process");
const os = require("node:os");
const {setTimeout:wait} = require("node:timers/promises");
const {initializeApp,deleteApp} = require("firebase-admin/app");
const {getDatabase} = require("firebase-admin/database");
const {verifyAdmin} = require("../lib/admin");
const {manage} = require("../lib/website");
const {install} = require("./siteRules");
const {seed} = require("./siteDemo");
const {day} = require("../lib/reservePlans");
const sailing = require("../lib/sailingRuntime");
const admin = require("../lib/sailingAdmin");
const authority = require("../lib/reserveAuthority");

const local = "127.0.0.1";
const host = local + ":19347";
const origin = "http://" + local + ":8787";
const projectId = "demo-preview-"+randomUUID().slice(0,8);
const secret = randomUUID();
const now = new Date(day()+"T16:30:00+08:00");
const read = file => fs.readFileSync(path.resolve(__dirname,"../..",file),"utf8");
const scripts = ["history-publication-ui.js","line-schedules-ui.js","functions/lib/memberIdentity.js",
  "functions/lib/reservePlans.js","functions/lib/drawRoles.js"];

// Only this in-memory copy gets a local popup substitute. No flag or login hook in index.html.
function html() {
  const shim = `
    const firebaseConfig = {};
    const FUNCTIONS_BASE = "/api";
    const DB_ROOT = "guildDraw/main";
    let listener;
    const auth = () => ({
      onAuthStateChanged: fn => { listener = fn; fn(null); },
      signInWithPopup: () => listener({displayName:"本機測試管理員",getIdToken:async()=>"${secret}"}),
      signOut: () => listener(null)
    });
    auth.GoogleAuthProvider = class {};
    const snapshot = async () => {
      const data = await (await fetch("/snapshot")).json();
      return {val:()=>data};
    };
    const firebase = {initializeApp(){},auth,database:()=>({ref:()=>({
      once:snapshot,on:async (event,fn) => {
        let last;
        const tick = async () => {
          const snap = await snapshot();
          const key = JSON.stringify(snap.val().websiteStamp || {});
          if (last !== key) { last = key; await fn(snap); }
        };
        await tick(); setInterval(tick,500);
      }
    })})};
  `;
  const demo = `<div class="card"><button class="btn" onclick="demoCommand('open')">切換至今日開放補位（測試）</button>
    <input id="demoText" value="!補位名單"><button class="btn" onclick="demoCommand('command')">本機模擬 LINE</button>
    <pre id="demoReply"></pre></div><script>
    async function demoCommand(mode){
      try {
        const result=await callLineAdminFunction("demo",{body:{mode,text:$("demoText").value}});
        $("demoReply").textContent=result.text;
        await showSailingDays();
      } catch(err){$("demoReply").textContent=err.message}
    }</script>`;
  return read("index.html").replace(/const firebaseConfig = [\s\S]*?const FUNCTIONS_BASE = [^;]+;/u,shim)
    .replace('const clock=()=>Date.now();','const clock=()=>'+Number(now)+';')
    .replace('<div id="sailingAdmin" hidden>','<div id="sailingAdmin" hidden>'+demo)
    .replace("<body>",'<body><strong>本機 DEMO ｜ 台灣時間固定 16:30 ｜ LINE 停用</strong>')
    .replaceAll(/https:\/\/[^"'\s<]+/gu,"/disabled");
}

async function api(db,req,url) {
  const user = await verifyAdmin(req.headers.authorization,async token => {
    if (token !== secret) throw Error("登入無效");
    return {uid:"demo",firebase:{sign_in_provider:"google.com"}};
  },"demo");
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 64000) throw Error("too large");
  }
  const q = JSON.parse(raw || "{}");
  const settings = (await db.ref("guildDraw/lineSettings").get()).val();
  switch (url.pathname) {
  case "/api/manageWebsite":
    return {schema:1,...await manage(db,q,user.uid,now)};
  case "/api/getLineBindings":
    return {members:Object.values((await db.ref("guildDraw/lineBindings").get()).val()).map(b=>({memberId:b.memberId,bound:true})),privateReserve:true};
  case "/api/demo": {
    if(q.mode==="open"){
      const ref=sailing.dayRef(db,day(now));
      const s=(await ref.get()).val();
      if(s.t0) throw Error("已有 T0，請重新啟動預覽");
      await ref.update({t0:+now-36000000,openAt:+now-3600000,remindAt:+now-7200000,
        status:"REPLACEMENT_OPEN",called:{["m"+s.reserves[0]]:+now}});
      await db.ref("guildDraw/reserveAuthority/live/reserveCalls/"+day(now)+"/called/m"+s.reserves[0]).set(+now);
      return {text:"測試航次已開放，第 1 位已呼叫。"};
    }
    const parsed=require("../lib/line").parseBotCommand(q.text);
    if(!["skip","reserve-list"].includes(parsed?.command)) throw Error("僅支援 !跳過 與 !補位名單");
    const reply=await sailing.command(db,settings,{source:{type:"group",groupId:settings.defaultGroupId,userId:"demo"},
      webhookEventId:randomUUID()},parsed,now);
    return {text:reply.message?.text};
  }
  case "/api/getLineGroups":
    return {groups:[]};
  case "/api/getSailingDays":
    return {days:await sailing.view(db,settings,now,url.searchParams.get("date")),
      enabled:true,startDate:settings.sailing.startDate,privateReserve:true,deputies:settings.sailing.deputies || []};
  case "/api/manageSailing":
    if(q.action==="startDate") return admin.startDate(db,q,now);
    if (q.action === "sync") return {projection:authority.projection(
      (await db.ref("guildDraw/reserveAuthority/live").get()).val())};
    if (q.action === "inputs") return authority.reviewInputs(db,q.fingerprint);
    if (q.action === "officers") return admin.officers(db,settings,q.ids,q.commit);
    return admin.manage(db,settings,q,user.uid,now);
  default: throw Error("DEMO 不連接外部服務");
  }
}

function serve(db) {
  return http.createServer(async (req,res)=>{
    res.setHeader("Content-Security-Policy","default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'");
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Content-Type","application/json; charset=utf-8");
    try {
      if ("http://"+req.headers.host !== origin || req.headers.origin && req.headers.origin !== origin) throw Error("local only");
      const url = new URL(req.url,origin);
      const name = url.pathname.slice(1);
      if (!name || scripts.includes(name)) {
        res.setHeader("Content-Type",name ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8");
        return res.end(name ? read(name) : html());
      }
      if (name === "snapshot") {
        const snap = await fetch("http://"+host+"/guildDraw/main.json?ns="+projectId,{redirect:"error"});
        if (!snap.ok) throw Error("匿名讀取失敗");
        return res.end(await snap.text());
      }
      if (name === "api/getReserveMode") return res.end(JSON.stringify({privateReserve:true}));
      res.end(JSON.stringify({ok:true,...await api(db,req,url)}));
    } catch (error) {
      res.statusCode = error.status || 400;
      res.end(JSON.stringify({ok:false,error:error.message}));
    }
  });
}

async function start() {
  const jar = path.join(os.homedir(),".cache","firebase","emulators","firebase-database-emulator-v4.11.2.jar");
  const java = "C:/Program Files/Android/Android Studio/jbr/bin/java.exe";
  if (!fs.existsSync(jar)) throw Error("Missing cached RTDB Emulator 4.11.2");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),"capydraw-demo-"));
  const child = spawn(fs.existsSync(java) ? java : "java",["-jar",jar,"--host",local,"--port","19347"],
    {windowsHide:true,cwd:temp,stdio:"ignore"});
  process.env.FIREBASE_DATABASE_EMULATOR_HOST = host;
  let app,server;
  const close = async () => {
    server?.close();
    child.kill();
    if (app) await deleteApp(app);
  };
  try {
    for (let i=0; i<60; i++) {
      if (child.exitCode !== null) throw Error("Emulator failed to start");
      const ready = await fetch("http://"+host+"/.json?ns="+projectId,{redirect:"error"}).catch(()=>null);
      if (ready) break;
      await wait(250);
    }
    await install(host,projectId);
    app = initializeApp({projectId,databaseURL:"http://"+host+"?ns="+projectId});
    const db = getDatabase(app);
    await seed(db,now);
    server = serve(db);
    await new Promise((resolve,reject)=>server.once("error",reject).listen(8787,local,resolve));
    console.log("DEMO",origin,day(now),"16:30 Asia/Taipei. Ctrl+C to stop");
    if (process.argv.includes("--e2e")) {
      await require("./siteBrowser")(origin,db);
      await close();
    } else process.once("SIGINT",close);
  } catch (error) {
    await close();
    throw error;
  }
}
start().catch(err=>{console.error(err);process.exitCode=1;});
