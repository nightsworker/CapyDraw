"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

async function install(host,ns) {
  assert.match(host,/^127\.0\.0\.1:\d+$/u);
  assert.match(ns,/^demo-[a-z0-9-]+$/u);
  const url = key => "http://" + host + "/" + key + ".json?ns=" + ns;
  const response = await fetch(url(".settings/rules"),{
    method:"PUT",headers:{Authorization:"Bearer owner"},
    body:fs.readFileSync(path.resolve(__dirname,"../../database.rules.json")),
  });
  assert.equal(response.status,200,"emulator rules install");
  return url;
}

module.exports = {install};
