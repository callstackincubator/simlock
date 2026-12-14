/**
 * why: ADR 0109 §4: the newest event a gateway relayed from each worker, which is where its
 * catch-up of that worker's missed events starts when the uplink opens again.
 */
export interface RelayCursor {
  readonly id: string;
  readonly timestamp: number;
}

export interface RelayCursors {
  /** why: never rejects: a failed read answers `undefined`, and the worker is then relayed live only. */
  read(workerId: string): Promise<RelayCursor | undefined>;
  /** why: never throws: the event is already republished, and the next one writes again. */
  record(workerId: string, cursor: RelayCursor): void;
}

export function memoryRelayCursors(
  initial: Readonly<Record<string, RelayCursor>> = {},
): RelayCursors {
  const cursors = new Map<string, RelayCursor>(Object.entries(initial));
  return {
    read: async (workerId) => cursors.get(workerId),
    record: (workerId, cursor) => {
      cursors.set(workerId, cursor);
    },
  };
}
