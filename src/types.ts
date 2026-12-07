/**
 * harness-bridge: the abstraction layer.
 *
 * Five concepts: Harness → Session → Turn → Item (message / reasoning / tool call) + Usage.
 * Input:  open · send(now|next) · interrupt · close
 * Output: one ordered event stream (11 core kinds + optional extensions).
 * State:  always derived from the events (see state.ts), never reported separately.
 *
 * Rules every adapter follows:
 *  1. Only record what the harness said. Unknown → leave the field undefined; never guess.
 *  2. Keep the native record. Projected events carry `native`; every raw line is in `session.raw()`.
 *  3. State is a fold over events.
 *  4. Declare capabilities; refuse what cannot be honored instead of silently ignoring it.
 */

// ───────────────────────── vocabulary ─────────────────────────

/** Normalized tool category. `name` keeps the harness's own tool name. */
export type ToolKind =
  | "run_command"
  | "read_file"
  | "edit_file"
  | "search"
  | "web"
  | "subagent"
  | "mcp"
  | "other";

export const TOOL_KINDS: readonly ToolKind[] = [
  "run_command", "read_file", "edit_file", "search", "web", "subagent", "mcp", "other",
];

/** Seven error classes, grouped by what the caller should do about them. */
export type ErrorClass =
  | "auth"            // sign in again
  | "rate_limit"      // wait, then retry
  | "overloaded"      // retry later
  | "input_too_large" // compact or start a new session
  | "model"           // pick another model
  | "crashed"         // restart the session
  | "unknown";        // look at it

export const ERROR_CLASSES: readonly ErrorClass[] = [
  "auth", "rate_limit", "overloaded", "input_too_large", "model", "crashed", "unknown",
];

export interface ErrorInfo {
  class: ErrorClass;
  message: string;
}

/** How one turn ended. `unknown`: the process died before the harness said. */
export type TurnOutcome =
  | { kind: "completed" }
  | { kind: "interrupted" }
  | { kind: "failed"; error: ErrorInfo }
  | { kind: "unknown" };

export type TurnOutcomeKind = TurnOutcome["kind"];

// ───────────────────────── events ─────────────────────────

/** Every event carries this envelope. */
export interface Envelope {
  /** Monotonic per session, starting at 1. Use as a resume cursor. */
  seq: number;
  /** Receive time, epoch ms. */
  at: number;
  sessionId: string;
  /** Who said it: [] is the main agent, ["sub-1"] a subagent. */
  agentPath: string[];
  /** The harness's own turn id, when it has one. */
  turnId?: string;
  /** The native record this event was read from. */
  native?: unknown;
}

/** Cumulative token totals since the session was opened (as reported by the harness). */
export interface UsageTotals {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** Current context occupancy, when reported. */
  contextUsed?: number;
  contextMax?: number;
}

/** The 11 core event kinds. Every adapter emits these. */
export type CoreEvent =
  | { type: "session.started"; model?: string }
  | { type: "session.ended"; reason: "closed" | "crashed"; exitCode?: number | null; signal?: string | null }
  | { type: "turn.started"; inputId?: string; input?: string }
  | { type: "turn.ended"; outcome: TurnOutcome }
  | { type: "reasoning"; text?: string }
  | { type: "message"; text: string; messageId?: string }
  | { type: "tool.started"; callId: string; name: string; kind: ToolKind; input?: unknown; detail?: string }
  | { type: "tool.ended"; callId: string; ok?: boolean; output?: string; exitCode?: number; durationMs?: number }
  | ({ type: "usage" } & UsageTotals)
  | { type: "error"; class: ErrorClass; message: string }
  | { type: "other"; nativeType?: string };

/** Optional extensions: emitted when the harness supports them. */
export type ExtensionEvent =
  | { type: "tool.progress"; callId: string; output: string }
  | { type: "compaction.started"; reason?: string }
  | { type: "compaction.ended"; ok: boolean; reason?: string }
  | { type: "retry"; attempt: number; maxAttempts?: number; delayMs?: number; reason?: string }
  | { type: "subagent.started"; agentId: string; task?: string }
  | { type: "subagent.ended"; agentId: string; ok?: boolean }
  | { type: "permission.requested"; requestId: string; title: string; options?: string[] }
  | { type: "config.changed"; model?: string; effort?: string };

export type EventBody = CoreEvent | ExtensionEvent;
export type EventType = EventBody["type"];
export type HarnessEvent = EventBody & Envelope;

export const CORE_EVENT_TYPES = [
  "session.started", "session.ended", "turn.started", "turn.ended", "reasoning", "message",
  "tool.started", "tool.ended", "usage", "error", "other",
] as const satisfies readonly CoreEvent["type"][];

export const EXTENSION_EVENT_TYPES = [
  "tool.progress", "compaction.started", "compaction.ended", "retry", "subagent.started",
  "subagent.ended", "permission.requested", "config.changed",
] as const satisfies readonly ExtensionEvent["type"][];

