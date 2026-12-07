import assert from "node:assert/strict";
import { test } from "node:test";
import { createMockAdapter, type MockStep } from "../../src/adapters/mock.ts";
import { run } from "../../src/session-base.ts";
import { UnsupportedOptionError, type HarnessEvent } from "../../src/types.ts";

const snake = (): MockStep[] => [
  { think: "need canvas + loop" },
  { say: "Creating the game." },
  { tool: "write", input: { path: "index.html" } },
  { tool: "write", input: { path: "snake.js" } },
  { tool: "bash", input: { command: "node --check snake.js" }, exitCode: 0, output: "" },
  { say: "Done! Open index.html." },
];

test("mock: one turn produces the core event sequence", async () => {
  const adapter = createMockAdapter({ script: snake, stepDelayMs: 1 });
  const session = await adapter.open({ cwd: "/tmp" });
  const types: string[] = [];
  session.on((e) => types.push(e.type), { replay: true });
  const result = await run(session, "make a snake game", { timeoutMs: 5000 });
  assert.equal(result.ack.ok, true);
  assert.deepEqual(result.outcome, { kind: "completed" });
  assert.equal(result.text, "Done! Open index.html.");
  assert.deepEqual(types, [
    "session.started", "turn.started", "reasoning", "message", "usage",
    "tool.started", "tool.ended", "tool.started", "tool.ended", "tool.started", "tool.ended",
    "message", "usage", "turn.ended",
  ]);
  const summary = session.view().summaries[0]!;
  assert.deepEqual(summary.actions, { edit_file: 2, run_command: 1 });
  assert.equal(session.events().every((e, i) => e.seq === i + 1), true);
  await session.close();
  assert.equal(session.state(), "closed");
  assert.equal(session.events().at(-1)?.type, "session.ended");
});

test("mock: send(next) while busy queues a second turn", async () => {
  const adapter = createMockAdapter({ script: (input) => [{ say: `did ${input}` }, { wait: 20 }], stepDelayMs: 1 });
  const session = await adapter.open({ cwd: "/tmp" });
  const a = await session.send("A");
  const b = await session.send("B", "next");
  assert.deepEqual(a.ok && a.delivered, "now");
  assert.deepEqual(b.ok && b.delivered, "queued");
  await session.waitForIdle(5000);
  const summaries = session.view().summaries;
  assert.equal(summaries.length, 2);
  assert.equal(summaries[0]?.input, "A");
  assert.equal(summaries[1]?.input, "B");
  await session.close();
});

test("mock: send(now) while busy steers into the same turn", async () => {
  const adapter = createMockAdapter({ script: (input) => [{ wait: 20 }, { say: `did ${input}` }], stepDelayMs: 1 });
  const session = await adapter.open({ cwd: "/tmp" });
  await session.send("A");
  const steer = await session.send("also B", "now");
  assert.equal(steer.ok && steer.delivered, "now");
  await session.waitForIdle(5000);
  assert.equal(session.view().summaries.length, 1);
  assert.equal(session.view().summaries[0]?.lastText, "did also B");
  await session.close();
});

test("mock: a harness that cannot steer turns send(now) into a queued turn", async () => {
  const adapter = createMockAdapter({ script: (i) => [{ wait: 10 }, { say: i }], stepDelayMs: 1, capabilities: { midTurnInput: "queue" } });
  const session = await adapter.open({ cwd: "/tmp" });
  await session.send("A");
  const second = await session.send("B", "now");
  assert.equal(second.ok && second.delivered, "queued");
  await session.waitForIdle(5000);
  assert.equal(session.view().summaries.length, 2);
  await session.close();
});

test("mock: interrupt ends the turn and orphans a running tool", async () => {
  const adapter = createMockAdapter({ script: () => [{ tool: "bash", input: { command: "sleep 10" }, durationMs: 200 }], stepDelayMs: 1 });
  const session = await adapter.open({ cwd: "/tmp" });
  await session.send("go");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(session.view().detail, "Running: sleep 10");
  const ack = await session.interrupt();
  assert.equal(ack.ok, true);
  const outcome = await session.waitForIdle(5000);
  assert.deepEqual(outcome, { kind: "interrupted" });
  assert.equal(session.view().summaries[0]?.orphaned, 1);
  const again = await session.interrupt();
  assert.equal(!again.ok && again.code, "no_active_turn");
  await session.close();
});

test("mock: failure and crash", async () => {
  const adapter = createMockAdapter({
    script: (_i, turn) => (turn === 0 ? [{ fail: "rate_limit", message: "429 Too Many Requests" }] : [{ crash: 137 }]),
    stepDelayMs: 1,
  });
  const session = await adapter.open({ cwd: "/tmp" });
  const first = await run(session, "one", { timeoutMs: 5000 });
  assert.equal(first.outcome?.kind, "failed");
  assert.equal(session.view().status, "error");
  await session.send("two");
  await session.waitForIdle(5000);
  assert.equal(session.state(), "dead");
  const after = await session.send("three");
  assert.equal(!after.ok && after.code, "closed");
});

test("mock: refused options throw before anything starts", async () => {
  const adapter = createMockAdapter({ capabilities: { refusedOptions: { mcpServers: "no MCP here" } } });
  await assert.rejects(adapter.open({ cwd: "/tmp", mcpServers: [{ name: "x", command: "x" }] }), UnsupportedOptionError);
});

test("mock: a throwing listener does not break the session", async () => {
  const adapter = createMockAdapter({ stepDelayMs: 1 });
  const session = await adapter.open({ cwd: "/tmp" });
  session.on(() => {
    throw new Error("boom");
  });
  const seen: HarnessEvent[] = [];
  session.on((e) => seen.push(e));
  const r = await run(session, "hi", { timeoutMs: 5000 });
  assert.equal(r.text, "echo: hi");
  assert.ok(seen.some((e) => e.type === "turn.ended"));
  await session.close();
});
