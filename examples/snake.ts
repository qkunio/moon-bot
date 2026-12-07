/**
 * The snake example from the design discussion: send one task, watch the unified events,
 * the derived status, and the turn summary.
 *
 *   node examples/snake.ts                     # scripted mock harness (no login needed)
 *   node examples/snake.ts --harness pi        # real Pi, using your own Pi login/config
 *   node examples/snake.ts --harness pi --model anthropic/claude-sonnet-4-5 --cwd ./snake
 */
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  createMockAdapter,
  createPiAdapter,
  statusLine,
  summaryLine,
  type HarnessAdapter,
  type HarnessEvent,
  type MockStep,
} from "../src/index.ts";

const { values } = parseArgs({
  options: {
    harness: { type: "string", default: "mock" },
    model: { type: "string" },
    cwd: { type: "string", default: "./snake-demo" },
    prompt: { type: "string", default: "Build a snake game with HTML+JS (index.html + snake.js), then syntax-check it." },
  },
});

const snakeScript = (): MockStep[] => [
  { think: "Need a canvas, a game loop, arrow-key control, food that grows the snake." },
  { say: "I'll create the snake game." },
  { tool: "bash", input: { command: "ls" }, output: "", exitCode: 0 },
  { tool: "write", input: { path: "index.html" } },
  { tool: "write", input: { path: "snake.js" } },
  { tool: "bash", input: { command: "node --check snake.js" }, output: "SyntaxError: line 42", exitCode: 1 },
  { think: "Missing a parenthesis on line 42." },
  { tool: "edit", input: { path: "snake.js" } },
  { tool: "bash", input: { command: "node --check snake.js" }, output: "", exitCode: 0 },
  { say: "Done! Open index.html and use the arrow keys." },
];

const adapter: HarnessAdapter = values.harness === "pi"
  ? createPiAdapter()
  : createMockAdapter({ script: snakeScript, stepDelayMs: 250 });

const cwd = resolve(values.cwd);
mkdirSync(cwd, { recursive: true });

const detection = await adapter.detect();
if (!detection.installed) {
  console.error(`${adapter.id} is not installed: ${detection.reason}`);
  process.exit(1);
}
console.log(`harness: ${adapter.id} ${detection.version ?? ""}  cwd: ${cwd}\n`);

const session = await adapter.open({ cwd, ...(values.model ? { model: values.model } : {}) });

function describe(e: HarnessEvent): string {
  switch (e.type) {
    case "tool.started": return `${e.kind} ${e.detail ?? e.name}`;
    case "tool.ended": return `ok=${e.ok}${e.exitCode === undefined ? "" : ` exit=${e.exitCode}`}`;
    case "message": return JSON.stringify(e.text);
    case "reasoning": return JSON.stringify(e.text ?? "");
    case "usage": return `in=${e.input ?? "?"} out=${e.output ?? "?"}${e.contextMax ? ` ctx=${e.contextUsed}/${e.contextMax}` : ""}`;
    case "turn.ended": return e.outcome.kind;
    case "session.started": return e.model ?? "";
    case "error": return `${e.class}: ${e.message}`;
    default: return "";
  }
}

let lastStatus = "";
session.on((e) => {
  if (e.type === "message" && e.text.length < 3) return; // keep the demo readable for streaming harnesses
  console.log(`#${String(e.seq).padStart(3)} ${e.type.padEnd(16)} ${describe(e)}`);
  const line = statusLine(session.view());
  if (line !== lastStatus) {
    lastStatus = line;
    console.log(`       ${line}`);
  }
}, { replay: true });

const ack = await session.send(values.prompt, "now");
if (!ack.ok) {
  console.error("rejected:", ack);
  process.exit(1);
}
await session.waitForIdle(10 * 60_000);

const summary = session.view().summaries.at(-1);
if (summary) console.log(`\nturn summary: ${summaryLine(summary)}`);
await session.close();
