import assert from "node:assert/strict";
import { test } from "node:test";
import { parseArgs } from "../src/cli.js";
import {
  allocateUsageHeights,
  antigravityGeminiProvider,
  isActiveStatus,
  isVisible,
  messageBlocks,
  reasoningRows,
  stepDetail,
  stepSummary,
  threadStatus,
  usageLines,
} from "../src/format.js";
import { renderMarkdown } from "../src/markdown.js";
import { cell } from "../src/render.js";
import { hasOmittedBody, MAX_THREAD_ITEMS, ThreadState } from "../src/store.js";
import { sanitize, textWidth, wrapParts } from "../src/text.js";
import { MAX_VISIBLE_COLUMNS, subscriptionWindow, visibleColumnLayout } from "../src/ui.js";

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

test("review regressions: hydration preservation, textOmitted, ANSI sanitization, tables, and cell boundary", () => {
  // textOmitted items remain visible and reasoningRows displays the omitted hint.
  const omittedReason = { id: "r0", type: "reasoning", ordinal: 1, text: "", textOmitted: true, streaming: false };
  assert.equal(isVisible(omittedReason), true);
  assert.equal(reasoningRows(omittedReason, 40).some((r) => r.text.includes("omitted by T3")), true);

  // file_change without diff triggers hydration; same-timestamp wire updates preserve hydrated output.
  const state = new ThreadState("t2");
  state.apply({
    kind: "snapshot",
    snapshotSequence: 1,
    projection: {
      visibleTurnItems: [
        { item: { id: "c1", type: "command_execution", ordinal: 1, input: "pwd", updatedAt: "2026-12-20T00:00:00Z", outputOmitted: true } },
        { item: { id: "f1", type: "file_change", ordinal: 2, fileName: "a.ts", updatedAt: "2026-12-20T00:00:00Z" } },
      ],
    },
  });
  assert.equal(hasOmittedBody(state.items.get("f1")!), true);
  state.hydrateItem({ id: "c1", type: "command_execution", ordinal: 1, input: "pwd", updatedAt: "2026-12-20T00:00:00Z", output: "/tmp\n" });
  state.apply({
    kind: "event",
    sequence: 2,
    event: {
      type: "turn-item.updated",
      payload: { id: "c1", type: "command_execution", ordinal: 1, input: "pwd", updatedAt: "2026-12-20T00:00:00Z", outputOmitted: true },
    },
  });
  assert.equal(state.items.get("c1")?.output, "/tmp\n");
  assert.equal(state.sorted()[0].output, "/tmp\n");

  // Table cell with <br> does not emit raw newline in fitting table.
  const tblLines = renderMarkdown("| A | B |\n| --- | --- |\n| x<br>y | z |", 40);
  for (const line of tblLines) {
    for (const [text] of line) assert.equal(text.includes("\n"), false);
  }

  // Server strings are sanitized of ANSI escapes and past reset times say "resets soon".
  const dirtyTool = stepSummary({ id: "d1", type: "dynamic_tool", ordinal: 3, toolName: "\x1b[31mRead\x1b[0m", input: "\x1b[32m/etc/hosts\x1b[0m" });
  assert.equal(dirtyTool.text, "Read /etc/hosts");
  const pastUsage = usageLines(
    "codex",
    {
      instanceId: "codex",
      usageLimits: {
        windows: [{ id: "w", kind: "weekly", label: "\x1b[31mWeekly\x1b[0m", usedPercent: 10, resetsAt: "2026-12-20T00:00:00Z" }],
      },
    },
    24,
    Date.parse("2026-12-20T01:00:00Z"),
  );
  const pastText = pastUsage.map((l) => l.parts.map((p) => p[0]).join(""));
  assert.equal(pastText[1].startsWith("Weekly"), true);
  assert.match(pastText[3], /^resets soon/);

  // cell() ends with ellipsis even when an earlier part fills width exactly while more parts overflow.
  const exact = sanitize(cell([["abc", "plain"], ["def", "plain"], ["ghi", "plain"]], 6));
  assert.equal(textWidth(exact), 6);
  assert.equal(exact, "abcde…");

  // --print rejects empty id.
  assert.throws(() => parseArgs(["--print", "   "]), /non-empty/);
});

test("visibleColumnLayout caps at 4 visible panes and subscriptionWindow bounds large lists", () => {
  // Wide terminal with 7 active threads shows at most 4 side by side.
  assert.equal(visibleColumnLayout(260, 7, true).visible, MAX_VISIBLE_COLUMNS);
  assert.equal(visibleColumnLayout(260, 7, false).visible, MAX_VISIBLE_COLUMNS);
  // Fewer than 4 threads use only as many panes as threads.
  assert.equal(visibleColumnLayout(260, 2, true).visible, 2);
  // Narrow terminal automatically drops below 4 panes so columns stay readable.
  assert.equal(visibleColumnLayout(110, 6, true).visible, 3);
  assert.equal(visibleColumnLayout(100, 6, true).visible, 2);
  assert.equal(visibleColumnLayout(60, 6, true).visible, 2);

  // Up to 12 columns stay fully subscribed for instant horizontal scrolling.
  assert.equal(subscriptionWindow(10, 0, 4).size, 10);
  assert.equal(subscriptionWindow(12, 4, 4).size, 12);

  // Larger lists (e.g. --settled) keep only viewport ± margin + extra indices live.
  assert.deepEqual(
    [...subscriptionWindow(50, 10, 4, [25])].sort((a, b) => a - b),
    [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 25],
  );
  assert.deepEqual(
    [...subscriptionWindow(50, 0, 4)].sort((a, b) => a - b),
    [0, 1, 2, 3, 4, 5, 6],
  );
});
