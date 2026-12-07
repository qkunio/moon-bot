import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PiProjector } from "../../src/adapters/pi-projection.ts";
import type { EventBody } from "../../src/types.ts";

// A real `pi --mode rpc` 1.8.0 transcript (scripts/probe-pi.ts against the fake provider).
const lines = readFileSync(new URL("../fixtures/pi-tool-round.jsonl", import.meta.url), "utf8").trim().split("\n");

test("pi projection: recorded tool round → core events", () => {
  const projector = new PiProjector();
  const out: string[] = [];
  const events: EventBody[] = [];
  let settled: { aborted: boolean } | undefined;
  for (const line of lines) {
    const record = JSON.parse(line) as Record<string, unknown>;
    if (record.type === "response") continue; // responses are handled by the session, not the projector
    const p = projector.project(record);
    if (p.runStarted) out.push("RUN_START");
    for (const e of p.events) {
      events.push(e);
      out.push(e.type);
    }
    if (p.settled) settled = p.settled;
  }
  // Compress consecutive duplicates for readability.
  const compact = out.filter((t, i) => t !== out[i - 1]);
  assert.deepEqual(compact, [
    "RUN_START",
    "usage",
    "tool.started", "tool.progress", "tool.ended",
    "reasoning", "message", "usage",
  ]);
  assert.deepEqual(settled, { aborted: false });

  const started = events.find((e) => e.type === "tool.started");
  assert.deepEqual(started, { type: "tool.started", callId: "call_1", name: "bash", kind: "run_command", input: { command: "echo hello" }, detail: "echo hello" });
  const ended = events.find((e) => e.type === "tool.ended");
  assert.deepEqual(ended, { type: "tool.ended", callId: "call_1", ok: true, output: "hello\n", exitCode: 0, durationMs: 11 });
  const text = events.filter((e): e is Extract<EventBody, { type: "message" }> => e.type === "message").map((e) => e.text).join("");
  assert.equal(text, "Ran it. Output was hello.");
  const lastUsage = events.filter((e) => e.type === "usage").at(-1);
  assert.deepEqual(lastUsage, { type: "usage", input: 240, output: 60, cacheRead: 0, cacheWrite: 0 });
  assert.equal(projector.takeRunError(), undefined);
  assert.equal(projector.model, "fake/fake-model");
});

test("pi projection: provider error marks the run failed with a class", () => {
  const p = new PiProjector();
  p.project({ type: "agent_start" });
  const r = p.project({ type: "message_end", message: { role: "assistant", content: [], provider: "x", model: "y", usage: { input: 1, output: 0 }, stopReason: "error", errorMessage: "429 rate limit exceeded" } });
  assert.ok(r.events.some((e) => e.type === "error" && e.class === "rate_limit"));
  assert.deepEqual(p.takeRunError(), { class: "rate_limit", message: "429 rate limit exceeded" });
  assert.equal(p.takeRunError(), undefined);
});

test("pi projection: unknown records become `other`, known silent ones vanish", () => {
  const p = new PiProjector();
  assert.deepEqual(p.project({ type: "turn_start" }).events, []);
  assert.deepEqual(p.project({ type: "queue_update", steering: [], followUp: [] }).events, []);
  assert.deepEqual(p.project({ type: "brand_new_event" }).events, [{ type: "other", nativeType: "brand_new_event" }]);
  assert.deepEqual(p.project({ type: "compaction_start", reason: "threshold" }).events, [{ type: "compaction.started", reason: "threshold" }]);
  assert.deepEqual(p.project({ type: "compaction_end", aborted: true }).events, [{ type: "compaction.ended", ok: false, reason: "aborted" }]);
  assert.deepEqual(p.project({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "529 overloaded" }).events, [{ type: "retry", attempt: 1, maxAttempts: 3, delayMs: 2000, reason: "529 overloaded" }]);
});

test("pi projection: get_session_stats becomes authoritative usage with context", () => {
  const p = new PiProjector();
  const e = p.applyStats({ tokens: { input: 50000, output: 10000, cacheRead: 40000, cacheWrite: 5000, total: 105000 }, contextUsage: { tokens: 60000, contextWindow: 200000, percent: 30 } });
  assert.deepEqual(e, { type: "usage", input: 50000, output: 10000, cacheRead: 40000, cacheWrite: 5000, contextUsed: 60000, contextMax: 200000 });
});
