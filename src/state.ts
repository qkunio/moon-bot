/**
 * State is a fold over events. Nothing here talks to a harness:
 * feed it any event stream (live, replayed, or from another process) and get the same view.
 */
import { cap, toolLabel } from "./classify.ts";
import type {
  DisplayStatus,
  ErrorInfo,
  HarnessEvent,
  SessionState,
  ToolCallState,
  ToolKind,
  TurnOutcome,
  TurnSummary,
  UsageTotals,
} from "./types.ts";

export interface ToolCallView {
  callId: string;
  name: string;
  kind: ToolKind;
  detail?: string;
  state: ToolCallState;
  startedAt: number;
  endedAt?: number;
  exitCode?: number;
}

export interface TurnView {
  inputId?: string;
  input?: string;
  startedAt: number;
  actions: Partial<Record<ToolKind, number>>;
  toolCalls: number;
  problems: number;
  /** Text per assistant message id, in order. */
  messages: { id: string; text: string }[];
  usageAtStart: UsageTotals;
}

export interface SessionView {
  sessionId: string;
  state: SessionState;
  /** Raft-style display status: offline · idle · thinking · working · error */
  status: DisplayStatus;
  /** One human line, e.g. "Running: npm test". */
  detail: string;
  model?: string;
  effort?: string;
  /** Current turn, while busy. */
  turn?: TurnView;
  /** Tool calls of the current turn (or the last one), by callId. */
  tools: Record<string, ToolCallView>;
  /** One per finished turn. */
  summaries: TurnSummary[];
  lastOutcome?: TurnOutcome;
  lastError?: ErrorInfo;
  usage: UsageTotals;
  lastEventAt?: number;
  eventCount: number;
}

export function initialView(): SessionView {
  return {
    sessionId: "",
    state: "starting",
    status: "offline",
    detail: "Starting…",
    tools: {},
    summaries: [],
    usage: {},
    eventCount: 0,
  };
}

const LAST_TEXT_MAX = 500;

function sub(a?: number, b?: number): number | undefined {
  return a === undefined ? undefined : a - (b ?? 0);
}

function closeTurn(view: SessionView, outcome: TurnOutcome, at: number): SessionView {
  const turn = view.turn;
  const tools: Record<string, ToolCallView> = {};
  let orphaned = 0;
  for (const [id, tool] of Object.entries(view.tools)) {
    if (tool.state === "running") {
      orphaned++;
      tools[id] = { ...tool, state: "orphaned", endedAt: at };
    } else {
      tools[id] = tool;
    }
  }
  if (turn === undefined) return { ...view, tools, lastOutcome: outcome };
  const lastMessage = [...turn.messages].reverse().find((m) => m.text.trim().length > 0);
  const usage = view.usage.input !== undefined || view.usage.output !== undefined
    ? { input: sub(view.usage.input, turn.usageAtStart.input), output: sub(view.usage.output, turn.usageAtStart.output) }
    : undefined;
  const summary: TurnSummary = {
    ...(turn.inputId === undefined ? {} : { inputId: turn.inputId }),
    ...(turn.input === undefined ? {} : { input: turn.input }),
    outcome: outcome.kind,
    ...(outcome.kind === "failed" ? { error: outcome.error } : {}),
    startedAt: turn.startedAt,
    endedAt: at,
    actions: turn.actions,
    toolCalls: turn.toolCalls,
    problems: turn.problems,
    orphaned,
    ...(lastMessage ? { lastText: cap(lastMessage.text.trim(), LAST_TEXT_MAX) } : {}),
    ...(usage ? { usage } : {}),
  };
  const { turn: _closed, ...rest } = view;
  return { ...rest, tools, summaries: [...view.summaries, summary], lastOutcome: outcome };
}

function outcomeDisplay(outcome: TurnOutcome): { status: DisplayStatus; detail: string } {
  switch (outcome.kind) {
    case "completed": return { status: "idle", detail: "Idle" };
    case "interrupted": return { status: "idle", detail: "Idle (interrupted)" };
    case "failed": return { status: "error", detail: `Failed (${outcome.error.class}): ${cap(outcome.error.message, 160)}` };
    case "unknown": return { status: "error", detail: "Turn ended without a result" };
  }
}