/** One raw line in or out of the harness, kept verbatim. */
export interface RawRecord {
  seq: number;
  at: number;
  direction: "in" | "out";
  data: unknown;
}

// ───────────────────────── input ─────────────────────────

export interface McpServer {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface OpenOptions {
  /** Working directory (required). */
  cwd: string;
  model?: string;
  /** Reasoning effort, in the harness's own spelling (e.g. "low" | "medium" | "high"). */
  effort?: string;
  /** Appended to the harness's own system prompt. */
  systemPrompt?: string;
  mcpServers?: McpServer[];
  env?: Record<string, string>;
  /** Resume this session id instead of starting a new one. */
  resume?: string;
}

/** `now`: deliver immediately; if a turn is running, steer it (or queue, if the harness cannot steer).
 *  `next`: hold it and start a new turn after the current one ends. */
export type DeliverWhen = "now" | "next";

export type RejectCode =
  | "busy"           // cannot take input right now
  | "no_active_turn" // interrupt with nothing running
  | "unsupported"    // the harness cannot do this
  | "closed"         // session closed or process exited
  | "refused";       // the harness itself said no

export type Ack =
  | { ok: true; inputId: string; delivered: "now" | "queued" }
  | { ok: false; code: RejectCode; reason: string };

export type InterruptAck =
  | { ok: true }
  | { ok: false; code: RejectCode; reason: string };

// ───────────────────────── state ─────────────────────────

export type SessionState = "starting" | "idle" | "busy" | "closed" | "dead";

/** The 5 display states for humans (Raft-style). */
export type DisplayStatus = "offline" | "idle" | "thinking" | "working" | "error";

export type ToolCallState = "running" | "succeeded" | "failed" | "orphaned";

export interface TurnSummary {
  inputId?: string;
  input?: string;
  outcome: TurnOutcomeKind;
  error?: ErrorInfo;
  startedAt: number;
  endedAt: number;
  /** How many tool calls of each kind. */
  actions: Partial<Record<ToolKind, number>>;
  toolCalls: number;
  /** Tool calls that ended with ok=false. A non-zero exit code alone is not a problem. */
  problems: number;
  /** Tool calls that never ended (turn ended or process died first). */
  orphaned: number;
  /** The last assistant message of the turn (capped). */
  lastText?: string;
  /** Tokens used by this turn (difference of cumulative totals), when reported. */
  usage?: { input?: number; output?: number };
}

// ───────────────────────── capabilities ─────────────────────────

export interface Capabilities {
  /** One long-lived process, or one process per turn. */
  process: "persistent" | "per_turn";
  /** What send(…, "now") does while a turn runs. */
  midTurnInput: "steer" | "queue";
  /** Can a session be resumed by id. */
  resume: boolean;
  /** When the first input may be sent. */
  readyAt: "spawn" | "first_event";
  /** How the harness natively reports usage (adapters always emit cumulative totals). */
  usageBasis: "cumulative" | "per_turn" | "per_response";
  subagents: boolean;
  compaction: boolean;
  images: boolean;
  permissionRequests: boolean;
  /** OpenOptions this adapter refuses, with the reason. `open()` throws UnsupportedOptionError. */
  refusedOptions: Partial<Record<keyof OpenOptions, string>>;
}

// ───────────────────────── adapter / session ─────────────────────────

export interface Detection {
  installed: boolean;
  version?: string;
  command?: string;
  reason?: string;
}

export type Listener = (event: HarnessEvent) => void;

export interface Session {
  readonly harness: string;
  /** The harness's own session id ("" until session.started). */
  readonly id: string;
  readonly capabilities: Capabilities;

  send(input: string, when?: DeliverWhen): Promise<Ack>;
  interrupt(): Promise<InterruptAck>;
  close(): Promise<void>;

  /** Subscribe to events. With `replay`, past events are delivered first (synchronously). */
  on(listener: Listener, options?: { replay?: boolean }): () => void;
  /** Every event so far, in order. */
  events(): readonly HarnessEvent[];
  /** Every native line in and out, in order. */
  raw(): readonly RawRecord[];

  state(): SessionState;
  /** Derived view: state, display status, current turn, summaries, usage. */
  view(): import("./state.ts").SessionView;
  /** Resolve when the session is idle (or closed/dead). Returns the last turn outcome, if any. */
  waitForIdle(timeoutMs?: number): Promise<TurnOutcome | undefined>;
}

export interface HarnessAdapter {
  readonly id: string;
  detect(): Promise<Detection>;
  capabilities(version?: string): Capabilities;
  open(options: OpenOptions): Promise<Session>;
}

export class UnsupportedOptionError extends Error {
  readonly option: keyof OpenOptions;
  constructor(harness: string, option: keyof OpenOptions, reason: string) {
    super(`${harness} refuses option "${String(option)}": ${reason}`);
    this.name = "UnsupportedOptionError";
    this.option = option;
  }
}

export class HarnessStartError extends Error {
  constructor(harness: string, message: string) {
    super(`${harness} failed to start: ${message}`);
    this.name = "HarnessStartError";
  }
}
