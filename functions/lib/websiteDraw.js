"use strict";

const {randomInt: randomIndex, randomUUID} = require("node:crypto");
const {getRoleEligibleMembers, getRoleExcludedMembers, getRoleExclusionSet,
  getRoleWeekdayRestrictedMemberIds} = require("./drawRoles");
const {normalizeMembersMaster, normalizeMemberId, resolveMember, hasActivatedMembersMaster,
  memberLabel, memberPlayerName, createHistoryMemberSnapshot} = require("./memberIdentity");

function standardizeName(value) {
  return String(value || "")
    .replaceAll("\\n", "\n")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replace(/[–—－]/g, "-")
    .replace(/\s*-\s*/g, " - ")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function splitNameText(value) {
  return String(value || "")
    .replaceAll("\\n", "\n")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .split(/[\n,，、;]/)
    .map(x => standardizeName(x))
    .filter(Boolean);
}

function uniqueStrings(list) {
  const seen = new Set();
  const output = [];
  const source = Array.isArray(list) ? list : [list];
  for (const item of source || []) {
    const parts = splitNameText(item);
    for (const name of parts) {
      if (!name || seen.has(name)) continue;
      seen.add(name);
      output.push(name);
    }
  }
  return output;
}

function getCabin4EligibleMembers(workingState, drawDate) {
  return getRoleEligibleMembers(workingState, "cabin4", drawDate);
}

function mapIdentityReferences(value, members) {
  const master = normalizeMembersMaster(members);
  const source = Array.isArray(value) ? value : Object.values(value || {});
  const output = [];
  source.forEach(item => {
    const resolved = resolveMember(item, master);
    const reference = resolved.status === "mapped" && master[resolved.member.memberId] ?
      resolved.member.memberId : standardizeName(item);
    if (reference && !output.includes(reference)) output.push(reference);
  });
  return output;
}

function unresolvedIdentityReferences(value, members) {
  const master = normalizeMembersMaster(members);
  return (Array.isArray(value) ? value : Object.values(value || {}))
    .filter(reference => !normalizeMemberId(reference) || !master[normalizeMemberId(reference)]);
}

function usesMemberIdentity(workingState) {
  return hasActivatedMembersMaster(workingState);
}

function displayMemberReference(reference, workingState) {
  if (!usesMemberIdentity(workingState)) return standardizeName(reference);
  const memberId = normalizeMemberId(reference);
  const member = memberId && workingState.members[memberId];
  return member ? memberLabel(member) : `未解析：${standardizeName(reference)}`;
}

function legacyPlayerNameForReference(reference, workingState) {
  if (!usesMemberIdentity(workingState)) return standardizeName(reference);
  const memberId = normalizeMemberId(reference);
  const member = memberId && workingState.members[memberId];
  if (!member) throw new Error(`Member ID ${reference} 無法解析，已停止抽籤。`);
  return memberPlayerName(member);
}


function poolSnapshot(working) {
  return {
    captainPool: [...(working.captainPool || [])],
    guardianPool: [...(working.guardianPool || [])],
    cabin4Pool: [...(working.cabin4Pool || [])]
  };
}

function shuffle(list) {
  const arr = [...list];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randomIndex(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function addNewNamesToPool(working, poolKey, oldList, newList) {
  const oldSet = new Set(oldList);
  const newSet = new Set(newList);
  working[poolKey] = uniqueStrings(working[poolKey]).filter(name => newSet.has(name));
  const actuallyNew = newList.filter(name => !oldSet.has(name));
  for (const name of actuallyNew) if (!working[poolKey].includes(name)) working[poolKey].push(name);
}

function addBackToPool(working, poolKey, names, allowedList) {
  const allowed = new Set(allowedList);
  for (const name of names || []) if (allowed.has(name) && !working[poolKey].includes(name)) working[poolKey].push(name);
}

function undoRecordConsumption(working, record) {
  if (!record || !record.consumed) return;
  const resolveConsumed = values => {
    if (!usesMemberIdentity(working)) return values || [];
    const mapped = mapIdentityReferences(values, working.members);
    const unresolved = unresolvedIdentityReferences(mapped, working.members);
    if (unresolved.length) {
      throw new Error(`舊紀錄 consumed identity 無法確定，禁止覆蓋：${unresolved.join("、")}`);
    }
    return mapped;
  };
  addBackToPool(working, "captainPool", resolveConsumed(record.consumed.captain),
    working.guildMembers);
  addBackToPool(working, "guardianPool", resolveConsumed(record.consumed.guardian),
    working.highWarMembers);
  addBackToPool(working, "cabin4Pool", resolveConsumed(record.consumed.cabin4),
    working.guildMembers);
}

function sanitizePool(working, poolKey, allowedList) {
  const allowed = new Set(allowedList);
  working[poolKey] = uniqueStrings(working[poolKey]).filter(name => allowed.has(name));
}

function pickOneFromPool(working, poolKey, allowedList, excludeSet = new Set()) {
  const allowed = uniqueStrings(allowedList);
  if (allowed.length === 0) throw new Error("抽籤名單是空的，請先設定名單。");
  sanitizePool(working, poolKey, allowed);
  let available = working[poolKey].filter(name => !excludeSet.has(name));
  if (working[poolKey].length === 0 || available.length === 0) {
    const missingFromPool = shuffle(allowed.filter(name => !working[poolKey].includes(name)));
    working[poolKey].push(...missingFromPool);
    available = working[poolKey].filter(name => !excludeSet.has(name));
  }
  if (available.length === 0) throw new Error("目前沒有可用人選，請檢查排除條件或名單人數。");
  const picked = available[randomIndex(available.length)];
  working[poolKey] = working[poolKey].filter(name => name !== picked);
  return picked;
}

function validateBeforeDraw(working, drawDate) {
  const errors = [];
  const warnings = [];
  if (usesMemberIdentity(working)) {
    const referenceFields = ["highWarMemberIds", "captainPool", "guardianPool", "cabin4Pool",
      "captainExcludedMembers", "guardianExcludedMembers", "cabin4ExcludedMembers"];
    const unresolved = referenceFields.flatMap(field =>
      unresolvedIdentityReferences(working[field], working.members)
        .map(value => `${field}: ${standardizeName(value)}`));
    if (unresolved.length) {
      errors.push(`存在無法解析的 legacy identity，禁止抽籤：${unresolved.join("、")}`);
    }
  }
  if (working.guildMembers.length < 7) errors.push("公會成員至少需要 7 人，才能抽出船長、守護天使、5 位船艙 4 並避免同日重複。");
  if (working.highWarMembers.length !== 6) errors.push(`高戰成員請剛好設定 6 人。目前是 ${working.highWarMembers.length} 人。`);
  if (usesMemberIdentity(working) && (!working.presidentMemberId ||
      !working.members[working.presidentMemberId] ||
      working.members[working.presidentMemberId].active === false)) {
    errors.push("請從有效會員主檔選擇特別日固定守護。");
  } else if (!usesMemberIdentity(working) && !working.presidentName.trim()) {
    errors.push("請設定會長名稱，特別日時會用作固定守護天使。");
  }
  const captainEligibleCount = getRoleEligibleMembers(working, "captain", drawDate).length;
  const guardianEligibleCount = getRoleEligibleMembers(working, "guardian", drawDate).length;
  const cabin4EligibleCount = getCabin4EligibleMembers(working, drawDate).length;
  if (captainEligibleCount < 1) errors.push(`${drawDate} 沒有可擔任船長的成員，請檢查永久排除與週間限制。`);
  if (guardianEligibleCount < 1) errors.push(`${drawDate} 沒有可擔任守護的高戰成員，請檢查永久排除與週間限制。`);
  if (cabin4EligibleCount < 7) errors.push(`${drawDate} 第四船艙有效成員不足。目前可抽 ${cabin4EligibleCount} 人，至少需要 7 人。請減少永久排除或週間限制，或增加公會成員。`);
  const guildSet = new Set(working.guildMembers);
  const missingHighWar = working.highWarMembers.filter(name => !guildSet.has(name));
  if (missingHighWar.length > 0) warnings.push(`提醒：以下高戰不在公會成員名單中：${missingHighWar.map(name => displayMemberReference(name, working)).join("、")}。船長特別日只會在船長抽到公會名單內的高戰時觸發。`);
  return { errors, warnings };
}

function buildDrawResult(working, date, allowOverwrite) {
  const { errors, warnings } = validateBeforeDraw(working, date);
  if (errors.length > 0) throw new Error(errors.join("\n"));
  const existingIndex = working.history.findIndex(record => record.date === date);
  if (existingIndex >= 0) {
    if (!allowOverwrite) return { cancelled: true, record: working.history[existingIndex] };
    if ((working.history[existingIndex].reserveUses || []).length) throw new Error("這天已有補上紀錄，不能覆蓋抽籤結果。");
    undoRecordConsumption(working, working.history[existingIndex]);
    working.history.splice(existingIndex, 1);
  }
  const before = poolSnapshot(working);
  const highWarSet = new Set(working.highWarMembers);
  const captain = pickOneFromPool(working, "captainPool", working.guildMembers,
    getRoleExclusionSet(working, "captain", [], date));
  const specialDay = highWarSet.has(captain);
  let guardian;
  let cabin4;
  let consumed;
  if (specialDay) {
    guardian = usesMemberIdentity(working) ? working.presidentMemberId :
      working.presidentName.trim();
    cabin4 = working.highWarMembers.filter(name => name !== captain);
    if (new Set(getRoleExcludedMembers(working, "guardian")).has(guardian)) {
      addBackToPool(working, "captainPool", [captain], working.guildMembers);
      throw new Error("特別日固定守護目前在守護排除名單中，請先調整排除設定。");
    }
    if (getRoleWeekdayRestrictedMemberIds(working, "guardian", date).has(guardian)) {
      addBackToPool(working, "captainPool", [captain], working.guildMembers);
      throw new Error(`${displayMemberReference(guardian, working)} 在 ${date} 設定為不可擔任守護。`);
    }
    const cabin4Excluded = new Set(getRoleExcludedMembers(working, "cabin4"));
    const excludedCabin4 = cabin4.filter(name => cabin4Excluded.has(name));
    if (excludedCabin4.length) {
      addBackToPool(working, "captainPool", [captain], working.guildMembers);
      throw new Error(`特別日固定第四船艙包含永久排除成員：${excludedCabin4.map(name => displayMemberReference(name, working)).join("、")}。請先調整排除設定。`);
    }
    const weekdayBlockedCabin4 = getRoleWeekdayRestrictedMemberIds(
      working, "cabin4", date);
    const restrictedCabin4 = cabin4.filter(name => weekdayBlockedCabin4.has(name));
    if (restrictedCabin4.length) {
      addBackToPool(working, "captainPool", [captain], working.guildMembers);
      throw new Error(`特別日固定第四船艙包含今天不可擔任的成員：${restrictedCabin4.map(name => displayMemberReference(name, working)).join("、")}。`);
    }
    if (cabin4.length !== 5) {
      addBackToPool(working, "captainPool", [captain], working.guildMembers);
      throw new Error("特別日需要高戰名單剛好 6 人，且船長之外要能留下 5 位高戰作為船艙 4。");
    }
    consumed = { captain: [captain], guardian: [], cabin4: [] };
  } else {
    guardian = pickOneFromPool(working, "guardianPool", working.highWarMembers,
      getRoleExclusionSet(working, "guardian", [captain], date));
    cabin4 = [];
    for (let i = 0; i < 5; i++) {
      const exclude = getRoleExclusionSet(
        working, "cabin4", [captain, guardian, ...cabin4], date);
      cabin4.push(pickOneFromPool(working, "cabin4Pool", working.guildMembers, exclude));
    }
    consumed = { captain: [captain], guardian: [guardian], cabin4: [...cabin4] };
  }
  if (new Set([captain, guardian, ...cabin4]).size !== 7) throw Error("特別日角色重複，請核對會長與高戰設定。");
  const after = poolSnapshot(working);
  const memberIdentity = usesMemberIdentity(working) ? {
    captain: createHistoryMemberSnapshot(working.members[captain]),
    guardian: createHistoryMemberSnapshot(working.members[guardian]),
    cabin4: cabin4.map(memberId => createHistoryMemberSnapshot(working.members[memberId]))
  } : null;
  const record = {
    id: randomUUID(),
    date,
    createdAt: new Date().toISOString(),
    specialDay,
    warnings,
    captain: legacyPlayerNameForReference(captain, working),
    guardian: legacyPlayerNameForReference(guardian, working),
    cabin4: cabin4.map(member => legacyPlayerNameForReference(member, working)),
    consumed,
    poolSnapshots: { before, after }
  };
  if (memberIdentity) record.memberIdentity = memberIdentity;
  working.history.unshift(record);

  return { cancelled: false, record };
}

module.exports = {buildDrawResult, addNewNamesToPool, mapIdentityReferences, shuffle};
