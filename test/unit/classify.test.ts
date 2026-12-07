import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyError, classifyTool, toolDetail, toolLabel } from "../../src/classify.ts";
import { LineSplitter } from "../../src/jsonl.ts";

test("LineSplitter splits on LF only, strips CR, keeps U+2028 inside strings", () => {
  const s = new LineSplitter();
  assert.deepEqual(s.push('{"a":1}\r\n{"b":"x\u2028y"'), ['{"a":1}']);
  assert.deepEqual(s.push("}\n\n"), ['{"b":"x\u2028y"}']);
  assert.deepEqual(s.push('{"c":3}'), []);
  assert.deepEqual(s.flush(), ['{"c":3}']);
  assert.deepEqual(s.flush(), []);
});

test("classifyTool maps harness tool names to eight kinds", () => {
  const cases: [string, string][] = [
    ["bash", "run_command"], ["Bash", "run_command"], ["commandExecution", "run_command"],
    ["read", "read_file"], ["Read", "read_file"],
    ["edit", "edit_file"], ["Write", "edit_file"], ["apply_patch", "edit_file"], ["fileChange", "edit_file"],
    ["grep", "search"], ["Glob", "search"], ["ls", "search"],
    ["WebSearch", "web"], ["fetch", "web"],
    ["Task", "subagent"],
    ["mcp__github__create_issue", "mcp"],
    ["something_else", "other"],
  ];
  for (const [name, kind] of cases) assert.equal(classifyTool(name), kind, name);
});

test("toolDetail and toolLabel produce a short human line", () => {
  assert.equal(toolDetail("run_command", { command: "npm test" }), "npm test");
  assert.equal(toolDetail("edit_file", { path: "snake.js" }), "snake.js");
  assert.equal(toolDetail("read_file", { file_path: "a.ts" }), "a.ts");
  assert.equal(toolDetail("search", { pattern: "TODO" }), "TODO");
  assert.equal(toolDetail("other", { x: 1 }), undefined);
  assert.equal(toolLabel("run_command", "bash", "npm test"), "Running: npm test");
  assert.equal(toolLabel("mcp", "mcp__gh__x"), "Using mcp__gh__x");
});

test("classifyError groups messages into seven classes", () => {
  assert.equal(classifyError("401 Unauthorized: invalid api key"), "auth");
  assert.equal(classifyError("429 Too Many Requests"), "rate_limit");
  assert.equal(classifyError("You exceeded your current quota"), "rate_limit");
  assert.equal(classifyError("529 overloaded_error"), "overloaded");
  assert.equal(classifyError("fetch failed"), "overloaded");
  assert.equal(classifyError("prompt is too long: 210000 tokens > 200000 maximum"), "input_too_large");
  assert.equal(classifyError("The model `gpt-9` does not exist"), "model");
  assert.equal(classifyError("something odd"), "unknown");
  assert.equal(classifyError("Bad request", 401), "auth");
});
