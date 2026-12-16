"use strict";

const sailing = require("./sailingRuntime");
const {enabled} = require("./sailing");
const {planWebhookEvent} = require("./line");

async function handleSailingEvent(db, event, loadSettings, logger, clock = () => new Date()) {
  const parsed = planWebhookEvent(event).command;
  const system = ["departure", "reserve", "skip", "fill", "reserve-list"].includes(parsed?.command);
  let command;
  if (system) {
    try {
      command = await sailing.command(db, await loadSettings(), event, parsed, clock());
    } catch {
      logger.error("Sailing command requires verification");
      command = {message: {type: "text", text: "⚠️ 作業結果無法確認，請聯絡管理員核對。"}};
    }
  }
  const hooks = {
    command,
    filter: async () => {
      const config = (await loadSettings()).sailing;
      return item => enabled(item.occurrenceDate, config);
    },
    prepare: async (item, key, now) => sailing.prepare(db, await loadSettings(), item, key, now),
    finish: (entry, result, now) => sailing.finish(db, entry, result, now),
    receipt: (entry, now) => sailing.change(sailing.dayRef(db, entry.date), s => {
      if (s.flight?.key === entry.key) s.flight.acceptedAt = +now;
    }),
    publish: async record => sailing.publish(db, await loadSettings(), record, clock()),
  };
  return {system, command, hooks};
}

module.exports = {handleSailingEvent};
