/**
 * Single-flight request coalescer (thundering-herd protection).
 * When N concurrent requests miss cache for the exact same canonical key,
 * only the first caller (leader) executes the upstream provider call;
 * followers await the shared promise and are explicitly flagged as `coalesced: true`.
 */
export class SingleFlight<T> {
  private readonly inflight = new Map<string, Promise<T>>();

  public async run(key: string, fn: () => Promise<T>): Promise<{ value: T; coalesced: boolean }> {
    const existing = this.inflight.get(key);
    if (existing) {
      const value = await existing;
      return { value, coalesced: true };
    }

    const promise = fn().finally(() => {
      this.inflight.delete(key);
    });
    this.inflight.set(key, promise);

    const value = await promise;
    return { value, coalesced: false };
  }

  public activeCount(): number {
    return this.inflight.size;
  }
}
