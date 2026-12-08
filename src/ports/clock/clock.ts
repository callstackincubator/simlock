export interface TimerHandle {
  readonly _timerHandle?: never;
}

// why: Node runs a timer whose delay is over 2^31-1 ms after 1 ms; the fake does too, so a caller that forgets the cap fails here as it would live.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export interface Clock {
  now(): number;
  setTimer(delayMs: number, callback: () => void): TimerHandle;
  cancel(handle: TimerHandle): void;
}

// why: runs `callback` once the clock reaches `at`, however far off; a timer takes at most 2^31-1 ms, so a far deadline is waited for in steps. Returns what cancels it.
export function setTimerAt(clock: Clock, at: number, callback: () => void): () => void {
  let handle: TimerHandle;
  let cancelled = false;
  const arm = (): void => {
    handle = clock.setTimer(Math.min(Math.max(0, at - clock.now()), MAX_TIMER_DELAY_MS), () => {
      if (cancelled) return;
      if (clock.now() < at) arm();
      else callback();
    });
  };
  arm();
  return () => {
    cancelled = true;
    clock.cancel(handle);
  };
}

export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }

  setTimer(delayMs: number, callback: () => void): TimerHandle {
    return setTimeout(callback, delayMs) as unknown as TimerHandle;
  }

  cancel(handle: TimerHandle): void {
    clearTimeout(handle as unknown as NodeJS.Timeout);
  }
}

interface ScheduledTimer {
  readonly deadline: number;
  readonly id: number;
  readonly callback: () => void;
}

export class FakeClock implements Clock {
  #now: number;
  #nextTimerId = 0;
  readonly #timers = new Map<number, ScheduledTimer>();

  constructor(initialNow = 0) {
    this.#now = initialNow;
  }

  now(): number {
    return this.#now;
  }

  get pendingTimerCount(): number {
    return this.#timers.size;
  }

  setTimer(delayMs: number, callback: () => void): TimerHandle {
    const id = this.#nextTimerId;
    this.#nextTimerId += 1;
    this.#timers.set(id, {
      deadline: this.#now + (delayMs > MAX_TIMER_DELAY_MS ? 1 : Math.max(0, delayMs)),
      id,
      callback,
    });

    return { id } as TimerHandle & { readonly id: number };
  }

  cancel(handle: TimerHandle): void {
    const timer = handle as TimerHandle & { readonly id: number };
    this.#timers.delete(timer.id);
  }

  advance(milliseconds: number): void {
    const target = this.#now + milliseconds;
    let nextTimer = this.#nextTimerDueBy(target);

    while (nextTimer !== undefined) {
      this.#timers.delete(nextTimer.id);
      this.#now = nextTimer.deadline;
      nextTimer.callback();
      nextTimer = this.#nextTimerDueBy(target);
    }

    this.#now = target;
  }

  #nextTimerDueBy(target: number): ScheduledTimer | undefined {
    let selected: ScheduledTimer | undefined;

    for (const timer of this.#timers.values()) {
      if (
        timer.deadline <= target &&
        (selected === undefined ||
          timer.deadline < selected.deadline ||
          (timer.deadline === selected.deadline && timer.id < selected.id))
      ) {
        selected = timer;
      }
    }

    return selected;
  }
}
