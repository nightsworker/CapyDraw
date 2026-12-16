"use strict";

const {validDate} = require("./sailing");

const help="2＝第二順位，+2＝依序兩人，1,3＝第一、第三順位；可加 YYYY-MM-DD。";

function parse(args) {
  const match=/(?:^|\s+)(\d{4}-\d\d-\d\d)$/u.exec(args);
  const date=match?.[1];
  const value=args.slice(0,match?.index ?? args.length).trim().replaceAll("，",",");
  if ((date && !validDate(date)) || /\d{4}-\d+-\d+/u.test(value)) return {error:"請輸入單一有效日期 YYYY-MM-DD。"};
  if (/^\+[1-5]$/u.test(value)) return {date,count:Number(value)};
  if (/^[1-5](?:\s*,\s*[1-5])*$/u.test(value)) {
    const ranks=value.split(",").map(Number);
    if(new Set(ranks).size!==ranks.length) return {error:"順位重複，請重新指定。"};
    return {date,ranks:ranks.sort((a,b)=>a-b)};
  }
  if(!value || /[,＋+]|^[\d.\s-]+$|^[+-]\d|^\d+\s/u.test(value))
    return {error:"用法：請指定有效順位 1 至 5 或玩家名稱。"+help};
  return {date,name:value};
}

function select(s,query,eligible) {
  const roster=s.reserves||[];
  let ids;
  if(query.count) {
    if(eligible.length<query.count) return {error:"目前僅剩 "+eligible.length+" 位符合資格，未執行。"};
    ids=eligible.slice(0,query.count);
  } else if(query.name) {
    ids=roster.filter(id=>s.names["m"+id]===query.name);
    if(ids.length!==1) return {error:ids.length?"名稱重複，請指定原始順位。":"找不到該玩家，請指定有效順位或完整暱稱。"};
  } else ids=query.ranks.map(n=>roster[n-1]);
  if(ids.some(id=>!id)) return {error:"指定順位不存在，未執行。"};
  if(ids.some(id=>!eligible.includes(id))) return {error:"含已呼叫或已處理順位，未執行。"};
  return {ids};
}

module.exports={parse,select,help};
