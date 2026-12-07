/**
 * Live tests against a real `pi` binary and a scripted fake OpenAI-compatible provider.
 * No API key and no network beyond 127.0.0.1. Skipped when `pi` is not installed.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createPiAdapter } from "../../src/adapters/pi.ts";
import { run } from "../../src/session-base.ts";
import { UnsupportedOptionError, type HarnessEvent } from "../../src/types.ts";
import { startFakeProvider, type FakeStep } from "../fixtures/fake-openai.ts";

const detection = await createPiAdapter().detect();
const skip = detection.installed ? false : `pi not installed (${detection.reason ?? "?"})`;
const QUIET = ["--offline", "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-themes", "--no-mcp"];
const cleanup: string[] = [];
after(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
});

async function openPi(script: FakeStep[], extra: { ephemeral?: boolean } = {}) {
  const fake = await startFakeProvider(script);
  const cwd = mkdtempSync(join(tmpdir(), "hb-pi-cwd-"));
  const sessionDir = mkdtempSync(join(tmpdir(), "hb-pi-sessions-"));
  cleanup.push(cwd, sessionDir, fake.agentDir);
  const adapter = createPiAdapter({
    agentDir: fake.agentDir,
    args: [...QUIET, "--session-dir", sessionDir],
    ephemeral: extra.ephemeral ?? true,
    env: { PI_OFFLINE: "1" },
  });
  const session = await adapter.open({ cwd, model: fake.model });
  return { fake, cwd, sessionDir, adapter, session };
}

test("pi live: detect", { skip }, () => {
  assert.equal(detection.installed, true);
  assert.match(detection.version ?? "", /^\d+\.\d+\.\d+/u);
});

test("pi live: tool round → completed turn with summary", { skip, timeout: 60_000 }, async () => {
  const { fake, session } = await openPi([
    { kind: "tool", name: "bash", args: { command: "echo hello" } },
    { kind: "text", text: "Ran it. Output was hello.", reasoning: "worked" },
  ]);
  try {
    assert.equal(session.state(), "idle");
    assert.ok(session.id.length > 0, "session id from get_state");
    assert.equal(session.view().model, "fake/fake-model");
    const types: string[] = [];
    session.on((e) => types.push(e.type));
    const result = await run(session, "run echo hello", { timeoutMs: 30_000 });
    assert.equal(result.ack.ok, true);
    assert.deepEqual(result.outcome, { kind: "completed" });
    assert.equal(result.text, "Ran it. Output was hello.");
    const compact = types.filter((t, i) => t !== types[i - 1]);
    assert.deepEqual(compact.filter((t) => t !== "tool.progress"), [
      "turn.started", "usage", "tool.started", "tool.ended", "reasoning", "message", "usage", "turn.ended",
    ]);
    const s = session.view().summaries[0]!;
    assert.deepEqual(s.actions, { run_command: 1 });
    assert.equal(s.problems, 0);
    const ended = session.events().find((e) => e.type === "tool.ended") as Extract<HarnessEvent, { type: "tool.ended" }>;
    assert.equal(ended.exitCode, 0);
    assert.equal(ended.output, "hello\n");
    assert.ok((session.view().usage.contextMax ?? 0) > 0, "context window from get_session_stats");
    assert.ok(session.raw().length > 10, "raw log keeps native lines");
  } finally {
    await session.close();
    await fake.close();
  }
  assert.equal(session.state(), "closed");
  assert.equal(session.events().at(-1)?.type, "session.ended");
});

test("pi live: real command failure is ok=true with a non-zero exit code", { skip, timeout: 60_000 }, async () => {
  const { fake, session } = await openPi([
    { kind: "tool", name: "bash", args: { command: "exit 3" } },
    { kind: "text", text: "It failed with 3." },
  ]);
  try {
    await run(session, "run exit 3", { timeoutMs: 30_000 });
    const ended = session.events().find((e) => e.type === "tool.ended") as Extract<HarnessEvent, { type: "tool.ended" }>;
    assert.ok(ended, "tool.ended present");
    // Pi marks a non-zero exit as isError; the layer reports the command as ok (it ran) with its exit code.
    assert.equal(ended.ok, true);
    assert.equal(ended.exitCode, 3);
    assert.equal(session.view().summaries[0]?.problems, 0);
    assert.equal(session.view().summaries[0]?.outcome, "completed");
  } finally {
    await session.close();
    await fake.close();
  }
});

test("pi live: provider 401 → failed turn classified as auth", { skip, timeout: 60_000 }, async () => {
  const { fake, session } = await openPi([{ kind: "error", status: 401, message: "Invalid API key provided" }]);
  try {
    const result = await run(session, "hello", { timeoutMs: 30_000 });
    assert.equal(result.outcome?.kind, "failed");
    if (result.outcome?.kind === "failed") assert.equal(result.outcome.error.class, "auth");
    assert.equal(session.view().status, "error");
  } finally {
    await session.close();
    await fake.close();
  }
});

test("pi live: interrupt a slow turn → interrupted", { skip, timeout: 60_000 }, async () => {
  const { fake, session } = await openPi([{ kind: "slow_text", text: "too late", delayMs: 8_000 }]);
  try {
    const ack = await session.send("say something slowly");
    assert.equal(ack.ok, true);
    assert.equal(session.state(), "busy");
    await new Promise((r) => setTimeout(r, 300));
    const interrupted = await session.interrupt();
    assert.equal(interrupted.ok, true);
    const outcome = await session.waitForIdle(20_000);
    assert.deepEqual(outcome, { kind: "interrupted" });
    const no = await session.interrupt();
    assert.equal(!no.ok && no.code, "no_active_turn");
  } finally {
    await session.close();
    await fake.close();
  }
});

test("pi live: send(next) while busy runs as a separate turn", { skip, timeout: 60_000 }, async () => {
  const { fake, session } = await openPi([
    { kind: "slow_text", text: "first answer", delayMs: 600 },
    { kind: "text", text: "second answer" },
  ]);
  try {
    const a = await session.send("first");
    const b = await session.send("second", "next");
    assert.equal(a.ok && a.delivered, "now");
    assert.equal(b.ok && b.delivered, "queued");
    await session.waitForIdle(30_000);
    const summaries = session.view().summaries;
    assert.equal(summaries.length, 2);
    assert.equal(summaries[0]?.lastText, "first answer");
    assert.equal(summaries[1]?.input, "second");
    assert.equal(summaries[1]?.lastText, "second answer");
  } finally {
    await session.close();
    await fake.close();
  }
});

test("pi live: resume a persisted session by id", { skip, timeout: 90_000 }, async () => {
  const fake = await startFakeProvider([{ kind: "text", text: "remembered" }, { kind: "text", text: "still here" }]);
  const cwd = mkdtempSync(join(tmpdir(), "hb-pi-cwd-"));
  const sessionDir = mkdtempSync(join(tmpdir(), "hb-pi-sessions-"));
  cleanup.push(cwd, sessionDir, fake.agentDir);
  const adapter = createPiAdapter({ agentDir: fake.agentDir, args: [...QUIET, "--session-dir", sessionDir], env: { PI_OFFLINE: "1" } });
  try {
    const first = await adapter.open({ cwd, model: fake.model });
    await run(first, "remember 42", { timeoutMs: 30_000 });
    const id = first.id;
    await first.close();
    const second = await adapter.open({ cwd, model: fake.model, resume: id });
    assert.equal(second.id, id);
    await run(second, "what number?", { timeoutMs: 30_000 });
    await second.close();
    // The resumed request carries the earlier conversation.
    const lastRequest = JSON.stringify(fake.requests.at(-1));
    assert.match(lastRequest, /remember 42/u);
  } finally {
    await fake.close();
  }
});

test("pi live: refused option throws before spawning", { skip }, async () => {
  const adapter = createPiAdapter();
  await assert.rejects(adapter.open({ cwd: tmpdir(), mcpServers: [{ name: "x", command: "x" }] }), UnsupportedOptionError);
});
