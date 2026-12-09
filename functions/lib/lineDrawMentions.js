"use strict";

const TOKEN = /\{\{|\}\}|( ?)\{([A-Za-z0-9_]+)\}/gu;
const MISSING_GROUP_MEMBER = "The mentioned user is not found in the group.";

function escapeLiteral(value) {
  return value.replaceAll("{", "{{").replaceAll("}", "}}");
}

function replaceMentions(message, names, keys) {
  if (!keys.size) return message;
  const substitution = {...message.substitution};
  const text = message.text.replace(TOKEN, (token, space, key) => {
    if (!keys.has(key)) return token;
    delete substitution[key];
    return names[key] ? space + escapeLiteral(names[key]) : "";
  });
  if (Object.keys(substitution).length) return {...message, text, substitution};
  return {type: "text", text: text.replace(/\{\{|\}\}/gu, (pair) => pair[0])};
}

function rejectedMentions(error, messages, drawMessages) {
  if (error.lineStatus !== 400 || !error.lineDetails?.length) return null;
  const outer = /^A message \(messages\[(\d+)\]\)\s+in the request body is invalid\.?$/u
    .exec(error.lineErrorMessage || "");
  const rejected = new Set();
  for (const detail of error.lineDetails) {
    const field = /^(?:messages\[(\d+)\]\.)?substitution\["([A-Za-z0-9_]+)"\]\.mentionee$/u
      .exec(detail.property || "");
    if (!field || detail.message !== MISSING_GROUP_MEMBER) return null;
    const index = field[1] ?? outer?.[1] ?? (messages.length === 1 ? "0" : null);
    if (index === null || (field[1] && outer && field[1] !== outer[1])) return null;
    const message = messages[Number(index)];
    const names = drawMessages.get(message);
    if (!names || !Object.hasOwn(names, field[2]) ||
        message.substitution?.[field[2]]?.mentionee?.type !== "user") return null;
    const userId = message.substitution[field[2]].mentionee.userId;
    if (!userId) return null;
    rejected.add(userId);
  }
  return rejected;
}

function downgrade(messages, drawMessages, invalidUsers) {
  return messages.map((message) => {
    const names = drawMessages.get(message);
    if (!names || message.type !== "textV2") return message;
    const keys = new Set(Object.entries(message.substitution || {})
      .filter(([key, entry]) => Object.hasOwn(names, key) &&
        entry.mentionee?.type === "user" && invalidUsers.has(entry.mentionee.userId))
      .map(([key]) => key));
    return replaceMentions(message, names, keys);
  });
}

async function sendWithDrawMentionFallback({
  messages, drawMessages, checkGroup, checkMember, send, canRetry = () => true,
}) {
  const users = new Set();
  for (const message of messages) {
    const names = drawMessages.get(message);
    if (!names || message.type !== "textV2") continue;
    for (const [key, entry] of Object.entries(message.substitution || {})) {
      const user = entry.mentionee;
      if (Object.hasOwn(names, key) && user?.type === "user" && user.userId) users.add(user.userId);
    }
  }
  if (!users.size) return send(messages);

  await checkGroup();
  const invalid = new Set();
  await Promise.all([...users].map(async (userId) => {
    try {
      await checkMember(userId);
    } catch (error) {
      if (error.lineStatus === 404) invalid.add(userId);
    }
  }));
  const payload = downgrade(messages, drawMessages, invalid);
  const sentDraws = new Map(payload.map((message, index) =>
    [message, drawMessages.get(messages[index])]));
  try {
    return await send(payload);
  } catch (error) {
    const rejected = rejectedMentions(error, payload, sentDraws);
    if (!rejected || !canRetry()) throw error;
    return send(downgrade(payload, sentDraws, rejected));
  }
}

module.exports = {sendWithDrawMentionFallback};
