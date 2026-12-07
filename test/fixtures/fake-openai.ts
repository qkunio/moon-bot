// A tiny scripted OpenAI-compatible chat-completions server for tests.
// No network, no API key: Pi talks to it through a custom provider in models.json.
//
// Script: each request gets the next step. A step is either a tool call or text.
// When the script runs out, it answers "done".

import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type FakeStep =
  | { kind: "text"; text: string; reasoning?: string }
  | { kind: "tool"; name: string; args: Record<string, unknown> }
  | { kind: "error"; status: number; message: string }
  | { kind: "slow_text"; text: string; delayMs: number };

export interface FakeProvider {
  baseUrl: string;
  requests: unknown[];
  /** A Pi agent dir containing models.json pointing at this server. */
  agentDir: string;
  model: string;
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => (body += c));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function chunk(delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({
    id: "chatcmpl-fake",
    object: "chat.completion.chunk",
    created: 0,
    model: "fake-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

const usageChunk = `data: ${JSON.stringify({
  id: "chatcmpl-fake",
  object: "chat.completion.chunk",
  created: 0,
  model: "fake-model",
  choices: [],
  usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
})}\n\n`;

export async function startFakeProvider(script: FakeStep[]): Promise<FakeProvider> {
  const requests: unknown[] = [];
  let step = 0;
  const server: Server = createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      res.writeHead(404).end();
      return;
    }
    const body = await readBody(req);
    requests.push(JSON.parse(body));
    const current: FakeStep = script[step++] ?? { kind: "text", text: "done" };
    if (current.kind === "error") {
      res.writeHead(current.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: current.message, type: "fake_error" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write(chunk({ role: "assistant", content: "" }));
    if (current.kind === "text" || current.kind === "slow_text") {
      if (current.kind === "slow_text") await new Promise((r) => setTimeout(r, current.delayMs));
      if (current.kind === "text" && current.reasoning) res.write(chunk({ reasoning_content: current.reasoning }));
      for (const piece of current.text.match(/.{1,8}/gsu) ?? [""]) res.write(chunk({ content: piece }));
      res.write(chunk({}, "stop"));
    } else {
      res.write(chunk({
        tool_calls: [{ index: 0, id: `call_${step}`, type: "function", function: { name: current.name, arguments: "" } }],
      }));
      res.write(chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(current.args) } }] }));
      res.write(chunk({}, "tool_calls"));
    }
    res.write(usageChunk);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

  const agentDir = mkdtempSync(join(tmpdir(), "hb-pi-agent-"));
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      fake: {
        baseUrl,
        api: "openai-completions",
        apiKey: "fake-key",
        models: [{
          id: "fake-model",
          name: "Fake Model",
          contextWindow: 32000,
          maxTokens: 4096,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }],
      },
    },
  }, null, 2));

  return {
    baseUrl,
    requests,
    agentDir,
    model: "fake/fake-model",
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
