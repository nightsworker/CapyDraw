"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {sendWithDrawMentionFallback} = require("../lib/lineDrawMentions");

function mention(userId) {
  return {type: "mention", mentionee: {type: "user", userId}};
}

function requestError(lineStatus) {
  return Object.assign(new Error("LINE failed"), {lineStatus});
}

function rejected(key, index = 0) {
  return Object.assign(requestError(400), {
    lineErrorMessage: `A message (messages[${index}]) in the request body is invalid`,
    lineDetails: [{
      message: "The mentioned user is not found in the group.",
      property: `substitution["${key}"].mentionee`,
    }],
  });
}

function fixture() {
  const message = {
    type: "textV2",
    text: "A {mention0}\n{mention1}\nC {mention2}\n{{mention0}} 三張船票",
    substitution: {mention0: mention("a"), mention1: mention("b"), mention2: mention("a")},
  };
  return {messages: [message], drawMessages: new Map([[message, {
    mention0: "", mention1: "B {literal}", mention2: "",
  }]])};
}

test("valid draw mentions preserve the original payload and check each user once", async () => {
  const input = fixture();
  const calls = [];
  await sendWithDrawMentionFallback({...input,
    checkGroup: async () => calls.push("group"),
    checkMember: async (user) => calls.push(user),
    send: async ([message]) => assert.equal(message, input.messages[0]),
  });
  assert.deepEqual(calls, ["group", "a", "b"]);
});

test("a confirmed missing user removes each of their mentions and keeps the valid mention", async () => {
  await sendWithDrawMentionFallback({...fixture(),
    checkGroup: async () => {},
    checkMember: async (user) => { if (user === "a") throw requestError(404); },
    send: async ([message]) => {
      assert.deepEqual(message.substitution, {mention1: mention("b")});
      assert.equal(message.text, "A\n{mention1}\nC\n{{mention0}} 三張船票");
    },
  });
});

test("multiple missing users produce plain text and preserve literal braces and ticket count", async () => {
  await sendWithDrawMentionFallback({...fixture(),
    checkGroup: async () => {},
    checkMember: async () => { throw requestError(404); },
    send: async ([message]) => assert.deepEqual(message, {
      type: "text", text: "A\nB {literal}\nC\n{mention0} 三張船票",
    }),
  });
});

test("uncertain member lookup errors leave mentions intact; group failure stops sending", async () => {
  for (const status of [401, 403, 429, 500, undefined]) {
    const input = fixture();
    await sendWithDrawMentionFallback({...input,
      checkGroup: async () => {},
      checkMember: async () => { throw requestError(status); },
      send: async ([message]) => assert.equal(message, input.messages[0]),
    });
  }
  await assert.rejects(sendWithDrawMentionFallback({...fixture(),
    checkGroup: async () => { throw requestError(404); },
    checkMember: async () => assert.fail("unexpected member check"),
    send: async () => assert.fail("unexpected send"),
  }), /LINE failed/u);
});

test("member leaving after validation triggers one bounded correction at the correct message index", async () => {
  const input = fixture();
  const normal = {type: "text", text: "normal"};
  let attempts = 0;
  await assert.rejects(sendWithDrawMentionFallback({...input,
    messages: [normal, ...input.messages],
    checkGroup: async () => {},
    checkMember: async () => {},
    send: async (messages) => {
      attempts += 1;
      assert.equal(messages[0], normal);
      if (attempts === 1) throw rejected("mention0", 1);
      assert.deepEqual(messages[1].substitution, {mention1: mention("b")});
      throw rejected("mention1", 1);
    },
  }), /LINE failed/u);
  assert.equal(attempts, 2);
});

test("timeout, other errors and expired retry windows never cause another send", async () => {
  for (const error of [new Error("timeout"), requestError(400), requestError(429),
    requestError(500), rejected("mention0")]) {
    let attempts = 0;
    await assert.rejects(sendWithDrawMentionFallback({...fixture(),
      checkGroup: async () => {},
      checkMember: async () => {},
      canRetry: () => error.lineDetails === undefined,
      send: async () => { attempts += 1; throw error; },
    }), (actual) => actual === error);
    assert.equal(attempts, 1);
  }
});

test("ordinary group replies do not trigger membership verification", async () => {
  const message = fixture().messages[0];
  await sendWithDrawMentionFallback({
    messages: [message],
    drawMessages: new Map(),
    checkGroup: async () => assert.fail("unexpected group check"),
    checkMember: async () => assert.fail("unexpected member check"),
    send: async ([actual]) => assert.equal(actual, message),
  });
});
