import assert from "node:assert/strict";
import { test } from "node:test";
import {
  allocateUsageHeights,
  antigravityGeminiProvider,
  isActiveStatus,
  isVisible,
  messageBlocks,
  stepDetail,
  stepSummary,
  threadStatus,
  usageLines,
} from "../src/format.js";
import { hasOmittedBody, MAX_THREAD_ITEMS, ThreadState } from "../src/store.js";
import { wrapParts } from "../src/text.js";

test("antigravityGeminiProvider keeps only Gemini 5-hour and Weekly windows and drops 3p-*", () => {
  const provider = {
    instanceId: "antigravity",
    driver: "antigravity",
    displayName: "Antigravity",
    enabled: true,
    status: "ready",
    usageLimits: {
      checkedAt: "2026-12-20T07:45:30.535Z",
      windows: [
        { id: "3p-5h", kind: "session", label: "Claude and GPT session", usedPercent: 50, windowDurationMins: 300 },
        { id: "gemini-weekly", kind: "weekly", label: "Weekly", usedPercent: 15, resetsAt: "2026-12-24T13:42:16Z", windowDurationMins: 10_080 },
        { id: "3p-weekly", kind: "weekly", label: "Claude and GPT weekly", usedPercent: 25, windowDurationMins: 10_080 },
        { id: "gemini-5h", kind: "session", label: "Session", usedPercent: 1, resetsAt: "2026-12-20T09:28:24Z", windowDurationMins: 300 },
      ],
    },
  };

  const filtered = antigravityGeminiProvider(provider);
  assert.deepEqual(
    filtered?.usageLimits?.windows.map((w) => [w.id, w.label, w.usedPercent]),
    [
      ["gemini-5h", "5-hour", 1],
      ["gemini-weekly", "Weekly", 15],
    ],
  );
});

test("usageLines formats Antigravity Gemini quota and needsUsageAccess states", () => {
  const now = Date.parse("2026-12-20T07:47:30Z");
  const needsAccess = usageLines(
    "antigravity",
    { instanceId: "antigravity", enabled: true, status: "ready", usageLimits: { checkedAt: "2026-12-20T07:45:30Z", windows: [], needsUsageAccess: true } },
    28,
    now,
  );
  assert.deepEqual(
    needsAccess.map((l) => l.parts.map((p) => p[0]).join("")),
    ["Antigravity · Gemini", "Allow usage access in T3"],
  );

  const filtered = antigravityGeminiProvider({
    instanceId: "antigravity",
    enabled: true,
    status: "ready",
    usageLimits: {
      checkedAt: "2026-12-20T07:45:30Z",
      windows: [
        { id: "gemini-5h", kind: "session", label: "Session", usedPercent: 1, resetsAt: "2026-12-20T11:49:30Z", windowDurationMins: 300 },
        { id: "gemini-weekly", kind: "weekly", label: "Weekly", usedPercent: 22, resetsAt: "2026-12-21T12:47:30Z", windowDurationMins: 10_080 },
      ],
    },
  });
  const text = usageLines("antigravity", filtered, 24, now).map((l) => l.parts.map((p) => p[0]).join(""));
  assert.equal(text[0], "Antigravity · Gemini");
  assert.equal(text[1], "5-hour                1%");
  assert.match(text[3], /^resets in 4h 2m · /);
  assert.equal(text[4], "Weekly               22%");
  assert.match(text[6], /^resets in 1d 5h · /);
  assert.equal(text[7], "checked 2m ago");
});

test("allocateUsageHeights fits compact sections without truncating active ones", () => {
  assert.deepEqual(allocateUsageHeights([2, 6, 8], 30), [3, 7, 18]);
  assert.deepEqual(allocateUsageHeights([2, 6, 8], 14), [2, 5, 5]);
});

