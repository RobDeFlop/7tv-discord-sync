import { afterEach, describe, expect, jest, test } from "bun:test";
import { RateLimitError, WriteQueue } from "./write-queue.ts";

describe("WriteQueue", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  test("runs one Server's tasks in order, one at a time", async () => {
    const queue = new WriteQueue();
    const log: string[] = [];
    const release = Promise.withResolvers<void>();
    const first = queue.enqueue("s", {}, async () => {
      log.push("start a");
      await release.promise;
      log.push("end a");
      return "a";
    });
    const second = queue.enqueue("s", {}, async () => {
      log.push("start b", "end b");
      return "b";
    });
    expect(log).toEqual(["start a"]);
    release.resolve();
    expect(await Promise.all([first, second])).toEqual(["a", "b"]);
    expect(log).toEqual(["start a", "end a", "start b", "end b"]);
  });

  test("retries a 429 after the retry-after delay, in the background", async () => {
    jest.useFakeTimers();
    const start = Date.now();
    const queue = new WriteQueue();
    let calls = 0;
    const result = queue.enqueue("s", {}, async () => {
      if (++calls === 1) throw new RateLimitError(5_000);
      return "ok";
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(calls).toBe(1);
    expect(queue.progress("s")).toEqual({ pending: 1, retryingAt: start + 5_000 });
    jest.advanceTimersByTime(4_999);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(calls).toBe(1);
    jest.advanceTimersByTime(1);
    expect(await result).toBe("ok");
    expect(queue.progress("s")).toEqual({ pending: 0, retryingAt: null });
  });

  test("a rate-limited Server does not block another Server", async () => {
    jest.useFakeTimers();
    const queue = new WriteQueue();
    let calls = 0;
    const first = queue.enqueue("a", {}, async () => {
      if (++calls === 1) throw new RateLimitError(10_000);
      return "retried";
    });
    expect(await queue.enqueue("b", {}, async () => "done")).toBe("done");
    expect(queue.progress("a").pending).toBe(1);
    expect(queue.progress("b").pending).toBe(0);
    jest.advanceTimersByTime(10_000);
    expect(await first).toBe("retried");
  });

  test("hands a long rate limit back instead of sleeping on it", async () => {
    const queue = new WriteQueue();
    const limited = new RateLimitError(10_001);
    let calls = 0;
    await expect(
      queue.enqueue("s", {}, async () => {
        calls++;
        throw limited;
      }),
    ).rejects.toBe(limited);
    expect(calls).toBe(1);
    expect(queue.progress("s")).toEqual({ pending: 0, retryingAt: null });
  });

  test("waits out a long rate limit when the caller asks", async () => {
    jest.useFakeTimers();
    const queue = new WriteQueue();
    let calls = 0;
    const result = queue.enqueue("s", { waitOutRateLimit: true }, async () => {
      if (++calls === 1) throw new RateLimitError(3_600_000);
      return "retried";
    });
    await Promise.resolve();
    jest.advanceTimersByTime(3_600_000);
    expect(await result).toBe("retried");
  });

  test("waiting out long limits still respects the attempt limit", async () => {
    jest.useFakeTimers();
    const queue = new WriteQueue({ maxAttempts: 2 });
    const limited = new RateLimitError(10_001);
    let calls = 0;
    const result = queue.enqueue("s", { waitOutRateLimit: true }, async () => {
      calls++;
      throw limited;
    });
    await Promise.resolve();
    jest.advanceTimersByTime(limited.retryAfterMs);
    await expect(result).rejects.toBe(limited);
    expect(calls).toBe(2);
  });

  test("gives up after max attempts and moves on to the next task", async () => {
    jest.useFakeTimers();
    const queue = new WriteQueue({ maxAttempts: 2 });
    let calls = 0;
    const failing = queue.enqueue("s", {}, async () => {
      calls++;
      throw new RateLimitError(100);
    });
    const rejection = failing.catch((error: unknown) => error);
    const next = queue.enqueue("s", {}, async () => "next");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(queue.progress("s").retryingAt).not.toBeNull();
    jest.advanceTimersByTime(100);
    expect(await rejection).toBeInstanceOf(RateLimitError);
    expect(calls).toBe(2);
    expect(await next).toBe("next");
  });

  test("other errors reject immediately without retry", async () => {
    const queue = new WriteQueue();
    let calls = 0;
    await expect(
      queue.enqueue("s", {}, async () => {
        calls++;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(calls).toBe(1);
  });
});
