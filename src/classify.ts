import type { ErrorClass, ToolKind } from "./types.ts";

// ───────────────────────── tool kinds ─────────────────────────

const RUN = new Set(["bash", "shell", "sh", "exec", "run", "run_command", "terminal", "commandexecution", "execute", "powershell", "run_shell_command"]);
const READ = new Set(["read", "read_file", "readfile", "view", "cat", "open", "notebookread", "view_file"]);
const EDIT = new Set(["edit", "write", "write_file", "writefile", "multiedit", "apply_patch", "patch", "filechange", "str_replace", "str_replace_editor", "create", "notebookedit", "replace", "edit_file"]);
const SEARCH = new Set(["grep", "glob", "find", "ls", "search", "list", "list_dir", "list_directory", "codebase_search", "search_files", "find_files", "rg", "ripgrep"]);
const WEB = new Set(["web_search", "websearch", "fetch", "webfetch", "web_fetch", "browser", "http", "curl_tool"]);
const SUBAGENT = new Set(["task", "agent", "subagent", "spawn_agent", "dispatch_agent", "delegate"]);

/** Map a harness tool name to one of eight kinds. The original name is never lost (`name`). */
export function classifyTool(name: string): ToolKind {
  const raw = name.trim();
  if (raw.startsWith("mcp__") || raw.startsWith("mcp_") || raw.includes("__")) return "mcp";
  const n = raw.toLowerCase().replace(/[\s-]/gu, "_");
  if (RUN.has(n)) return "run_command";
  if (READ.has(n)) return "read_file";
  if (EDIT.has(n)) return "edit_file";
  if (SEARCH.has(n)) return "search";
  if (WEB.has(n)) return "web";
  if (SUBAGENT.has(n)) return "subagent";
  return "other";
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A short human-readable detail of a tool call: the command, path, pattern or query. */
export function toolDetail(kind: ToolKind, input: unknown): string | undefined {
  if (typeof input === "string") return input.length > 0 ? cap(input, 120) : undefined;
  if (input === null || typeof input !== "object") return undefined;
  const o = input as Record<string, unknown>;
  const pick =
    kind === "run_command" ? str(o.command) ?? str(o.cmd) ?? (Array.isArray(o.command) ? o.command.join(" ") : undefined)
    : kind === "read_file" || kind === "edit_file" ? str(o.path) ?? str(o.file_path) ?? str(o.filePath) ?? str(o.file) ?? str(o.target_file)
    : kind === "search" ? str(o.pattern) ?? str(o.query) ?? str(o.glob) ?? str(o.path)
    : kind === "web" ? str(o.query) ?? str(o.url)
    : kind === "subagent" ? str(o.description) ?? str(o.prompt) ?? str(o.task)
    : undefined;
  return pick === undefined ? undefined : cap(pick, 120);
}

/** "Running: npm test", "Editing: snake.js", ... */
export function toolLabel(kind: ToolKind, name: string, detail?: string): string {
  const verb: Record<ToolKind, string> = {
    run_command: "Running",
    read_file: "Reading",
    edit_file: "Editing",
    search: "Searching",
    web: "Browsing",
    subagent: "Delegating",
    mcp: `Using ${name}`,
    other: `Using ${name}`,
  };
  return detail ? `${verb[kind]}: ${detail}` : verb[kind];
}

// ───────────────────────── error classes ─────────────────────────

const ERROR_RULES: readonly [ErrorClass, RegExp][] = [
  ["auth", /\b(401|403)\b|unauthori[sz]ed|forbidden|invalid[ _-]?api[ _-]?key|api key|authentication|not logged in|login required|credential|billing|payment required|\b402\b/iu],
  ["rate_limit", /\b429\b|rate[ _-]?limit|too many requests|quota|usage limit|limit reached|insufficient_quota|resource[ _]exhausted/iu],
  ["input_too_large", /context (length|window)|too (large|long)|maximum context|prompt is too long|token limit|exceeds? the (maximum|limit)|\b413\b/iu],
  ["model", /model[^.]*(not found|does not exist|unavailable|not supported|unsupported|refus)|unknown model|no such model|content (policy|filter)|safety/iu],
  ["overloaded", /\b(500|502|503|504|529)\b|overloaded|unavailable|timed? ?out|timeout|econnreset|econnrefused|socket hang up|network|fetch failed|internal server error|bad gateway/iu],
];

/** Classify an error message (and optional HTTP status) into one of seven classes. */
export function classifyError(message: string, status?: number): ErrorClass {
  const text = status === undefined ? message : `${status} ${message}`;
  for (const [cls, re] of ERROR_RULES) if (re.test(text)) return cls;
  return "unknown";
}

export function cap(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