test("ThreadState single-item eviction removes the lowest ordinal", () => {
  const state = new ThreadState("t");
  const initial = Array.from({ length: MAX_THREAD_ITEMS }, (_, i) => ({
    item: { id: `i${i}`, ordinal: i + 10, type: "assistant_message", text: "x" },
  }));
  state.apply({ kind: "snapshot", snapshotSequence: 1, projection: { visibleTurnItems: initial } });
  state.apply({
    kind: "event",
    sequence: 2,
    event: { type: "turn-item.updated", payload: { id: "newest", ordinal: MAX_THREAD_ITEMS + 100, type: "assistant_message", text: "y" } },
  });
  assert.equal(state.items.size, MAX_THREAD_ITEMS);
  assert.equal(state.items.has("i0"), false);
  assert.equal(state.items.has("i1"), true);
  assert.equal(state.items.has("newest"), true);
});

test("wrapParts streaming preserves ASCII fast path, wrapping, newlines and style merging", () => {
  assert.deepEqual(wrapParts([["hello ", "assistant"], ["world", "assistant"]], 20), [[["hello world", "assistant"]]]);
  assert.deepEqual(wrapParts([["hello ", "assistant"]], 20), [[["hello", "assistant"]]]);
  assert.deepEqual(wrapParts([["line1\nline2", "assistant"]], 20), [[["line1", "assistant"]], [["line2", "assistant"]]]);
  assert.deepEqual(wrapParts([["foo ", "strong"], ["bar baz", "assistant"]], 7), [
    [["foo ", "strong"], ["bar", "assistant"]],
    [["baz", "assistant"]],
  ]);
});

test("T3 0.1.17 statuses, notifications, request items, and omitted body hydration", () => {
  assert.equal(isActiveStatus("rolled_back"), false);
  assert.deepEqual(threadStatus({ id: "t1", status: "rolled_back" }), { label: "Rolled back", tone: "dim" });
  assert.deepEqual(threadStatus({ id: "t2", status: "waiting", blockedOnThreadWait: true }), {
    label: "Waiting on thread",
    tone: "info",
  });

  const notif = {
    id: "n1",
    type: "notification",
    ordinal: 1,
    summary: "Background build finished",
    detail: "0 errors",
    outcome: "succeeded",
  };
  assert.equal(isVisible(notif), true);
  assert.equal(stepSummary(notif).text, "Background build finished");
  assert.equal(stepDetail(notif).some((b) => b.text === "0 errors"), true);

  const secret = { id: "s1", type: "secret_request", ordinal: 2, label: "NPM_TOKEN", reason: "Publish package", secretStatus: "pending" };
  assert.match(messageBlocks(secret)[0].text, /Secret requested: NPM_TOKEN — Publish package/);

  const state = new ThreadState("t1");
  state.apply({
    kind: "snapshot",
    snapshotSequence: 1,
    projection: {
      messages: [{ id: "m1", text: "Hydrated message" }],
      subagents: [{ id: "sub1", prompt: "Inspect logs", result: "All clean" }],
      visibleTurnItems: [
        { item: { id: "i1", type: "assistant_message", ordinal: 1, messageId: "m1", text: "", textOmitted: true } },
        { item: { id: "i2", type: "subagent", ordinal: 2, subagentId: "sub1", prompt: "", promptOmitted: true, resultOmitted: true } },
        { item: { id: "i3", type: "command_execution", ordinal: 3, input: "ls", outputOmitted: true } },
      ],
    },
  });
  assert.equal(state.items.get("i1")?.text, "Hydrated message");
  assert.equal(hasOmittedBody(state.items.get("i1")!), false);
  assert.equal(state.items.get("i2")?.prompt, "Inspect logs");
  assert.equal(state.items.get("i2")?.result, "All clean");
  assert.equal(hasOmittedBody(state.items.get("i3")!), true);
  assert.equal(stepDetail(state.items.get("i3")!).some((b) => b.text.includes("output omitted")), true);

  assert.equal(state.hydrateItem({ id: "i3", type: "command_execution", ordinal: 3, input: "ls", output: "README.md\n" }), true);
  assert.equal(hasOmittedBody(state.items.get("i3")!), false);
  assert.equal(stepDetail(state.items.get("i3")!).some((b) => b.text === "README.md"), true);
});
