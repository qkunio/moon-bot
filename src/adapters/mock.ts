/**
 * Mock harness: a scripted, in-process agent. No binary, no login, no network.
 * Use it to build and test the layer above (schedulers, dashboards) before wiring real harnesses.
 */
import { classifyTool, toolDetail } from "../classify.ts";
import { BaseSession } from "../session-base.ts";
import {
  type Ack,
  type Capabilities,
  type DeliverWhen,
  type Detection,
  type ErrorClass,
  type HarnessAdapter,
  type InterruptAck,
  type OpenOptions,
  type Session,
  UnsupportedOptionError,
} from "../types.ts";

export type MockStep =
  | { think: string }
  | { say: string }
  | { tool: string; input?: unknown; output?: string; ok?: boolean; exitCode?: number; durationMs?: number }
  | { fail: ErrorClass; message: string }
  | { retry: string; attempt?: number }
  | { compact: true }
  | { crash: number }
  | { wait: number };

export interface MockAdapterOptions {
  id?: string;
  /** Steps for one input. `turn` counts from 0. Default: echo the input. */
  script?: (input: string, turn: number) => MockStep[];
  /** Delay between steps (ms). Default 5. */
  stepDelayMs?: number;
  /** Delay before session.started (ms). Default 0. */
  startDelayMs?: number;
  /** Tokens reported per step (input, output). Default 100 / 20. */
  tokensPerStep?: { input: number; output: number };
  /** Override capabilities (e.g. midTurnInput: "queue" to simulate a harness that cannot steer). */
  capabilities?: Partial<Capabilities>;
}

const MOCK_CAPABILITIES: Capabilities = {
  process: "persistent",
  midTurnInput: "steer",
  resume: true,
  readyAt: "first_event",
  usageBasis: "cumulative",
  subagents: false,
  compaction: true,
  images: false,
  permissionRequests: false,
  refusedOptions: {},
};

let mockSessionCounter = 0;

class MockSession extends BaseSession {
  private readonly options: Required<Omit<MockAdapterOptions, "capabilities" | "id">>;
  private turnIndex = 0;
  private running = false;
  private interruptRequested = false;
  private steps: MockStep[] = [];
  private readonly held: { inputId: string; input: string }[] = [];
  private closed = false;
  private totals = { input: 0, output: 0 };
  private callSeq = 0;
  private msgSeq = 0;

  constructor(id: string, caps: Capabilities, options: Required<Omit<MockAdapterOptions, "capabilities" | "id">>, resume?: string) {
    super(id, caps);
    this.options = options;
    mockSessionCounter += 1;
    this.sessionId = resume ?? `mock-${mockSessionCounter}`;
  }

  async start(model?: string): Promise<void> {
    await sleep(this.options.startDelayMs);
    this.recordRaw("in", { type: "ready" });
    this.emit({ type: "session.started", ...(model ? { model } : {}) }, { native: { type: "ready" } });
  }

  protected override hasPendingWork(): boolean {
    return this.held.length > 0;
  }

  async send(input: string, when: DeliverWhen = "now"): Promise<Ack> {
    if (this.closed) return { ok: false, code: "closed", reason: "session is closed" };
    const inputId = this.nextInputId();
    this.recordRaw("out", { type: "send", inputId, input, when });
    if (!this.running) {
      void this.runTurn(inputId, input);
      return { ok: true, inputId, delivered: "now" };
    }
    if (when === "now" && this.capabilities.midTurnInput === "steer") {
      this.steps.push(...this.options.script(input, this.turnIndex));
      return { ok: true, inputId, delivered: "now" };
    }
    this.held.push({ inputId, input });
    return { ok: true, inputId, delivered: "queued" };
  }

  async interrupt(): Promise<InterruptAck> {
    if (this.closed) return { ok: false, code: "closed", reason: "session is closed" };
    if (!this.running) return { ok: false, code: "no_active_turn", reason: "nothing is running" };
    this.recordRaw("out", { type: "interrupt" });
    this.interruptRequested = true;
    return { ok: true };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.interruptRequested = true;
    this.held.length = 0;
    this.recordRaw("out", { type: "close" });
    // Let a running turn observe the interrupt first.
    while (this.running) await sleep(1);
    this.emit({ type: "session.ended", reason: "closed", exitCode: 0 });
  }

