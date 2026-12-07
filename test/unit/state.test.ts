import assert from "node:assert/strict";
import { test } from "node:test";
import { foldEvents, reduce, initialView, summaryLine, statusLine } from "../../src/state.ts";
import type { EventBody, HarnessEvent } from "../../src/types.ts";

function stream(bodies: EventBody[]): HarnessEvent[] {
  return bodies.map((body, i) => ({ ...body, seq: i + 1, at: 1000 + i * 1000, sessionId: "s1", agentPath: [] }) as HarnessEvent);
}

const snakeTurn: EventBody[] = [
  { type: "session.started", model: "sonnet" },
  { type: "turn.started", inputId: "in_1", input: "make snake" },
  { type: "reasoning", text: "canvas, loop, keys" },
  { type: "message", text: "I'll build ", messageId: "m1" },
  { type: "message", text: "it.", messageId: "m1" },
  { type: "tool.started", callId: "c1", name: "bash", kind: "run_command", detail: "ls" },
  { type: "tool.ended", callId: "c1", ok: true, exitCode: 0 },
  { type: "tool.started", callId: "c2", name: "write", kind: "edit_file", detail: "snake.js" },
  { type: "tool.ended", callId: "c2", ok: true },
  { type: "tool.started", callId: "c3", name: "bash", kind: "run_command", detail: "node --check snake.js" },
  { type: "tool.ended", callId: "c3", ok: true, exitCode: 1 },
  { type: "tool.started", callId: "c4", name: "edit", kind: "edit_file", detail: "snake.js" },
  { type: "tool.ended", callId: "c4", ok: false, output: "no match" },
  { type: "message", text: "Done! Open index.html.", messageId: "m2" },
  { type: "usage", input: 12000, output: 3000 },
  { type: "turn.ended", outcome: { kind: "completed" } },
];

test("fold: a full turn yields idle state and one summary", () => {
  const view = foldEvents(stream(snakeTurn));
  assert.equal(view.state, "idle");
  assert.equal(view.status, "idle");
  assert.equal(view.model, "sonnet");
  assert.equal(view.summaries.length, 1);
  const s = view.summaries[0]!;
  assert.equal(s.outcome, "completed");
  assert.equal(s.input, "make snake");
  assert.deepEqual(s.actions, { run_command: 2, edit_file: 2 });
  assert.equal(s.toolCalls, 4);
  assert.equal(s.problems, 1, "ok=false counts, exitCode=1 alone does not");
  assert.equal(s.orphaned, 0);
  assert.equal(s.lastText, "Done! Open index.html.");
  assert.deepEqual(s.usage, { input: 12000, output: 3000 });
  assert.match(summaryLine(s), /completed .* 2 run_command, 2 edit_file .*Done!/u);
});

test("fold: display status follows the latest event", () => {
  const statuses: string[] = [];
  let view = initialView();
  for (const e of stream(snakeTurn)) {
    view = reduce(view, e);
    statuses.push(`${view.status}:${view.detail}`);
  }
  assert.deepEqual(statuses.slice(0, 7), [
    "idle:Idle",
    "working:Message received",
    "thinking:Thinking",
    "working:Responding",
    "working:Responding",
    "working:Running: ls",
    "working:Tool finished",
  ]);
  assert.equal(statuses.at(-1), "idle:Idle");
  assert.match(statusLine(view), /idle/u);
});

test("fold: interrupted turn orphans open tool calls", () => {
  const view = foldEvents(stream([
    { type: "session.started" },
    { type: "turn.started" },
    { type: "tool.started", callId: "c1", name: "bash", kind: "run_command", detail: "sleep 100" },
    { type: "turn.ended", outcome: { kind: "interrupted" } },
  ]));
  assert.equal(view.state, "idle");
  assert.equal(view.tools.c1?.state, "orphaned");
  assert.equal(view.summaries[0]?.outcome, "interrupted");
  assert.equal(view.summaries[0]?.orphaned, 1);
});

test("fold: failed turn shows error status with class", () => {
  const view = foldEvents(stream([
    { type: "session.started" },
    { type: "turn.started" },
    { type: "error", class: "rate_limit", message: "429" },
    { type: "turn.ended", outcome: { kind: "failed", error: { class: "rate_limit", message: "429" } } },
  ]));
  assert.equal(view.state, "idle");
  assert.equal(view.status, "error");
  assert.equal(view.lastError?.class, "rate_limit");
  assert.equal(view.summaries[0]?.error?.class, "rate_limit");
});

test("fold: crash mid-turn → dead, turn unknown", () => {
  const view = foldEvents(stream([
    { type: "session.started" },
    { type: "turn.started" },
    { type: "session.ended", reason: "crashed", exitCode: 137 },
  ]));
  assert.equal(view.state, "dead");
  assert.equal(view.status, "error");
  assert.equal(view.summaries[0]?.outcome, "unknown");
  assert.equal(view.lastError?.class, "crashed");
});

test("fold: subagent events do not drive the display", () => {
  const events = stream([{ type: "session.started" }, { type: "turn.started" }]);
  const sub = { type: "tool.started", callId: "x", name: "bash", kind: "run_command", seq: 3, at: 3000, sessionId: "s1", agentPath: ["sub-1"] } as HarnessEvent;
  const view = foldEvents([...events, sub]);
  assert.equal(view.detail, "Message received");
  assert.equal(view.tools.x, undefined);
});

test("fold: closed session is offline", () => {
  const view = foldEvents(stream([{ type: "session.started" }, { type: "session.ended", reason: "closed", exitCode: 0 }]));
  assert.equal(view.state, "closed");
  assert.equal(view.status, "offline");
});
