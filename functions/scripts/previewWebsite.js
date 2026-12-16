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
const host = local + (process.argv.includes("--e2e")?":19357":":19358");
const port=process.argv.includes("--e2e")?8797:8798;
const origin = "http://" + local + ":"+port;
const base="/CapyDraw/";
const projectId = "demo-preview-"+randomUUID().slice(0,8);
const secret = randomUUID();
const now = new Date(day()+"T16:30:00+08:00");
let sim;
const pages=require("../../tools/pages");
const {site}=pages.build(fs.mkdtempSync(path.join(os.tmpdir(),"capy-artifact-")));
const read = file => fs.readFileSync(path.join(site,file),"utf8");
const scripts = pages.assets.slice(1);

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
      window.demoTime=data.demoTime;
      delete data.demoTime;
      return {val:()=>data};
    };
    const firebase = {initializeApp(){},auth,database:()=>({ref:()=>({
      once:snapshot,on:async (event,fn) => {
        let last;
        const tick = async () => {
          const generation=window.demoGeneration;
          const snap = await snapshot();
          if(generation!==window.demoGeneration || window.demoResetting) return;
          const key = JSON.stringify([snap.val().websiteStamp,snap.val().publicReserve,window.demoTime]);
          if (last !== key) { last = key; await fn(snap); }
        };
        await tick(); setInterval(tick,500);
      }
    })})};
  `;
  const demo = fs.readFileSync(path.join(__dirname,"simulator.html"),"utf8");
  return read("index.html").replace(/const firebaseConfig = [\s\S]*?const FUNCTIONS_BASE = [^;]+;/u,shim)
    .replace('const voyageNow=()=>Date.now();','const voyageNow=()=>window.demoTime || '+Number(sim.now)+';')
    .replace('await callLineAdminFunction("manageSailing", {body:{...body, token:preview.token}});',
      match=>match+' await demoCommand("inspect");')
    .replace('const clock=()=>Date.now();','const clock=()=>window.demoTime || '+Number(sim.now)+';')
    .replace('return ReservePlans.day();','return ReservePlans.day(window.demoTime || '+Number(sim.now)+');')
    .replace('<div id="sailingAdmin" hidden>',()=>'<div id="sailingAdmin" hidden>'+demo)
    .replace("<body>",'<body><strong>本機 DEMO ｜ 台灣虛擬時間 ｜ 無外部連線</strong>')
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
  const now=sim.now;
  switch (url.pathname) {
  case "/api/manageWebsite":
    return {schema:1,...await manage(db,q,user.uid,now)};
  case "/api/getLineBindings":
    return {members:Object.values((await db.ref("guildDraw/lineBindings").get()).val()).map(b=>({memberId:b.memberId,bound:true})),privateReserve:true};
  case "/api/demo": return sim.run(q);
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
      if(url.pathname==="/"){res.writeHead(302,{Location:base});return res.end();}
      const name = url.pathname.startsWith(base)?url.pathname.slice(base.length):url.pathname.slice(1);
      if (!name || scripts.includes(name)) {
        res.setHeader("Content-Type",name ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8");
        return res.end(name ? read(name) : html());
      }
      if (name === "snapshot") {
        const snap = await fetch("http://"+host+"/guildDraw/main.json?ns="+projectId,{redirect:"error"});
        if (!snap.ok) throw Error("匿名讀取失敗");
        return res.end(JSON.stringify({...await snap.json(),demoTime:+sim.now}));
      }
      if (name === "api/getReserveMode") return res.end(JSON.stringify({privateReserve:true}));
      if(!name.startsWith("api/")){res.statusCode=404;return res.end();}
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
  const child = spawn(fs.existsSync(java) ? java : "java",["-jar",jar,"--host",local,"--port",host.split(":")[1]],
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
    sim=require("./simulator").simulator(db,now);
    if(process.argv.includes("--e2e")) await seed(db,now);
    else await sim.run({mode:"reset",scenario:"A"});
    server = serve(db);
    await new Promise((resolve,reject)=>server.once("error",reject).listen(port,local,resolve));
    console.log("DEMO",origin+base,day(sim.now),"Asia/Taipei. Ctrl+C to stop");
    if (process.argv.includes("--e2e")) {
      for(const file of ["functions/index.js","functions/test/admin.test.js","functions/scripts/previewWebsite.js",
        ".env","functions/.env.capydraw-7f7de","AGENTS.md",".git/config"]){
        for(const prefix of ["/",base]) if((await fetch(origin+prefix+file)).status!==404)throw Error(file);
      }
      await require("./siteBrowser")(origin+base,db);
      await close();
    } else process.once("SIGINT",close);
  } catch (error) {
    await close();
    throw error;
  }
}
start().catch(err=>{console.error(err);process.exitCode=1;});
