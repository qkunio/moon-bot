// Probe: run real `pi --mode rpc` against the fake provider and print every stdout record.
// Usage: node scripts/probe-pi.ts > test/fixtures/pi-tool-round.jsonl
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeProvider } from "../test/fixtures/fake-openai.ts";

const fake = await startFakeProvider([
  { kind: "tool", name: "bash", args: { command: "echo hello" } },
  { kind: "text", text: "Ran it. Output was hello.", reasoning: "The command worked." },
]);
const cwd = mkdtempSync(join(tmpdir(), "hb-probe-cwd-"));
const child = spawn("pi", [
  "--mode", "rpc", "--no-session", "--offline", "--no-extensions", "--no-skills",
  "--no-context-files", "--no-prompt-templates", "--no-themes", "--no-mcp",
  "--agent-dir", fake.agentDir, "--model", fake.model,
], { cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PI_OFFLINE: "1" } });

let buf = "";
let settled = false;
child.stdout.setEncoding("utf8");
child.stdout.on("data", (d: string) => {
  buf += d;
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).replace(/\r$/u, "");
    buf = buf.slice(i + 1);
    if (!line) continue;
    process.stdout.write(line + "\n");
    const rec = JSON.parse(line) as { type?: string; command?: string };
    if (rec.type === "agent_settled" && !settled) {
      settled = true;
      child.stdin.write(JSON.stringify({ id: "stats", type: "get_session_stats" }) + "\n");
    }
    if (rec.type === "response" && rec.command === "get_session_stats") child.stdin.end();
  }
});
child.stderr.on("data", (d: Buffer) => process.stderr.write(d));
child.stdin.write(JSON.stringify({ id: "s1", type: "get_state" }) + "\n");
child.stdin.write(JSON.stringify({ id: "p1", type: "prompt", message: "run echo hello" }) + "\n");
const timer = setTimeout(() => { process.stderr.write("TIMEOUT\n"); child.kill("SIGKILL"); }, 60_000);
child.on("exit", async (code) => {
  clearTimeout(timer);
  process.stderr.write(`exit ${code}\n`);
  await fake.close();
});
