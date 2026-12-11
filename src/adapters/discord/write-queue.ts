import { RateLimitError } from "../../ports/discord-port.ts";

export { RateLimitError };

export interface QueueProgress {
  /** Tasks not yet finished, including the one running or waiting to retry. */
  pending: number;
  /** Unix time in milliseconds of the current task's retry, or null when not rate limited. */
  retryingAt: number | null;
}

// The callback settles the caller's typed result once the untyped queue has removed the job.
type Job = (lane: Lane) => Promise<() => void>;

interface Lane {
  jobs: Job[];
  running: boolean;
  retryingAt: number | null;
}

/** Serial write queue per key (Server). Retries short 429s; a long one rejects unless the caller waits it out. */
export class WriteQueue {
  /** Bounds how long one rate-limited write can hold back the rest of its Server's queue. */
  private static readonly DEFAULT_MAX_ATTEMPTS = 5;

  /** A caller holds the Server lock while the queue sleeps, so longer waits go back to it. */
  public static readonly MAX_WAIT_MS = 10_000;

  private readonly lanes = new Map<string, Lane>();
  private readonly maxAttempts: number;

  public constructor(opts: { maxAttempts?: number } = {}) {
    this.maxAttempts = opts.maxAttempts ?? WriteQueue.DEFAULT_MAX_ATTEMPTS;
  }

  /** `waitOut` also sleeps through long limits, for a write that follows a delete and cannot be replayed. */
  public enqueue<T>(key: string, task: () => Promise<T>, waitOut = false): Promise<T> {
    let lane = this.lanes.get(key);
    if (!lane) {
      lane = { jobs: [], running: false, retryingAt: null };
      this.lanes.set(key, lane);
    }
    const l = lane;
    const promise = new Promise<T>((resolve, reject) => {
      l.jobs.push(async (activeLane) => {
        try {
          const result = await this.attempt(activeLane, task, waitOut);
          return () => resolve(result);
        } catch (error) {
          return () => reject(error);
        }
      });
    });
    if (!l.running) void this.drain(l);
    return promise;
  }

  public progress(key: string): QueueProgress {
    const lane = this.lanes.get(key);
    return { pending: lane?.jobs.length ?? 0, retryingAt: lane?.retryingAt ?? null };
  }

  private async drain(lane: Lane): Promise<void> {
    lane.running = true;
    for (let job = lane.jobs[0]; job; job = lane.jobs[0]) {
      const running: Promise<() => void> = job(lane);
      const settle = await running;
      lane.jobs.shift();
      settle();
    }
    lane.running = false;
  }

  private async attempt<T>(lane: Lane, task: () => Promise<T>, waitOut: boolean): Promise<T> {
    for (let n = 1; ; n++) {
      try {
        return await task();
      } catch (e) {
        if (
          !(e instanceof RateLimitError) ||
          (!waitOut && e.retryAfterMs > WriteQueue.MAX_WAIT_MS) ||
          n >= this.maxAttempts
        )
          throw e;
        lane.retryingAt = Date.now() + e.retryAfterMs;
        await new Promise<void>((resolve) => setTimeout(resolve, e.retryAfterMs));
        lane.retryingAt = null;
      }
    }
  }
}
