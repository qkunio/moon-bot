/**
 * Pi RPC → harness-bridge events. Pure: one native record in, zero or more events out.
 * The session (pi.ts) owns the process, turn boundaries and the adapter-held queue.
 *
 * Pi vocabulary (docs/json.md):
 *   agent_start … agent_settled   one session-level run   → our Turn
 *   turn_start … turn_end         one assistant response  → (not a Turn for us)
 *   message_update.assistantMessageEvent.{text,thinking,toolcall}_*   streaming deltas
 *   tool_execution_{start,update,end}                                 tool lifecycle
 *   compaction_*, auto_retry_*, queue_update, …
 */
import { classifyError, classifyTool, toolDetail } from "../classify.ts";
import type { ErrorInfo, EventBody, UsageTotals } from "../types.ts";

type Rec = Record<string, unknown>;

function rec(value: unknown): Rec | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : undefined;
}
function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Concatenate the text parts of a Pi tool result `{ content: [{type:"text",text}] }`. */
export function piResultText(result: unknown): string | undefined {
  const content = rec(result)?.content;
  if (!Array.isArray(content)) return undefined;
  const parts = content
    .map((c) => (rec(c)?.type === "text" ? str(rec(c)?.text) : undefined))
    .filter((t): t is string => t !== undefined);
  return parts.length > 0 ? parts.join("") : undefined;
}

export interface PiProjection {
  events: EventBody[];
  /** agent_start: a run began. */
  runStarted?: boolean;
  /** agent_settled: Pi will not continue on its own. */
  settled?: { aborted: boolean };
}

/** Record types we understand but deliberately do not turn into events (kept in raw()). */
const SILENT = new Set([
  "turn_start", "turn_end", "message_start", "agent_end", "queue_update",
  "session_info_changed", "entry_appended", "summarization_retry_attempt_start",
  "summarization_retry_finished", "bash_execution_update",
]);

export class PiProjector {
  /** Index of the current assistant message, for messageId. */
  private assistantIndex = 0;
  private assistantOpen = false;
  /** Error of the last assistant message in this run (stopReason "error"). */
  private runError: ErrorInfo | undefined;
  private totals: Required<Pick<UsageTotals, "input" | "output" | "cacheRead" | "cacheWrite">> = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  model: string | undefined;
  effort: string | undefined;

  /** The failure of the run that just settled, if any (read at agent_settled, then reset). */
  takeRunError(): ErrorInfo | undefined {
    const error = this.runError;
    this.runError = undefined;
    return error;
  }

  project(record: Rec): PiProjection {
    const type = str(record.type) ?? "";
    switch (type) {
      case "agent_start":
        this.runError = undefined;
        return { events: [], runStarted: true };

      case "agent_settled":
        return { events: [], settled: { aborted: record.aborted === true } };

      case "message_update":
        return { events: this.messageUpdate(record) };

      case "message_end":
        return { events: this.messageEnd(record) };

      case "tool_execution_start": {
        const name = str(record.toolName) ?? "unknown";
        const kind = classifyTool(name);
        const detail = toolDetail(kind, record.args);
        return {
          events: [{
            type: "tool.started",
            callId: str(record.toolCallId) ?? "",
            name,
            kind,
            ...(record.args === undefined ? {} : { input: record.args }),
            ...(detail ? { detail } : {}),
          }],
        };
      }

      case "tool_execution_update": {
        const output = piResultText(record.partialResult);
        return output ? { events: [{ type: "tool.progress", callId: str(record.toolCallId) ?? "", output }] } : { events: [] };
      }

      case "tool_execution_end": {
        const result = rec(record.result);
        const structured = rec(result?.structuredContent) ?? rec(result?.details);
        const exitCode = num(structured?.exit_code) ?? num(structured?.exitCode);
        const output = piResultText(record.result);
        const durationMs = num(record.durationMs);
        // Spec rule: a command that ran to completion is ok=true whatever its exit code
        // (Pi marks non-zero exits isError=true); the exit code is reported separately.
        const ok = exitCode !== undefined ? true : record.isError !== true;
        return {
          events: [{
            type: "tool.ended",
            callId: str(record.toolCallId) ?? "",
            ok,
            ...(output === undefined ? {} : { output }),
            ...(exitCode === undefined ? {} : { exitCode }),
            ...(durationMs === undefined ? {} : { durationMs }),
          }],
        };
      }

      case "compaction_start":
        return { events: [{ type: "compaction.started", ...(str(record.reason) ? { reason: str(record.reason) } : {}) }] };

      case "compaction_end": {
        const ok = rec(record.result) !== undefined;
        const reason = record.aborted === true ? "aborted" : str(record.errorMessage);
        return { events: [{ type: "compaction.ended", ok, ...(reason ? { reason } : {}) }] };
      }

      case "auto_retry_start":
        return {
          events: [{
            type: "retry",
            attempt: num(record.attempt) ?? 1,
            ...(num(record.maxAttempts) === undefined ? {} : { maxAttempts: num(record.maxAttempts) }),
            ...(num(record.delayMs) === undefined ? {} : { delayMs: num(record.delayMs) }),
            ...(str(record.errorMessage) ? { reason: str(record.errorMessage) } : {}),
          }],
        };

      case "auto_retry_end": {
        if (record.success === true) return { events: [] };
        const message = str(record.finalError) ?? "retries exhausted";
        return { events: [{ type: "error", class: classifyError(message), message }] };
      }

      case "summarization_retry_scheduled":
        return {
          events: [{
            type: "retry",
            attempt: num(record.attempt) ?? 1,
            ...(num(record.maxAttempts) === undefined ? {} : { maxAttempts: num(record.maxAttempts) }),
            ...(num(record.delayMs) === undefined ? {} : { delayMs: num(record.delayMs) }),
            reason: `compaction: ${str(record.errorMessage) ?? "retry"}`,
          }],
        };

      case "thinking_level_changed": {
        const level = str(record.level);
        if (!level || level === this.effort) return { events: [] };
        this.effort = level;
        return { events: [{ type: "config.changed", effort: level }] };
      }

      case "extension_error": {
        const message = `extension ${str(record.extensionPath) ?? "?"}: ${str(record.error) ?? "error"}`;
        return { events: [{ type: "error", class: "unknown", message }] };
      }

      default:
        if (SILENT.has(type)) return { events: [] };
        return { events: [{ type: "other", nativeType: type || "unknown" }] };
    }
  }

