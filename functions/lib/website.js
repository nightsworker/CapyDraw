"use strict";

const {randomUUID} = require("node:crypto");
const identity = require("./memberIdentity");
const roles = require("./drawRoles");
const plans = require("./reservePlans");
const authority = require("./reserveAuthority");
const {validDate} = require("./sailing");
const {drawClaimKey} = require("./drawLineDelivery");
const {buildDrawResult, mapIdentityReferences, shuffle, addNewNamesToPool} = require("./websiteDraw");
const {check, digest} = authority;
const actions = {
  add: ["memberId", "gameName", "lineNameHint"],
  edit: ["memberId", "gameName", "lineNameHint"],
  importMembers: ["members"],
  active: ["memberId", "active"],
  settings: ["highWar", "president"],
  pool: ["memberId", "poolKey", "add"],
  exclusion: ["memberId", "role", "add"],
  weekday: ["id", "rule"],
  deleteWeekday: ["id"],
  draw: ["date", "replaceId"],
  deleteHistory: ["ids"],
  resetPools: [],
  reserve: ["date", "operation", "expected", "replaced", "queue"],
};
const pools = ["captainPool", "guardianPool", "cabin4Pool"];
const exclusions = Object.values(roles.ROLE_EXCLUSION_CONFIG).map(x => x.exclusionField);
const fields = ["members", "memberIdentityVersion", "highWarMemberIds", "presidentMemberId",
  "roleWeekdayRestrictions", ...pools, ...exclusions];
const read = async ref => (await ref.get()).val();
const id = value => typeof value === "string" && /^\d{1,32}$/u.test(value);
const label = value => typeof value === "string" && value.trim() && value.length <= 120 &&
  !/[\u0000-\u001f]/u.test(value);
const conflict = "資料已變更，請重新載入並確認。";
function exact(input, keys) {
  check(input && typeof input === "object" && !Array.isArray(input) &&
    Object.keys(input).length === keys.length && keys.every(k => Object.hasOwn(input,k)), "請求欄位不正確。");
}
function validate(q) {
  check(q?.schema === 1 && typeof q.action === "string" && Object.hasOwn(actions,q.action) &&
    Number.isSafeInteger(q.version) && q.version >= 0 && typeof q.requestId === "string" &&
    /^[0-9a-f-]{36}$/u.test(q.requestId), "網站版本不符，請重新整理。");
  exact(q, ["action","version","requestId","schema",...actions[q.action]]);
  if ("memberId" in q) check(id(q.memberId), "無效 Member ID。");
  if ("date" in q) check(typeof q.date === "string" && validDate(q.date), "日期無效。");
  if ("add" in q) check(typeof q.add === "boolean", "操作無效。");
  if (q.action === "reserve") {
    check(["filled","skipped","refresh"].includes(q.operation) &&
      (q.operation === "refresh" ? q.expected === null : id(q.expected)) &&
      (q.replaced === "" || label(q.replaced)) && Array.isArray(q.queue) &&
      q.queue.length <= 5 && q.queue.every(id), "補位操作無效。");
  }
  if (q.action === "deleteHistory") check(Array.isArray(q.ids) && q.ids.length > 0 &&
    q.ids.length <= 100 && q.ids.every(label), "請選擇 1 至 100 筆歷史紀錄。");
  if (q.action === "draw") check(q.replaceId === null || label(q.replaceId), "抽籤 ID 不正確。");
}

function memberData(input) {
  check(id(input.memberId) && label(input.gameName) && label(input.lineNameHint), "會員資料不正確。");
  return {memberId:input.memberId, gameName:input.gameName.trim(), lineNameHint:input.lineNameHint.trim()};
}

function current(main) {
  const members = identity.normalizeMembersMaster(main.members);
  check(identity.hasActivatedMembersMaster(main), "需先完成會員主檔遷移。");
  const guildMembers = identity.activeMemberIds(members);
  const result = {members, guildMembers, memberIdentityVersion:main.memberIdentityVersion,
    presidentMemberId:main.presidentMemberId || null,
    roleWeekdayRestrictions:roles.normalizeRoleWeekdayRestrictions(main.roleWeekdayRestrictions)};
  for (const key of [...pools, ...exclusions, "highWarMemberIds"]) {
    result[key] = mapIdentityReferences(main[key], members);
    check(result[key].every(ref => id(ref) && members[ref]), "存在無法解析的 legacy identity：" + key);
  }
  result.highWarMembers = result.highWarMemberIds.filter(ref => guildMembers.includes(ref));
  return result;
}

