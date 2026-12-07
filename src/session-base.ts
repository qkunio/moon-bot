/**
 * Shared plumbing for adapters: sequence numbers, listeners, raw log, derived view, waitForIdle.
 * An adapter extends BaseSession and implements send / interrupt / close.
 */
import { initialView, reduce, type SessionView } from "./state.ts";
import type {
  Ack,
  Capabilities,
  DeliverWhen,
  EventBody,
  HarnessEvent,
  InterruptAck,
  Listener,
  RawRecord,
  Session,
  SessionState,
  TurnOutcome,
} from "./types.ts";

export interface EmitExtra {
  native?: unknown;
  agentPath?: string[];
  turnId?: string;
}

export abstract class BaseSession implements Session {
  readonly harness: string;
  readonly capabilities: Capabilities;
  protected sessionId = "";
  private seq = 0;
  private rawSeq = 0;
  private readonly log: HarnessEvent[] = [];
  private readonly rawLog: RawRecord[] = [];
  private readonly listeners = new Set<Listener>();
  private current: SessionView = initialView();
  private idleWaiters: (() => void)[] = [];
  private inputSeq = 0;
  protected now: () => number = () => Date.now();

  constructor(harness: string, capabilities: Capabilities) {
    this.harness = harness;
    this.capabilities = capabilities;
  }

  get id(): string {
    return this.sessionId;
  }

  abstract send(input: string, when?: DeliverWhen): Promise<Ack>;
  abstract interrupt(): Promise<InterruptAck>;
  abstract close(): Promise<void>;

  protected nextInputId(): string {
    this.inputSeq += 1;
    return `in_${this.inputSeq}`;
  }

  protected emit(body: EventBody, extra: EmitExtra = {}): HarnessEvent {
    this.seq += 1;
    const event = {
      ...body,
      seq: this.seq,
      at: this.now(),
      sessionId: this.sessionId,
      agentPath: extra.agentPath ?? [],
      ...(extra.turnId === undefined ? {} : { turnId: extra.turnId }),
      ...(extra.native === undefined ? {} : { native: extra.native }),
    } as HarnessEvent;
    this.log.push(event);
    this.current = reduce(this.current, event);
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // A throwing listener must never break the session or other listeners.
      }
    }
    if (this.current.state !== "busy" && this.current.state !== "starting") this.flushIdle();
    return event;
  }

  protected recordRaw(direction: "in" | "out", data: unknown): void {
    this.rawSeq += 1;
    this.rawLog.push({ seq: this.rawSeq, at: this.now(), direction, data });
  }

  private flushIdle(): void {
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  on(listener: Listener, options: { replay?: boolean } = {}): () => void {
    if (options.replay) {
      for (const event of this.log) {
        try {
          listener(event);
        } catch {
          // ignore
        }
      }
    }
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  events(): readonly HarnessEvent[] {
    return this.log;
  }

  raw(): readonly RawRecord[] {
    return this.rawLog;
  }

  state(): SessionState {
    return this.current.state;
  }

  view(): SessionView {
    return this.current;
  }

  waitForIdle(timeoutMs?: number): Promise<TurnOutcome | undefined> {
    const done = (): TurnOutcome | undefined => this.current.lastOutcome;
    const s = this.current.state;
    if (s !== "busy" && s !== "starting" && !this.hasPendingWork()) return Promise.resolve(done());
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const check = (): void => {
        if (this.hasPendingWork() && this.current.state === "idle") {
          this.idleWaiters.push(check);
          return;
        }
        if (timer) clearTimeout(timer);
        resolve(done());
      };
      this.idleWaiters.push(check);
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.idleWaiters = this.idleWaiters.filter((w) => w !== check);
          reject(new Error(`timed out after ${timeoutMs}ms waiting for ${this.harness} to become idle`));
        }, timeoutMs);
      }
    });
  }

  /** Adapters with held ("next") inputs return true while some are still waiting to start. */
  protected hasPendingWork(): boolean {
    return false;
  }
}

/** Send one input and wait for that turn (and anything queued behind it) to finish. */
export async function run(
  session: Session,
  input: string,
  options: { timeoutMs?: number } = {},
): Promise<{ ack: Ack; outcome: TurnOutcome | undefined; text: string | undefined }> {
  const ack = await session.send(input, "now");
  if (!ack.ok) return { ack, outcome: undefined, text: undefined };
  const outcome = await session.waitForIdle(options.timeoutMs);
  const last = session.view().summaries.at(-1);
  return { ack, outcome, text: last?.lastText };
}
