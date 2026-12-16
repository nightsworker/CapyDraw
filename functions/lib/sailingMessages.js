"use strict";

function bindingMap(bindings, group) {
  const map = new Map();
  for (const b of Object.values(bindings || {})) {
    if (!b?.memberId || !b.lineUserId || b.lineGroupId !== group) continue;
    const id = String(b.memberId);
    map.set(id, map.has(id) && map.get(id) !== b.lineUserId ? null : b.lineUserId);
  }
  return map;
}

function render(s, kind, now, users, officers = [], ids = [], left = 0) {
  const substitution = {}, mentionFallbacks = {}, seen = new Set();
  const escape = text => text.replaceAll("{", "{{").replaceAll("}", "}}");
  const name = id => escape(s.names["m" + id] || "會員 #" + id);
  function member(id) {
    const userId = users.get(id);
    if (!userId || seen.has(userId)) return name(id);
    const key = "sail" + seen.size;
    seen.add(userId);
    substitution[key] = {type: "mention", mentionee: {type: "user", userId}};
    mentionFallbacks[key] = "";
    return name(id) + " {" + key + "}";
  }
  let lines;
  switch (kind) {
    case "morning":
      lines = ["🚢 今日船長呼叫！", member(s.captain),
        "船長早安～準備好發船時，請使用以下指令告知本喵！", "!發船時間 10:30",
        "如果現在就可以發船，也可以輸入：\n!發船時間 立刻",
        "若中午 12:30 前仍未指定發船時間，將由守護天使接替船長喔！"];
      break;
    case "takeover":
      lines = ["⚠️ 今日船長尚未指定發船時間。", member(s.guardian),
        "請今日守護天使接替船長！", "你現在可以使用「!發船時間」指定今日發船時間。",
        "如果已經準備好，可以直接輸入：\n!發船時間 立刻",
        "原船長後續出現時的貨物及嘉賓安排，維持原本規則。"];
      break;
    case "escalation":
      lines = ["⚠️ 今日發船異常提醒！", "船長及守護天使皆尚未指定發船時間。",
        member(officers[0]), "麻煩協助安排今日發船事宜！"];
      break;
    case "departure":
      lines = ["🚢 今日發船時間到！", "今日船長：" + name(s.effective),
        officers.map(member).join(" "), "麻煩協助發船！",
        "本喵將於八小時後自動提醒第四船艙成員。"];
      break;
    case "cabin":
      lines = ["⏰ 第四船艙最後提醒！（" + s.date + "）", s.cabin.map(member).join("\n"),
        "尚未上船的小朋友請儘快上四艙，並務必捐滿三張船票！",
        "距離補位階段約剩 " + Math.ceil((s.openAt - now) / 60000) + " 分鐘，請把握時間喔！"];
      break;
  case "opening": {
    const {closeAt,hm}=require("./sailing");
    const end=closeAt(s);
    const list=(s.reserves||[]).map((id,i)=>{
      const k="m"+id;
      const status={filled:"已補上",skipped:"已跳過"}[s.used?.[k]] || (s.called?.[k]?"已通知":"待通知");
      return (i+1)+". "+name(id)+" ｜ "+status;
    });
    lines=["🚢 "+s.date+" 第四船艙補位階段開始！",officers.map(member).join(" "),
      "現在可以安排補位囉！本喵幫大家排好順位了。",list.join("\n"),
      "補位截止（台灣時間）："+require("./reservePlans").day(end)+" "+hm(end)+
      "，剩餘約 "+Math.ceil((end-now)/60000)+" 分鐘",
      "!補位 +2：依序通知兩位\n!補上 2：確認第二順位已上船\n!跳過 1,3：跳過第一、第三順位\n!補位名單：查看進度"];
    break;
  }
  case "reserve":
      lines = ["📢 第四船艙補位通知！（" + s.date + "）", ids.map(member).join("\n"),
        (ids.length === 1 ? "請" : "請以上 " + ids.length + " 位補位成員") +
        "儘快上四艙，並務必捐滿三張船票！", "本航次剩餘補位名額：" + left + " 位。"];
      break;
    default: throw new Error("Unknown sailing notice");
  }
  const text = lines.join("\n\n");
  const message = seen.size ? {type: "textV2", text, substitution} :
    {type: "text", text: text.replace(/\{\{|\}\}/gu, pair => pair[0])};
  return {message, mentionFallbacks};
}

module.exports = {bindingMap, render};
