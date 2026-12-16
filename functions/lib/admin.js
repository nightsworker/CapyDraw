"use strict";

function getAdminUids(value) {
  return new Set(
    String(value || "")
      .split(",")
      .map((uid) => uid.trim())
      .filter(Boolean),
  );
}

function assertAdminUid(uid, value) {
  if (!getAdminUids(value).has(uid)) {
    throw Object.assign(new Error("此 Firebase 帳號沒有 LINE 管理權限。"), {status: 403});
  }
}

async function verifyAdmin(header, verify, allowlist) {
  const match = String(header || "").match(/^Bearer\s+(.+)$/i);
  if (!match) throw Object.assign(new Error("缺少 Firebase ID Token。"), {status:401});
  const decoded = await verify(match[1]);
  assertAdminUid(decoded.uid,allowlist);
  if (decoded.firebase?.sign_in_provider !== "google.com") {
    throw Object.assign(new Error("請使用 Google 登入。"),{status:403});
  }
  return decoded;
}

module.exports = {
  verifyAdmin,
  assertAdminUid,
  getAdminUids,
};
