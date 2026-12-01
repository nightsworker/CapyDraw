"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");

function functionSource(name, nextName) {
  const pattern = new RegExp(
    `async function ${name}\\b[\\s\\S]*?(?=\\nasync function ${nextName}\\b)`,
    "u",
  );
  const match = source.match(pattern);
  assert.ok(match, `${name} source should exist`);
  return match[0];
}

test("formal ! command routing and sender-role authorization remain enabled", () => {
  const handler = functionSource("processLineWebhookEvent", "runReplySuccessHooks");
  assert.match(handler, /const eventPlan = planWebhookEvent\(event\)/u);
  assert.match(handler, /if \(!eventPlan\.command\) \{/u);
  assert.match(handler, /const senderRole = await getEventSenderRole\(event\)/u);
  assert.match(handler, /handleHelpCommand\(event, token, senderRole\)/u);
  assert.match(handler, /handleBindingCommand\(event, eventPlan\.command, token, profile, senderRole\)/u);
});

test("private user events enter the original admin AI and memory-teaching handler", () => {
  const handler = functionSource("processLineWebhookEvent", "runReplySuccessHooks");
  assert.match(handler,
    /event\.source\.type === "user"[\s\S]*?await handleMiaobingPrivateAdminAi\(event, token\);[\s\S]*?return;/u);
});

test("non-command group routing restores controls, selective AI, memory, and personality", () => {
  const handler = functionSource("processLineWebhookEvent", "runReplySuccessHooks");
  const required = [
    "detectPersonalityControl(event.message.text)",
    "handleMiaobingPersonality({event, botUserId: payload.destination, token})",
    "planMiaobingAiTrigger({",
    'ref("guildDraw/aiMemory/items").get()',
    "planGroupMemoryTrigger({",
    "handleMiaobingAi({event, aiPlan, token})",
  ];
  required.forEach((value) => assert.ok(handler.includes(value), `${value} should be routed`));
  assert.ok(handler.indexOf("detectPersonalityControl(event.message.text)") <
    handler.indexOf("planMiaobingAiTrigger({"));
  assert.ok(handler.indexOf("planMiaobingAiTrigger({") <
    handler.indexOf('ref("guildDraw/aiMemory/items").get()'));
  assert.ok(handler.indexOf("handleMiaobingAi({event, aiPlan, token})") <
    handler.lastIndexOf("handleMiaobingPersonality({event, botUserId: payload.destination, token})"));
});

test("chat replies and ordinary group events still continue into pending announcements", () => {
  const match = source.match(
    /async function processLineWebhookEventWithPending\b[\s\S]*?(?=\nexports\.lineWebhook)/u,
  );
  assert.ok(match);
  const wrapper = match[0];
  assert.match(wrapper, /await processLineWebhookEvent\(event, payload, token\);/u);
  assert.match(wrapper, /consumePendingAnnouncements\(/u);
  assert.match(wrapper, /normalMessages: collector\.messages/u);
  assert.ok(
    wrapper.indexOf("await processLineWebhookEvent(event, payload, token);") <
      wrapper.indexOf("consumePendingAnnouncements({"),
    "pending consumption must run after command, AI, or personality routing",
  );
});

test("LINE webhook restores the OpenAI secret binding", () => {
  const match = source.match(/exports\.lineWebhook = onRequest\(\{[\s\S]*?\}, async \(req, res\) =>/u);
  assert.ok(match);
  assert.match(match[0], /LINE_CHANNEL_SECRET/u);
  assert.match(match[0], /LINE_CHANNEL_ACCESS_TOKEN/u);
  assert.match(match[0], /OPENAI_API_KEY/u);
});