  private messageUpdate(record: Rec): EventBody[] {
    const update = rec(record.assistantMessageEvent);
    if (!update) return [];
    if (!this.assistantOpen) {
      this.assistantOpen = true;
      this.assistantIndex += 1;
    }
    switch (update.type) {
      case "text_delta": {
        const text = str(update.delta);
        return text ? [{ type: "message", text, messageId: `m${this.assistantIndex}` }] : [];
      }
      case "thinking_delta": {
        const text = str(update.delta);
        return text ? [{ type: "reasoning", text }] : [];
      }
      default:
        return [];
    }
  }

  private messageEnd(record: Rec): EventBody[] {
    const message = rec(record.message);
    if (message?.role !== "assistant") return [];
    this.assistantOpen = false;
    const events: EventBody[] = [];
    const usage = rec(message.usage);
    if (usage) {
      this.totals.input += num(usage.input) ?? 0;
      this.totals.output += num(usage.output) ?? 0;
      this.totals.cacheRead += num(usage.cacheRead) ?? 0;
      this.totals.cacheWrite += num(usage.cacheWrite) ?? 0;
      events.push({ type: "usage", ...this.totals });
    }
    const provider = str(message.provider);
    const modelId = str(message.model);
    const model = provider && modelId ? `${provider}/${modelId}` : modelId;
    if (model && model !== this.model) {
      const first = this.model === undefined;
      this.model = model;
      if (!first) events.push({ type: "config.changed", model });
    }
    if (message.stopReason === "error") {
      const text = str(message.errorMessage) ?? "provider error";
      const error: ErrorInfo = { class: classifyError(text), message: text };
      this.runError = error;
      events.push({ type: "error", ...error });
    }
    return events;
  }

  /** Authoritative totals from get_session_stats (replace the running sum). */
  applyStats(data: Rec): EventBody | undefined {
    const tokens = rec(data.tokens);
    const context = rec(data.contextUsage);
    const usage: UsageTotals = {};
    if (tokens) {
      for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
        const value = num(tokens[key]);
        if (value !== undefined) {
          usage[key] = value;
          this.totals[key] = value;
        }
      }
    }
    const used = num(context?.tokens);
    const max = num(context?.contextWindow);
    if (used !== undefined) usage.contextUsed = used;
    if (max !== undefined) usage.contextMax = max;
    return Object.keys(usage).length > 0 ? { type: "usage", ...usage } : undefined;
  }

  /** Model string from a get_state model object. */
  static modelOf(model: unknown): string | undefined {
    const m = rec(model);
    if (!m) return undefined;
    const provider = str(m.provider);
    const id = str(m.id);
    return provider && id ? `${provider}/${id}` : id;
  }
}