  private usage(): void {
    this.totals.input += this.options.tokensPerStep.input;
    this.totals.output += this.options.tokensPerStep.output;
    this.emit({ type: "usage", input: this.totals.input, output: this.totals.output, contextUsed: this.totals.input, contextMax: 200_000 });
  }

  private async runTurn(inputId: string, input: string): Promise<void> {
    this.running = true;
    this.interruptRequested = false;
    this.steps = [...this.options.script(input, this.turnIndex)];
    this.turnIndex += 1;
    this.emit({ type: "turn.started", inputId, input }, { native: { type: "turn_start", input } });
    let ended = false;
    while (this.steps.length > 0 && !ended) {
      await sleep(this.options.stepDelayMs);
      if (this.interruptRequested) {
        this.emit({ type: "turn.ended", outcome: { kind: "interrupted" } });
        ended = true;
        break;
      }
      const step = this.steps.shift() as MockStep;
      this.recordRaw("in", step);
      if ("think" in step) {
        this.emit({ type: "reasoning", text: step.think }, { native: step });
      } else if ("say" in step) {
        this.msgSeq += 1;
        this.emit({ type: "message", text: step.say, messageId: `msg_${this.msgSeq}` }, { native: step });
        this.usage();
      } else if ("tool" in step) {
        this.callSeq += 1;
        const callId = `call_${this.callSeq}`;
        const kind = classifyTool(step.tool);
        const detail = toolDetail(kind, step.input);
        this.emit({ type: "tool.started", callId, name: step.tool, kind, input: step.input, ...(detail ? { detail } : {}) }, { native: step });
        await sleep(step.durationMs ?? this.options.stepDelayMs);
        if (this.interruptRequested) continue; // the call is left open → orphaned
        this.emit({
          type: "tool.ended",
          callId,
          ok: step.ok ?? true,
          ...(step.output === undefined ? {} : { output: step.output }),
          ...(step.exitCode === undefined ? {} : { exitCode: step.exitCode }),
          durationMs: step.durationMs ?? this.options.stepDelayMs,
        }, { native: step });
      } else if ("fail" in step) {
        this.emit({ type: "error", class: step.fail, message: step.message }, { native: step });
        this.emit({ type: "turn.ended", outcome: { kind: "failed", error: { class: step.fail, message: step.message } } });
        ended = true;
      } else if ("retry" in step) {
        this.emit({ type: "retry", attempt: step.attempt ?? 1, reason: step.retry }, { native: step });
      } else if ("compact" in step) {
        this.emit({ type: "compaction.started", reason: "threshold" }, { native: step });
        await sleep(this.options.stepDelayMs);
        this.emit({ type: "compaction.ended", ok: true }, { native: step });
      } else if ("crash" in step) {
        this.closed = true;
        this.running = false;
        this.held.length = 0;
        this.emit({ type: "session.ended", reason: "crashed", exitCode: step.crash }, { native: step });
        return;
      } else if ("wait" in step) {
        await sleep(step.wait);
      }
    }
    if (!ended) {
      if (this.interruptRequested) this.emit({ type: "turn.ended", outcome: { kind: "interrupted" } });
      else this.emit({ type: "turn.ended", outcome: { kind: "completed" } });
    }
    this.running = false;
    const next = this.held.shift();
    if (next && !this.closed) void this.runTurn(next.inputId, next.input);
  }
}

function sleep(ms: number): Promise<void> {
  return ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));
}

export function createMockAdapter(options: MockAdapterOptions = {}): HarnessAdapter {
  const id = options.id ?? "mock";
  const caps: Capabilities = { ...MOCK_CAPABILITIES, ...options.capabilities };
  const resolved = {
    script: options.script ?? ((input: string) => [{ say: `echo: ${input}` }]),
    stepDelayMs: options.stepDelayMs ?? 5,
    startDelayMs: options.startDelayMs ?? 0,
    tokensPerStep: options.tokensPerStep ?? { input: 100, output: 20 },
  };
  return {
    id,
    async detect(): Promise<Detection> {
      return { installed: true, version: "0.0.0-mock", command: "(in-process)" };
    },
    capabilities: () => caps,
    async open(open: OpenOptions): Promise<Session> {
      for (const key of Object.keys(caps.refusedOptions) as (keyof OpenOptions)[]) {
        if (open[key] !== undefined) throw new UnsupportedOptionError(id, key, caps.refusedOptions[key] ?? "refused");
      }
      const session = new MockSession(id, caps, resolved, open.resume);
      await session.start(open.model);
      return session;
    },
  };
}
