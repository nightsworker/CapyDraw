"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path");
const {build,verify}=require("../../tools/pages");
const root=path.resolve(__dirname,"../..");
test("Pages: exact static site; no backend, tools or environment",()=>{
  const {site}=build(fs.mkdtempSync(path.join(require("node:os").tmpdir(),"capy-site-")));
  assert.equal(verify(site).length,6);
  for(const file of ["functions/index.js","functions/test/admin.test.js","functions/scripts/previewWebsite.js",
    ".env","functions/.env.capydraw-7f7de"])assert(!fs.existsSync(path.join(site,file)));
  fs.writeFileSync(path.join(site,"unexpected.js"),"");
  assert.throws(()=>verify(site));
});
test("Pages: only approved main dispatch can publish",()=>{
  const y=fs.readFileSync(path.join(root,".github/workflows/pages.yml"),"utf8");
  assert.match(y,/workflow_dispatch:/);
  assert.doesNotMatch(y,/push:|pull_request/);
  assert.equal(y.match(/github.ref == 'refs\/heads\/main' && inputs.commit == github.sha/g).length,2);
  assert.match(y,/needs: build/);
});
test("Functions: actual local CLI list and parameter loading",t=>{
  const cli=process.env.CAPY_CLI_LIB || "C:/npm-global/node_modules/firebase-tools/lib";
  if(!fs.existsSync(cli))return t.skip("Local firebase-tools required");
  const src=path.join(root,"functions");
  const ignoreStrings=require("../../firebase.json").functions[0].ignore;
  const projectId="capydraw-7f7de";
  if(fs.existsSync(path.join(src,".env."+projectId))){
    const env=require(path.join(cli,"functions/env")).loadUserEnvs({functionsSource:src,projectId});
    assert(Boolean(env.ADMIN_UID && env.ALLOWED_ORIGIN));
  }
  return require(path.join(cli,"fsAsync")).readdirRecursive({path:src,ignoreStrings}).then(files=>{
    const names=files.map(f=>path.relative(src,f.name).replaceAll("\\","/"));
    assert(names.every(n=>/^(lib\/[^/]+\.js|index\.js|eslint.config\.js|package(-lock)?\.json)$/.test(n)));
    for(const n of ["index.js","package.json","package-lock.json",...fs.readdirSync(path.join(src,"lib")).map(n=>"lib/"+n)])
      assert(names.includes(n),n);
    console.log("CLI archive count",names.length);
  });
});