// This patch is computed exclusively from fresh server reads, never from a client state object.
function configuration(main, q) {
  const state = current(main);
  const changes = {};
  const mid = q.memberId;
  const eligible = ref => id(ref) && state.guildMembers.includes(ref);
  const toggle = (list, ref, add) => {
    check(list.includes(ref) !== add, conflict);
    return add ? [...list,ref] : list.filter(x => x !== ref);
  };
  switch (q.action) {
  case "add":
  case "importMembers": {
    const entries = q.action === "add" ? [q] : q.members;
    check(Array.isArray(entries) && entries.length && entries.length <= 100, "每次可匯入 1 至 100 位新會員。");
    for (const entry of entries) {
      if (entry !== q) exact(entry, actions.add);
      const member = memberData(entry);
      const key = "members/" + member.memberId;
      check(!main.members[member.memberId] && !changes[key], "Member ID 已存在。");
      changes[key] = {...member,active:true};
      for (const pool of ["captainPool","cabin4Pool"]) {
        changes[pool] = toggle(changes[pool] || state[pool], member.memberId, true);
      }
    }
    break;
  }
  case "active":
    check(state.members[mid] && typeof q.active === "boolean" && eligible(mid) !== q.active, conflict);
    changes["members/" + mid + "/active"] = q.active;
    if (!q.active) {
      changes.highWarMemberIds = state.highWarMemberIds.filter(x => x !== mid);
      if (state.presidentMemberId === mid) changes.presidentMemberId = null;
    }
    for (const pool of pools) {
      if (q.active && pool === "guardianPool") continue;
      changes[pool] = state[pool].filter(x => x !== mid);
      if (q.active) changes[pool].push(mid);
    }
    break;
  case "settings":
    check(Array.isArray(q.highWar) && q.highWar.length === 6 && new Set(q.highWar).size === 6 &&
      q.highWar.every(eligible) && eligible(q.president), "必須指定六位有效高戰及會長。");
    addNewNamesToPool(state, "guardianPool", state.highWarMembers, q.highWar);
    changes.guardianPool = state.guardianPool.length ? state.guardianPool : shuffle(q.highWar);
    changes.highWarMemberIds = q.highWar;
    changes.presidentMemberId = q.president;
    break;
  case "pool":
    check(pools.includes(q.poolKey) && (!q.add || (q.poolKey === "guardianPool" ?
      state.highWarMembers.includes(mid) : eligible(mid))), "池子或會員資格不正確。");
    changes[q.poolKey] = toggle(state[q.poolKey],mid,q.add);
    break;
  case "exclusion": {
    check(typeof q.role === "string" && Object.hasOwn(roles.ROLE_EXCLUSION_CONFIG,q.role), "角色不正確。");
    const config = roles.ROLE_EXCLUSION_CONFIG[q.role];
    check(!q.add || state[config.sourceField].includes(mid), "不在候選名單內。");
    changes[config.exclusionField] = toggle(state[config.exclusionField],mid,q.add);
    break;
  }
  case "weekday":
  case "deleteWeekday": {
    check(q.id === null && q.action === "weekday" || typeof q.id === "string" &&
      /^[a-zA-Z0-9_-]+$/u.test(q.id) && Object.hasOwn(state.roleWeekdayRestrictions,q.id), conflict);
    const path = "roleWeekdayRestrictions/" + (q.id || "r_" + randomUUID());
    if (q.action === "deleteWeekday") changes[path] = null;
    else {
      exact(q.rule,["roles","blockedWeekdays","memberId"]);
      const validation = roles.validateRoleWeekdayRestriction(q.rule);
      check(validation.ok && id(q.rule.memberId) && state.members[q.rule.memberId] &&
        Array.isArray(q.rule.roles) && Array.isArray(q.rule.blockedWeekdays) &&
        validation.rule.roles.length === q.rule.roles.length &&
        validation.rule.blockedWeekdays.length === q.rule.blockedWeekdays.length &&
        !roles.isDuplicateRoleWeekdayRestriction(state,validation.rule,q.id), "週間限制無效或重複。");
      changes[path] = validation.rule;
    }
    break;
  }
  default: check(false,"未知設定。");
  }
  return changes;
}

function protectedRecord(root, r) {
  return r.lineSentAt || r.lineSendCount || r.lineReplyReceipts || r.lineReserveIdentity || r.lineReserves ||
    root.lineSchedules?.drawClaims?.[drawClaimKey(r.id)] ||
    root.sailingDays?.[r.date] || root.reserveAuthority?.live?.frozen?.[r.date] ||
    Object.values(root.linePendingAnnouncements || {}).some(group =>
      Object.values(group.items || {}).some(item => item.drawRecordId === r.id &&
        !["expired","cancelled"].includes(item.status)));
}

function assertMutable(root,r) {
  const source = root.lineSettings?.privateReserve ? root.reserveAuthority?.live : root.main;
  const row = source?.reserveCalls?.[r.date];
  check(!protectedRecord(root,r) && !r.reserveUses?.length && !row?.busy && !row?.called &&
    !row?.confirmed && !source?.reserveUses?.some(use => use.date === r.date),
  "已發布、待發、已呼叫或已處理補位的紀錄禁止修改。");
}

