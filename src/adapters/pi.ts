/**
 * Pi adapter: drives `pi --mode rpc` (https://github.com/earendil-works/pi) as one long-lived process per session.
 *
 * Protocol: JSONL commands on stdin, responses + session events on stdout (docs/rpc.md).
 * Turn boundary: agent_start … agent_settled (Pi's own "will not continue automatically" signal).
 * `send(…, "now")` while busy → native `steer` (applied before Pi's next model call).
 * `send(…, "next")`         → held by the adapter, sent as a new prompt after the turn settles.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { LineSplitter, parseJsonLine } from "../jsonl.ts";
import { BaseSession } from "../session-base.ts";
import {
  type Ack,
  type Capabilities,
  type DeliverWhen,
  type Detection,
  type HarnessAdapter,
  HarnessStartError,
  type InterruptAck,
  type OpenOptions,
  type Session,
  UnsupportedOptionError,
} from "../types.ts";
import { PiProjector } from "./pi-projection.ts";

type Rec = Record<string, unknown>;

export interface PiAdapterOptions {
  /** Executable. Default "pi" (or $HB_PI_BIN). */
  command?: string;
  /** Extra CLI arguments, appended after the ones the adapter sets. */
  args?: string[];
  /** Pi config dir (--agent-dir): settings, auth, models.json. */
  agentDir?: string;
  /** Do not persist the session (--no-session). Resume is then impossible. */
  ephemeral?: boolean;
  /** Extra environment for the child. */
  env?: Record<string, string>;
  /** How long to wait for Pi to answer get_state at startup. Default 30s. */
  startTimeoutMs?: number;
  /** How long close() waits after stdin EOF before SIGTERM. Default 5s. */
  closeGraceMs?: number;
}

export const PI_CAPABILITIES: Capabilities = {
  process: "persistent",
  midTurnInput: "steer",
  resume: true,
  readyAt: "first_event",
  usageBasis: "per_response",
  subagents: false,
  compaction: true,
  images: true,
  permissionRequests: false,
  refusedOptions: {
    mcpServers: "not wired in v0; configure MCP servers in Pi itself (pi mcp …)",
  },
};

interface Pending {
  resolve: (response: Rec) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | undefined;
}

const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);

class PiSession extends BaseSession {
  private child!: ChildProcessWithoutNullStreams;
  private readonly projector = new PiProjector();
  private readonly splitter = new LineSplitter();
  private readonly pending = new Map<string, Pending>();
  private requestSeq = 0;
  private stderrTail = "";
  private inTurn = false;
  private pendingStart: { inputId: string; input: string } | undefined;
  private promptInFlight: Promise<Ack> | undefined;
  private readonly held: { inputId: string; input: string }[] = [];
  private closing = false;
  private exited = false;
  private exitPromise!: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private readonly options: PiAdapterOptions;

  constructor(options: PiAdapterOptions) {
    super("pi", PI_CAPABILITIES);
    this.options = options;
  }

  async start(open: OpenOptions): Promise<void> {
    const command = this.options.command ?? process.env.HB_PI_BIN ?? "pi";
    const args = ["--mode", "rpc"];
    if (this.options.agentDir) args.push("--agent-dir", this.options.agentDir);
    if (this.options.ephemeral) args.push("--no-session");
    if (open.model) args.push("--model", open.model);
    if (open.effort) args.push("--thinking", open.effort);
    if (open.systemPrompt) args.push("--append-system-prompt", open.systemPrompt);
    if (open.resume) args.push("--session", open.resume);
    args.push(...(this.options.args ?? []));

    this.child = spawn(command, args, {
      cwd: open.cwd,
      env: { ...process.env, ...this.options.env, ...open.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.recordRaw("out", { spawn: command, args, cwd: open.cwd });

    this.exitPromise = new Promise((resolve) => {
      this.child.on("exit", (code, signal) => resolve({ code, signal }));
      this.child.on("error", (error) => {
        this.stderrTail += `\n${error.message}`;
        resolve({ code: null, signal: null });
      });
    });
    void this.exitPromise.then(({ code, signal }) => this.onExit(code, signal));

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      for (const line of this.splitter.push(chunk)) this.onLine(line);
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4000);
    });
    this.child.stdin.on("error", () => {
      // EPIPE after the child died: reported through onExit.
    });

    let state: Rec;
    try {
      state = await this.request("get_state", {}, this.options.startTimeoutMs ?? 30_000);
    } catch (error) {
      this.child.kill("SIGKILL");
      const tail = this.stderrTail.trim().split("\n").slice(-5).join("\n");
      throw new HarnessStartError("pi", `${(error as Error).message}${tail ? `\n${tail}` : ""}`);
    }
    if (state.success !== true) {
      this.child.kill("SIGKILL");
      throw new HarnessStartError("pi", String(state.error ?? "get_state failed"));
    }
    const data = (state.data ?? {}) as Rec;
    this.sessionId = typeof data.sessionId === "string" ? data.sessionId : "";
    const model = PiProjector.modelOf(data.model);
    this.projector.model = model;
    if (typeof data.thinkingLevel === "string") this.projector.effort = data.thinkingLevel;
    this.emit({ type: "session.started", ...(model ? { model } : {}) }, { native: state });
  }

