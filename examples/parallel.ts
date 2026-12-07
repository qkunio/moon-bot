/**
 * Several agents in parallel, one dashboard. The scheduler only reads the abstraction layer:
 * who is idle, who finished (and how), who is in trouble.
 *
 *   node examples/parallel.ts
 */
import { createMockAdapter, statusLine, summaryLine, type MockStep, type Session } from "../src/index.ts";

const roles: Record<string, (input: string) => MockStep[]> = {
  logic: () => [
    { think: "Game loop, grid, collision." },
    { tool: "write", input: { path: "snake.js" } },
    { tool: "bash", input: { command: "node --check snake.js" }, exitCode: 0 },
    { say: "Game logic done." },
  ],
  tests: () => [
    { tool: "write", input: { path: "snake.test.js" } },
    { tool: "bash", input: { command: "node --test" }, exitCode: 1, output: "1 failing" },
    { retry: "429 rate limit", attempt: 1 },
    { tool: "edit", input: { path: "snake.test.js" } },
    { tool: "bash", input: { command: "node --test" }, exitCode: 0 },
    { say: "Tests pass." },
  ],
  ui: () => [
    { think: "Colors, score board." },
    { tool: "read", input: { path: "index.html" } },
    { fail: "rate_limit", message: "429 Too Many Requests" },
  ],
};

const agents = new Map<string, Session>();
for (const [name, script] of Object.entries(roles)) {
  const adapter = createMockAdapter({ id: name, script, stepDelayMs: 300 + Math.round(Math.random() * 300) });
  agents.set(name, await adapter.open({ cwd: "/tmp/snake" }));
}

function render(): void {
  const lines = [...agents].map(([name, s]) => `  ${name.padEnd(6)} ${statusLine(s.view())}`);
  process.stdout.write(`\x1b[${agents.size + 1}A\x1b[0J` + ["dashboard:", ...lines].join("\n") + "\n");
}

process.stdout.write("\n".repeat(agents.size + 1));
const timer = setInterval(render, 100);
await Promise.all([...agents].map(async ([name, s]) => {
  await s.send(`do the ${name} part`);
  return s.waitForIdle(60_000);
}));
clearInterval(timer);
render();

console.log("\nresults:");
for (const [name, s] of agents) {
  const summary = s.view().summaries.at(-1);
  console.log(`  ${name.padEnd(6)} ${summary ? summaryLine(summary) : "-"}`);
  // A scheduler decides from the error class alone, whatever the harness:
  if (summary?.error?.class === "rate_limit") console.log(`         → ${name}: rate limited, would retry later or hand to another agent`);
  await s.close();
}