function queueFor(source,date) {
  if (date === source.reservePlanDate) return source.reserveQueue || [];
  if (date === source.tomorrowReserveDate) return source.tomorrowReserveQueue || [];
  return [];
}

function applyAtomic(root,q,now,{rankedFill=false}={}) {
  const main = root.main;
  check(!main.history || Array.isArray(main.history), "歷史格式異常。");
  main.history ||= [];
  check(main.history.length <= 512 && main.history.every(r => r && label(r.id)) &&
    new Set(main.history.map(r => r.id)).size === main.history.length, "請先核對歷史數量與 ID。");
  const state = current(main);
  const today = plans.day(now);
  const tomorrow = plans.nextDay(today);
  const priv = root.lineSettings?.privateReserve === true;
  const live = priv ? root.reserveAuthority?.live : main;
  check(!priv || live?.version === 1, "私有補位尚未遷移。");
  const result = {};
  if (q.action === "deleteHistory") {
    for (const key of q.ids) {
      const record = main.history.find(r => r.id === key);
      check(record, conflict);
      assertMutable(root,record);
      check(!priv || !live.records?.[record.date],"尚在私有補位規劃中的日期禁止刪除。");
    }
    main.history = main.history.filter(r => !q.ids.includes(r.id));
    return result;
  }
  if (q.action === "resetPools") {
    check(!priv && !Object.values(main.reserveCalls || {}).some(x => x.busy),
      "私有模式或處理中不可重置。");
    main.captainPool = shuffle(state.guildMembers);
    main.guardianPool = shuffle(state.highWarMembers);
    main.cabin4Pool = shuffle(state.guildMembers);
    main.reservePool = shuffle(plans.allowedMembers(state).filter(ref => ref !== state.presidentMemberId));
    main.reserveUsedPool = [];
    main.reservePoolVersion = plans.POOL_VERSION;
    return result;
  }
  const matches = main.history.filter(r => r.date === q.date);
  check(matches.length <= 1,conflict);
  const old = matches[0];
  // The planner regenerates snapshots (and changes object key ordering). Compare
  // the actual IDs, not serialized snapshots. Never rewrite frozen display data.
  const frozen = main.history.filter(r => [today,tomorrow].includes(r.date) && protectedRecord(root,r))
    .map(r => [r, structuredClone(r)]);
  if (q.action === "reserve") {
    check(digest(queueFor(live,q.date)) === digest(q.queue), conflict);
    const refresh = q.operation === "refresh";
    if (!refresh && root.lineSettings?.sailing?.enabled && q.date>=root.lineSettings.sailing.startDate) {
      const voyage=root.sailingDays?.[q.date];
      check(voyage?.t0 && !voyage.completedAt && now>=voyage.t0+9*3600000 &&
        now<require("./sailing").closeAt(voyage),"不在補位時段或已結航。");
    }
    if (refresh && old) assertMutable(root,old);
    if (refresh) check([today,tomorrow].includes(q.date), "只能刷新今日及明日。");
    const options = {date:q.date,action:q.operation,expected:q.expected,replaced:q.replaced,
      closed:Boolean(root.sailingDays?.[q.date]?.completedAt)};
    if (priv) {
      const voyage = root.sailingDays?.[q.date];
      check(!voyage?.flight && !voyage?.issue && !voyage?.repair && !voyage?.retry,"航次送達狀態待核對。");
      authority.plan(live,{...options,rankedFill},now);
      if (old && !refresh) {
        const use = live.reserveUses.at(-1);
        check(use.memberId === q.expected && use.date === q.date, conflict);
        old.reserveUses = [...(old.reserveUses || []),use];
        if (q.date === today) old.reserveRemaining = (live.reserveQueue || [])
          .map(ref => identity.memberPlayerName(live.inputs.members[ref]));
      }
    }
    else if (refresh) result.removed = plans.refresh(main,q.date,{now});
    else plans.consume(main,{...options,now,previousDate:q.date === today ? null : q.date});
  } else {
    check(q.action === "draw" && (old?.id ?? null) === q.replaceId, conflict);
    if (old) assertMutable(root,old);
    check(old || main.history.length < 512,"已達歷史容量上限，請先規劃封存。");
    const working = {...state,history:main.history};
    const {record} = buildDrawResult(working,q.date,Boolean(old));
    for (const key of pools) main[key] = working[key];
    result.recordId = record.id;
    if (priv && [today,tomorrow].includes(q.date)) {
      const inputs = live.inputs;
      const same = require("node:util").isDeepStrictEqual;
      check(same({...inputs.members},{...main.members}) &&
        ["presidentMemberId","roleWeekdayRestrictions","cabin4ExcludedMembers"].every(k =>
          same(inputs[k] ?? null, main[k] ?? null)), "請先核對並同步私有補位會員設定。");
      authority.plan(live,{record},now);
    } else if (!priv) {
      plans.ensure(main,{now});
      if ([today,tomorrow].includes(q.date)) plans.refresh(main,q.date,{now});
    }
  }
  if (priv) {
    for (const r of main.history) {
      if (![today,tomorrow].includes(r.date) || protectedRecord(root,r) ||
          live.records?.[r.date]?.id !== r.id) continue;
      const ids = (r.date === today ? live.reserveOriginalQueue : live.tomorrowReserveOriginalQueue) || [];
      r.memberIdentity.reserves = ids.map(ref => identity.createHistoryMemberSnapshot(live.inputs.members[ref]));
      r.reserves = ids.map(ref => identity.memberPlayerName(live.inputs.members[ref]));
      r.reserveRemaining = queueFor(live,r.date).map(ref => identity.memberPlayerName(live.inputs.members[ref]));
    }
  }
  for (const [r,before] of frozen) {
    if (!priv) {
      const ids = (before.lineReserveIdentity || before.memberIdentity?.reserves || []).map(m=>m.memberId);
      const after = (r.date === today ? main.reserveOriginalQueue : main.tomorrowReserveOriginalQueue) || [];
      check(ids.length ? digest(ids) === digest(after) :
        digest([before.reserves]) === digest([r.reserves]),"已發布或待發補位順位不可更改。");
    }
    if (q.action === "reserve" && r.date === q.date && q.operation !== "refresh") {
      before.reserveUses = r.reserveUses;
      if (r.reserveRemaining) before.reserveRemaining = r.reserveRemaining;
    }
    main.history[main.history.indexOf(r)] = before;
  }
  if(priv) require("./publicReserve").atomic(root,now);
  return result;
}