  // ───────── protocol ─────────

  private write(command: Rec): void {
    this.recordRaw("out", command);
    if (!this.exited) this.child.stdin.write(`${JSON.stringify(command)}\n`);
  }

  private request(type: string, payload: Rec = {}, timeoutMs = 30_000): Promise<Rec> {
    if (this.exited) return Promise.reject(new Error("pi process has exited"));
    this.requestSeq += 1;
    const id = `hb${this.requestSeq}`;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`pi did not answer "${type}" within ${timeoutMs}ms`));
          }, timeoutMs)
        : undefined;
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, type, ...payload });
    });
  }

  private onLine(line: string): void {
    const parsed = parseJsonLine(line);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.recordRaw("in", line);
      this.emit({ type: "other", nativeType: "unparsed" }, { native: line });
      return;
    }
    const record = parsed as Rec;
    this.recordRaw("in", record);

    if (record.type === "response") {
      const id = typeof record.id === "string" ? record.id : undefined;
      const waiter = id ? this.pending.get(id) : undefined;
      if (waiter && id) {
        this.pending.delete(id);
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.resolve(record);
      }
      return;
    }

    if (record.type === "extension_ui_request") {
      const id = typeof record.id === "string" ? record.id : undefined;
      if (id && DIALOG_METHODS.has(String(record.method))) {
        // No UI on this layer (permissionRequests: false): decline so Pi never blocks.
        this.write({ type: "extension_ui_response", id, cancelled: true });
      }
      this.emit({ type: "other", nativeType: `extension_ui_request:${String(record.method)}` }, { native: record });
      return;
    }

    const projection = this.projector.project(record);
    if (projection.runStarted) this.beginTurn(record);
    for (const body of projection.events) this.emit(body, { native: record });
    if (projection.settled) void this.finishTurn(projection.settled.aborted);
  }

  private beginTurn(native?: unknown): void {
    if (this.inTurn) return;
    this.inTurn = true;
    const start = this.pendingStart;
    this.pendingStart = undefined;
    this.emit(
      { type: "turn.started", ...(start ? { inputId: start.inputId, input: start.input } : {}) },
      native === undefined ? {} : { native },
    );
  }

  private async finishTurn(aborted: boolean): Promise<void> {
    if (!this.inTurn) return;
    // Context usage is only known after the run: ask once, never invent it.
    try {
      const stats = await this.request("get_session_stats", {}, 5_000);
      if (stats.success === true && stats.data && typeof stats.data === "object") {
        const usage = this.projector.applyStats(stats.data as Rec);
        if (usage) this.emit(usage, { native: stats });
      }
    } catch {
      // No stats: leave usage as it was.
    }
    if (!this.inTurn) return;
    const error = this.projector.takeRunError();
    this.inTurn = false;
    this.emit({
      type: "turn.ended",
      outcome: aborted ? { kind: "interrupted" } : error ? { kind: "failed", error } : { kind: "completed" },
    });
    this.drain();
  }

  private drain(): void {
    if (this.inTurn || this.promptInFlight || this.closing || this.exited) return;
    const next = this.held.shift();
    if (next) void this.startPrompt(next.inputId, next.input);
  }

  private startPrompt(inputId: string, input: string): Promise<Ack> {
    this.pendingStart = { inputId, input };
    const attempt = (async (): Promise<Ack> => {
      let response: Rec;
      try {
        response = await this.request("prompt", { message: input }, 60_000);
      } catch (error) {
        this.pendingStart = undefined;
        return { ok: false, code: "closed", reason: (error as Error).message };
      }
      if (response.success !== true) {
        this.pendingStart = undefined;
        const reason = String(response.error ?? "prompt rejected");
        return { ok: false, code: /stream|busy|running/iu.test(reason) ? "busy" : "refused", reason };
      }
      const disposition = (response.data as Rec | undefined)?.disposition;
      if (disposition === "queued") return { ok: true, inputId, delivered: "queued" };
      if (disposition === "handled") {
        this.pendingStart = undefined;
        return { ok: true, inputId, delivered: "now" };
      }
      // "started": make sure the turn is visible as soon as send() resolves
      // (unless agent_start already opened it and consumed pendingStart).
      if (this.pendingStart?.inputId === inputId) this.beginTurn();
      return { ok: true, inputId, delivered: "now" };
    })();
    this.promptInFlight = attempt;
    void attempt.finally(() => {
      if (this.promptInFlight === attempt) this.promptInFlight = undefined;
      // A "handled" prompt starts no run: let anything held go next.
      this.drain();
    });
    return attempt;
  }

  protected override hasPendingWork(): boolean {
    return this.held.length > 0 || this.promptInFlight !== undefined;
  }

  // ───────── public API ─────────

  async send(input: string, when: DeliverWhen = "now"): Promise<Ack> {
    while (this.promptInFlight) await this.promptInFlight.catch(() => undefined);
    if (this.closing || this.exited) return { ok: false, code: "closed", reason: "session is closed" };
    const inputId = this.nextInputId();
    if (!this.inTurn) return this.startPrompt(inputId, input);
    if (when === "next") {
      this.held.push({ inputId, input });
      return { ok: true, inputId, delivered: "queued" };
    }
    let response: Rec;
    try {
      response = await this.request("steer", { message: input });
    } catch (error) {
      return { ok: false, code: "closed", reason: (error as Error).message };
    }
    if (response.success !== true) return { ok: false, code: "refused", reason: String(response.error ?? "steer rejected") };
    return { ok: true, inputId, delivered: "now" };
  }

  async interrupt(): Promise<InterruptAck> {
    if (this.closing || this.exited) return { ok: false, code: "closed", reason: "session is closed" };
    if (!this.inTurn && !this.promptInFlight) return { ok: false, code: "no_active_turn", reason: "nothing is running" };
    try {
      const response = await this.request("abort", {}, 60_000);
      if (response.success !== true) return { ok: false, code: "refused", reason: String(response.error ?? "abort rejected") };
    } catch (error) {
      return { ok: false, code: "closed", reason: (error as Error).message };
    }
    return { ok: true };
  }

  async close(): Promise<void> {
    if (this.closing || this.exited) {
      await this.exitPromise;
      return;
    }
    this.closing = true;
    this.held.length = 0;
    if (this.inTurn) await this.request("abort", {}, 5_000).catch(() => undefined);
    this.child.stdin.end();
    const grace = this.options.closeGraceMs ?? 5_000;
    const exited = await Promise.race([this.exitPromise, sleep(grace).then(() => undefined)]);
    if (!exited) {
      this.child.kill("SIGTERM");
      const termed = await Promise.race([this.exitPromise, sleep(3_000).then(() => undefined)]);
      if (!termed) this.child.kill("SIGKILL");
    }
    await this.exitPromise;
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    for (const line of this.splitter.flush()) this.onLine(line);
    for (const [, waiter] of this.pending) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(new Error(`pi exited (code ${code ?? "null"}${signal ? `, ${signal}` : ""})`));
    }
    this.pending.clear();
    if (!this.sessionId && !this.closing) return; // startup failure: start() reports it
    if (this.inTurn) {
      this.inTurn = false;
      this.emit({ type: "turn.ended", outcome: this.closing ? { kind: "interrupted" } : { kind: "unknown" } });
    }
    this.held.length = 0;
    this.emit(
      this.closing
        ? { type: "session.ended", reason: "closed", exitCode: code, signal }
        : { type: "session.ended", reason: "crashed", exitCode: code, signal },
      this.stderrTail ? { native: { stderr: this.stderrTail.slice(-1000) } } : {},
    );
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createPiAdapter(options: PiAdapterOptions = {}): HarnessAdapter {
  const command = options.command ?? process.env.HB_PI_BIN ?? "pi";
  return {
    id: "pi",
    async detect(): Promise<Detection> {
      const result = spawnSync(command, ["--version"], { encoding: "utf8", timeout: 20_000 });
      if (result.error) return { installed: false, command, reason: result.error.message };
      const version = /\d+\.\d+\.\d+(?:[-+][\w.]+)?/u.exec(`${result.stdout}\n${result.stderr}`)?.[0];
      if (result.status !== 0 && !version) return { installed: false, command, reason: (result.stderr || "").trim() || `exit ${result.status}` };
      return { installed: true, command, ...(version ? { version } : {}) };
    },
    capabilities: () => (options.ephemeral ? { ...PI_CAPABILITIES, resume: false } : PI_CAPABILITIES),
    async open(open: OpenOptions): Promise<Session> {
      for (const key of Object.keys(PI_CAPABILITIES.refusedOptions) as (keyof OpenOptions)[]) {
        const value = open[key];
        if (value !== undefined && !(Array.isArray(value) && value.length === 0)) {
          throw new UnsupportedOptionError("pi", key, PI_CAPABILITIES.refusedOptions[key] ?? "refused");
        }
      }
      if (open.resume && options.ephemeral) throw new UnsupportedOptionError("pi", "resume", "ephemeral sessions cannot be resumed");
      const session = new PiSession(options);
      await session.start(open);
      return session;
    },
  };
}