/** Fold one event into the view. Pure: returns a new view. */
export function reduce(previous: SessionView, event: HarnessEvent): SessionView {
  const view: SessionView = {
    ...previous,
    sessionId: event.sessionId || previous.sessionId,
    lastEventAt: event.at,
    eventCount: previous.eventCount + 1,
  };
  // Only the main agent drives the display; subagent events stay in the stream.
  if (event.agentPath.length > 0) return view;

  switch (event.type) {
    case "session.started":
      return { ...view, state: "idle", status: "idle", detail: "Idle", ...(event.model ? { model: event.model } : {}) };

    case "session.ended": {
      const closed = view.turn ? closeTurn(view, { kind: "unknown" }, event.at) : view;
      return event.reason === "closed"
        ? { ...closed, state: "closed", status: "offline", detail: "Stopped" }
        : {
            ...closed,
            state: "dead",
            status: "error",
            detail: `Crashed (exit code ${event.exitCode ?? "unknown"}${event.signal ? `, ${event.signal}` : ""})`,
            lastError: { class: "crashed", message: `process exited with code ${event.exitCode ?? "unknown"}` },
          };
    }

    case "turn.started": {
      const base = view.turn ? closeTurn(view, { kind: "unknown" }, event.at) : view;
      return {
        ...base,
        state: "busy",
        status: "working",
        detail: "Message received",
        tools: {},
        turn: {
          ...(event.inputId === undefined ? {} : { inputId: event.inputId }),
          ...(event.input === undefined ? {} : { input: event.input }),
          startedAt: event.at,
          actions: {},
          toolCalls: 0,
          problems: 0,
          messages: [],
          usageAtStart: { ...base.usage },
        },
      };
    }

    case "turn.ended": {
      const closed = closeTurn(view, event.outcome, event.at);
      const display = outcomeDisplay(event.outcome);
      return {
        ...closed,
        state: closed.state === "busy" || closed.state === "starting" ? "idle" : closed.state,
        ...display,
        ...(event.outcome.kind === "failed" ? { lastError: event.outcome.error } : {}),
      };
    }

    case "reasoning":
      return { ...view, status: "thinking", detail: "Thinking" };

    case "message": {
      if (!view.turn) return { ...view, status: view.state === "busy" ? "working" : view.status };
      const id = event.messageId ?? "_";
      const messages = [...view.turn.messages];
      const last = messages[messages.length - 1];
      if (last && last.id === id) messages[messages.length - 1] = { id, text: last.text + event.text };
      else messages.push({ id, text: event.text });
      return { ...view, status: "working", detail: "Responding", turn: { ...view.turn, messages } };
    }

    case "tool.started": {
      const tool: ToolCallView = {
        callId: event.callId,
        name: event.name,
        kind: event.kind,
        ...(event.detail === undefined ? {} : { detail: event.detail }),
        state: "running",
        startedAt: event.at,
      };
      const turn = view.turn
        ? {
            ...view.turn,
            toolCalls: view.turn.toolCalls + 1,
            actions: { ...view.turn.actions, [event.kind]: (view.turn.actions[event.kind] ?? 0) + 1 },
            // A new message id after a tool keeps "last text" honest.
            messages: [...view.turn.messages, { id: `after:${event.callId}`, text: "" }],
          }
        : undefined;
      return {
        ...view,
        status: "working",
        detail: toolLabel(event.kind, event.name, event.detail),
        tools: { ...view.tools, [event.callId]: tool },
        ...(turn ? { turn } : {}),
      };
    }

    case "tool.ended": {
      const existing = view.tools[event.callId];
      const failed = event.ok === false;
      const tool: ToolCallView = existing
        ? {
            ...existing,
            state: failed ? "failed" : "succeeded",
            endedAt: event.at,
            ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
          }
        : {
            callId: event.callId,
            name: "unknown",
            kind: "other",
            state: failed ? "failed" : "succeeded",
            startedAt: event.at,
            endedAt: event.at,
          };
      const turn = view.turn && failed ? { ...view.turn, problems: view.turn.problems + 1 } : view.turn;
      return {
        ...view,
        status: "working",
        detail: failed ? "Tool failed" : "Tool finished",
        tools: { ...view.tools, [event.callId]: tool },
        ...(turn ? { turn } : {}),
      };
    }

    case "usage": {
      const { type: _t, seq: _s, at: _a, sessionId: _i, agentPath: _p, turnId: _u, native: _n, ...totals } = event;
      const usage: UsageTotals = { ...view.usage };
      for (const [key, value] of Object.entries(totals) as [keyof UsageTotals, number | undefined][]) {
        if (typeof value === "number") usage[key] = value;
      }
      return { ...view, usage };
    }

    case "error":
      return {
        ...view,
        lastError: { class: event.class, message: event.message },
        status: "error",
        detail: `Error (${event.class}): ${cap(event.message, 160)}`,
      };

    case "compaction.started":
      return { ...view, status: "working", detail: "Compacting context" };
    case "compaction.ended":
      return { ...view, status: event.ok ? "working" : "error", detail: event.ok ? "Context compacted" : `Compaction failed${event.reason ? `: ${event.reason}` : ""}` };
    case "retry":
      return { ...view, status: "working", detail: `Retrying (attempt ${event.attempt}${event.maxAttempts ? `/${event.maxAttempts}` : ""})` };
    case "tool.progress":
      return view;
    case "subagent.started":
      return { ...view, detail: `Subagent ${event.agentId} started` };
    case "subagent.ended":
      return view;
    case "permission.requested":
      return { ...view, status: "working", detail: `Waiting for approval: ${event.title}` };
    case "config.changed":
      return { ...view, ...(event.model ? { model: event.model } : {}), ...(event.effort ? { effort: event.effort } : {}) };
    case "other":
      return view;
  }
}

/** Fold a whole stream. */
export function foldEvents(events: readonly HarnessEvent[]): SessionView {
  return events.reduce(reduce, initialView());
}

/** One line for a dashboard: "🔧 working · Running: npm test". */
export function statusLine(view: SessionView): string {
  const icon: Record<DisplayStatus, string> = { offline: "⚪", idle: "🟢", thinking: "💭", working: "🔧", error: "🔴" };
  return `${icon[view.status]} ${view.status.padEnd(8)} · ${view.detail}`;
}

/** One line per finished turn: "✅ completed · 48s · 3 run_command, 3 edit_file · "Done!"". */
export function summaryLine(summary: TurnSummary): string {
  const icon: Record<TurnSummary["outcome"], string> = { completed: "✅", interrupted: "⏹", failed: "❌", unknown: "❔" };
  const seconds = Math.max(0, Math.round((summary.endedAt - summary.startedAt) / 100) / 10);
  const actions = Object.entries(summary.actions).map(([k, n]) => `${n} ${k}`).join(", ") || "no tools";
  const text = summary.lastText ? ` · "${cap(summary.lastText.replace(/\s+/gu, " "), 80)}"` : "";
  const err = summary.error ? ` · ${summary.error.class}` : "";
  return `${icon[summary.outcome]} ${summary.outcome} · ${seconds}s · ${actions}${err}${text}`;
}