function revision(stamp, q, key) {
  if (stamp?.key === key) return stamp;
  check((stamp?.version || 0) === q.version, conflict);
  return null;
}

// Serialize only website requests. A dead writer fails closed (see runbook);
// never expire a lease while a delayed SDK update could still commit.
async function manage(db,q,uid,now = new Date()) {
  validate(q);
  const key = digest([uid,q]);
  const writer = db.ref("guildDraw/siteWriter");
  const nonce = randomUUID();
  const lock = await writer.transaction(old => old ? undefined : {nonce,at:+now});
  check(lock.committed,"已有操作進行中，請重新整理再確認。");
  const ref = db.ref("guildDraw/main");
  const stamp = {key,version:q.version + 1};
  try {
    const prior = revision(await read(ref.child("websiteStamp")),q,key);
    if (prior) return prior;
    if (["draw","reserve","deleteHistory","resetPools"].includes(q.action)) {
      const bounded = await ref.child("history").orderByKey().limitToFirst(513).get();
      check(bounded.numChildren() <= 512,"歷史已達容量限制。");
      // Only explicit cross-tree operations. Compare the fresh claim, frozen roster,
      // call lock and private planner in the SAME server CAS as the public result.
      let failure;
      const tx = await db.ref("guildDraw").transaction(root => {
        failure = null;
        if (root === null) return null;
        try {
          check(root.main && root.siteWriter?.nonce === nonce, conflict);
          if (revision(root.main.websiteStamp,q,key)) return root;
          root.main.websiteStamp = {...stamp,...applyAtomic(root,q,now)};
          return root;
        } catch (error) {
          failure = error;
          return;
        }
      },undefined,false);
      if (failure) throw Object.assign(failure,{status:409});
      check(tx.committed && tx.snapshot.child("main/websiteStamp/key").val() === key,conflict);
      return tx.snapshot.child("main/websiteStamp").val();
    }
    let patch;
    if (q.action === "edit") {
      const m = memberData(q);
      const path = "members/" + m.memberId;
      const old = await read(ref.child(path));
      check(old && (!old.memberId || old.memberId === m.memberId), conflict);
      patch = {[path + "/gameName"]:m.gameName,[path + "/lineNameHint"]:m.lineNameHint};
    } else {
      const pairs = await Promise.all(fields.map(async field => [field,await read(ref.child(field))]));
      patch = configuration(Object.fromEntries(pairs),q);
    }
    // A changed eligibility source must not advertise a current reserve plan.
    // The existing dispatcher reconciles once, not once per minute.
    if (["active","add","importMembers","settings","weekday","deleteWeekday"].includes(q.action) ||
        q.role === "cabin4") patch[plans.SYNC_MARKER_KEY] = null;
    await ref.update({...patch,websiteStamp:stamp});
    return stamp;
  } finally {
    await writer.transaction(old => !old || old.nonce === nonce ? null : undefined);
  }
}

module.exports = {manage,validate,configuration,current,applyAtomic,queueFor};
