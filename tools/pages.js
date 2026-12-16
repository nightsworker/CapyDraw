"use strict";
const fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto");
const assert=require("node:assert/strict");
const root=path.resolve(__dirname,"..");
const assets=["index.html","history-publication-ui.js","line-schedules-ui.js",
  "functions/lib/memberIdentity.js","functions/lib/reservePlans.js","functions/lib/drawRoles.js"];
function verify(site) {
  function walk(dir) {
    return fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>{
      const file=path.join(dir,e.name);
      assert(!e.isSymbolicLink());
      if(e.isDirectory())return walk(file);
      assert(e.isFile());
      return path.relative(site,file).split(path.sep).join("/");
    });
  }
  assert.deepEqual(walk(site).sort(),[...assets].sort());
  const html=fs.readFileSync(path.join(site,"index.html"),"utf8");
  assert.deepEqual([...html.matchAll(/<script src="([^"?]+)/g)].map(m=>m[1]),assets.slice(1));
  return assets.map(file=>{
    const body=fs.readFileSync(path.join(site,file));
    assert(body.equals(fs.readFileSync(path.join(root,file))));
    assert(!/firebase-admin|ADMIN_UID|BEGIN PRIVATE KEY|demoCommand|LINE_CHANNEL_ACCESS_TOKEN|OPENAI_API_KEY/.test(body));
    return {file,bytes:body.length,sha256:crypto.createHash("sha256").update(body).digest("hex")};
  });
}
function build(out) {
  const site=path.join(out,"site");
  fs.mkdirSync(out,{recursive:true});
  fs.mkdirSync(site);
  for(const file of assets){
    const src=path.join(root,file),dest=path.join(site,file);
    assert.equal(fs.realpathSync(src),src);
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    fs.copyFileSync(src,dest,fs.constants.COPYFILE_EXCL);
  }
  const report=JSON.stringify(verify(site),null,2)+"\n";
  const sha=crypto.createHash("sha256").update(report).digest("hex");
  fs.writeFileSync(path.join(out,"manifest.json"),report,{flag:"wx"});
  fs.writeFileSync(path.join(out,"SHA256SUMS.txt"),sha+"  manifest.json\n",{flag:"wx"});
  return {site,sha};
}
if(require.main===module)console.log(build(path.join(root,"build-pages",process.argv[2]||String(Date.now()))));
module.exports={assets,build,verify};
