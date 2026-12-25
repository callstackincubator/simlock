/** why: how many of the gateway's own calls to each worker are still open: a worker's view shows one only after its next read, so a decision made on the view alone would miss it. */
export class WorkerCounts {
  readonly #open = new Map<string, number>();

  of(workerId: string): number {
    return this.#open.get(workerId) ?? 0;
  }

  begin(workerId: string): () => void {
    this.#open.set(workerId, this.of(workerId) + 1);
    return () => {
      const left = this.of(workerId) - 1;
      if (left > 0) this.#open.set(workerId, left);
      else this.#open.delete(workerId);
    };
  }

  during<Value>(workerId: string, call: Promise<Value>): Promise<Value> {
    const end = this.begin(workerId);
    void call.then(end, end);
    return call;
  }
}
