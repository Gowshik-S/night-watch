import { HttpError } from "./http.js";

/** Answered when a capped resource (uploads, password hashing) is full. */
export class BusyError extends HttpError {
  constructor() {
    super(503, "server_busy");
    this.name = "BusyError";
  }
}

/**
 * A semaphore that never queues: `tryAcquire` takes a slot or says no at once, so a flood can't
 * pile up waiting work. Each slot is released by the function `tryAcquire` returned, at most once.
 */
export class TrySemaphore {
  private active = 0;

  constructor(readonly max: number) {}

  get inUse(): number {
    return this.active;
  }

  /** A release function when a slot was free, or undefined when all are taken. */
  tryAcquire(): (() => void) | undefined {
    if (this.active >= this.max) return undefined;
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
    };
  }

  /** Runs `task` in a slot, or throws BusyError (503) when every slot is taken. */
  async run<T>(task: () => Promise<T>): Promise<T> {
    const release = this.tryAcquire();
    if (release === undefined) throw new BusyError();
    try {
      return await task();
    } finally {
      release();
    }
  }
}
