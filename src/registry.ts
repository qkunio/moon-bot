import { createMockAdapter } from "./adapters/mock.ts";
import { createPiAdapter } from "./adapters/pi.ts";
import type { Detection, HarnessAdapter } from "./types.ts";

/** A small registry: look adapters up by id, swap harnesses by changing one string. */
export class HarnessRegistry {
  private readonly adapters = new Map<string, HarnessAdapter>();

  constructor(adapters: Iterable<HarnessAdapter> = []) {
    for (const adapter of adapters) this.register(adapter);
  }

  register(adapter: HarnessAdapter): this {
    if (this.adapters.has(adapter.id)) throw new Error(`duplicate harness id: ${adapter.id}`);
    this.adapters.set(adapter.id, adapter);
    return this;
  }

  get(id: string): HarnessAdapter | undefined {
    return this.adapters.get(id);
  }

  require(id: string): HarnessAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new Error(`unknown harness: ${id} (known: ${[...this.adapters.keys()].join(", ")})`);
    return adapter;
  }

  list(): HarnessAdapter[] {
    return [...this.adapters.values()];
  }

  /** Detect every registered harness. */
  async detectAll(): Promise<Record<string, Detection>> {
    const entries = await Promise.all(this.list().map(async (a) => [a.id, await a.detect()] as const));
    return Object.fromEntries(entries);
  }
}

/** Built-in adapters with default options. */
export function defaultRegistry(): HarnessRegistry {
  return new HarnessRegistry([createMockAdapter(), createPiAdapter()]);
}
