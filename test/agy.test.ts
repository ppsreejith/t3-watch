import assert from "node:assert/strict";
import { test } from "node:test";
import { AgyUsagePoller, hasT3GeminiUsage, mergeAntigravityUsage, parseAgyUsage } from "../src/agy.js";
import {
  allocateUsageHeights,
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

const SAMPLE_AGY_JSON = JSON.stringify({
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.7834488153457642,
              reset_time: "2026-12-17T13:42:16Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.9942108988761902,
              reset_time: "2026-12-16T12:44:26Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.5 },
            { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.25 },
          ],
        },
      ],
    },
  },
});

test("parseAgyUsage keeps only Gemini 5-hour and Weekly windows, ordered 5-hour first", () => {
  const checkedAt = "2026-12-16T08:40:00.000Z";
  const limits = parseAgyUsage(SAMPLE_AGY_JSON, checkedAt);
  assert.ok(limits);
  assert.equal(limits.checkedAt, checkedAt);
  assert.equal(limits.unavailable, undefined);
  assert.equal(limits.windows.length, 2);

  assert.equal(limits.windows[0].id, "gemini-5h");
  assert.equal(limits.windows[0].label, "5-hour");
  assert.equal(limits.windows[0].kind, "session");
  assert.equal(Math.round(limits.windows[0].usedPercent), 1);
  assert.equal(limits.windows[0].resetsAt, "2026-12-16T12:44:26Z");

  assert.equal(limits.windows[1].id, "gemini-weekly");
  assert.equal(limits.windows[1].label, "Weekly");
  assert.equal(limits.windows[1].kind, "weekly");
  assert.equal(Math.round(limits.windows[1].usedPercent), 22);
  assert.equal(limits.windows[1].resetsAt, "2026-12-17T13:42:16Z");
});

test("parseAgyUsage handles invalid JSON, CLI errors and missing Gemini buckets", () => {
  assert.equal(parseAgyUsage("not json"), undefined);
  const errored = parseAgyUsage(JSON.stringify({ status: "ERROR", error: "not logged in" }), "2026-12-16T00:00:00Z");
  assert.equal(errored?.unavailable?.message, "not logged in");
  const onlyThirdParty = parseAgyUsage(
    JSON.stringify({
      status: "SUCCESS",
      command: {
        data: {
          groups: [{ name: "Claude and GPT models", buckets: [{ id: "3p-5h", window: "5h", remaining_fraction: 1 }] }],
        },
      },
    }),
    "2026-12-16T00:00:00Z",
  );
  assert.equal(onlyThirdParty?.windows.length, 0);
  assert.equal(onlyThirdParty?.unavailable?.reason, "noGeminiQuota");
});

test("mergeAntigravityUsage prefers T3 native Gemini windows, falls back to agy, and drops 3p-*", () => {
  const t3Provider = {
    instanceId: "antigravity",
    driver: "antigravity",
    displayName: "Antigravity",
    enabled: true,
    status: "ready",
    usageLimits: {
      checkedAt: "2026-12-16T08:36:09Z",
      windows: [
        { id: "3p-5h", kind: "session", label: "Claude & GPT (shared) · 5-hour", usedPercent: 0 },
        { id: "3p-weekly", kind: "weekly", label: "Claude & GPT (shared) · Weekly", usedPercent: 0 },
      ],
    },
  };

  // Before agy finishes, T3's 3p-* windows are hidden rather than shown as Gemini usage.
  assert.equal(hasT3GeminiUsage(t3Provider), false);
  const pending = mergeAntigravityUsage(t3Provider, undefined);
  assert.equal(pending?.usageLimits, undefined);

  // When T3 has no Gemini windows, agy CLI provides the fallback.
  const agyLimits = parseAgyUsage(SAMPLE_AGY_JSON, "2026-12-16T08:40:00Z");
  const merged = mergeAntigravityUsage(t3Provider, agyLimits);
  assert.deepEqual(
    merged?.usageLimits?.windows.map((w) => w.id),
    ["gemini-5h", "gemini-weekly"],
  );

  // When T3 0.1.14+ reports native gemini-* windows, prefer T3 directly and normalize labels.
  const t3WithGemini = {
    ...t3Provider,
    usageLimits: {
      checkedAt: "2026-12-20T07:30:00Z",
      windows: [
        { id: "3p-5h", kind: "session", label: "Claude and GPT session", usedPercent: 50, windowDurationMins: 300 },
        { id: "gemini-weekly", kind: "weekly", label: "Weekly", usedPercent: 15, windowDurationMins: 10_080 },
        { id: "gemini-5h", kind: "session", label: "Session", usedPercent: 4, windowDurationMins: 300 },
      ],
    },
  };
  assert.equal(hasT3GeminiUsage(t3WithGemini), true);
  const native = mergeAntigravityUsage(t3WithGemini, agyLimits);
  assert.deepEqual(
    native?.usageLimits?.windows.map((w) => [w.id, w.label, w.usedPercent]),
    [
      ["gemini-5h", "5-hour", 4],
      ["gemini-weekly", "Weekly", 15],
    ],
  );

  // When T3 asks for usage access and agy has no windows, preserve needsUsageAccess cleanly.
  const needsAccess = mergeAntigravityUsage(
    { ...t3Provider, usageLimits: { checkedAt: "2026-12-20T07:30:00Z", windows: [], needsUsageAccess: true } },
    { checkedAt: "2026-12-20T07:30:01Z", windows: [], unavailable: { reason: "probeFailed", message: "Please sign in" } },
  );
  assert.equal(needsAccess?.usageLimits?.needsUsageAccess, true);
  const accessLines = usageLines("antigravity", needsAccess, 28, Date.parse("2026-12-20T07:31:00Z"));
  assert.deepEqual(
    accessLines.map((l) => l.parts.map((p) => p[0]).join("")),
    ["Antigravity · Gemini", "Allow usage access in T3"],
  );
});

test("usageLines formats Antigravity Gemini loading and quota states", () => {
  const now = Date.parse("2026-12-16T08:42:00Z");
  const loading = usageLines(
    "antigravity",
    { instanceId: "antigravity", enabled: true, status: "ready" },
    24,
    now,
    { loading: true, loadingLabel: "Fetching from agy…" },
  );
  assert.deepEqual(
    loading.map((l) => l.parts.map((p) => p[0]).join("")),
    ["Antigravity · Gemini", "Fetching from agy…"],
  );

  const agyLimits = parseAgyUsage(SAMPLE_AGY_JSON, "2026-12-16T08:40:00Z");
  const lines = usageLines(
    "antigravity",
    { instanceId: "antigravity", enabled: true, status: "ready", usageLimits: agyLimits },
    24,
    now,
  );
  const text = lines.map((l) => l.parts.map((p) => p[0]).join(""));
  assert.equal(text[0], "Antigravity · Gemini");
  assert.equal(text[1], "5-hour                1%");
  assert.match(text[3], /^resets in 4h 2m · /);
  assert.equal(text[4], "Weekly               22%");
  assert.match(text[6], /^resets in 1d 5h · /);
  assert.equal(text[7], "checked 2m ago");
});

test("allocateUsageHeights fits compact sections without truncating active ones", () => {
  // 3 sections (2, 6, 8 lines) in 30 rows (2 dividers -> 28 content rows):
  // sections 0 and 1 get 1 breathing row each, last section gets remaining trailing space.
  assert.deepEqual(allocateUsageHeights([2, 6, 8], 30), [3, 7, 18]);
  // Tight terminal (14 rows -> 12 content rows): tallest section shrinks first, short section untouched.
  assert.deepEqual(allocateUsageHeights([2, 6, 8], 14), [2, 5, 5]);
});

test("AgyUsagePoller pauses and aborts in-flight fetches when deactivated", async () => {
  let aborted = false;
  let calls = 0;
  const poller = new AgyUsagePoller(
    () => {},
    60_000,
    ({ signal }) =>
      new Promise((resolve) => {
        calls++;
        signal?.addEventListener("abort", () => {
          aborted = true;
          resolve({ checkedAt: new Date().toISOString(), windows: [] });
        });
      }),
  );
  poller.setActive(true);
  assert.equal(calls, 1);
  assert.equal(poller.loading, true);
  poller.setActive(false);
  assert.equal(aborted, true);
  assert.equal(poller.loading, false);
  poller.stop();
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
