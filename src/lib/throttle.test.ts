import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { throttle } from "./throttle";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => vi.useRealTimers());

describe("throttle", () => {
  it("runs the first call at once", () => {
    const fn = vi.fn();
    throttle(fn, 1000)();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("runs a burst once more at the end of the interval", () => {
    const fn = vi.fn();
    const throttled = throttle(fn, 1000);
    throttled();
    vi.advanceTimersByTime(100);
    throttled();
    throttled();
    throttled();
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(899);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(5000);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("runs at once again after a quiet interval", () => {
    const fn = vi.fn();
    const throttled = throttle(fn, 1000);
    throttled();
    vi.advanceTimersByTime(1500);
    throttled();
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("limits a steady stream to one run per interval", () => {
    const fn = vi.fn();
    const throttled = throttle(fn, 1000);
    for (let i = 0; i < 100; i++) {
      throttled();
      vi.advanceTimersByTime(100); // 10 s of 10 calls per second
    }
    expect(fn.mock.calls.length).toBeGreaterThanOrEqual(9);
    expect(fn.mock.calls.length).toBeLessThanOrEqual(11);
  });

  it("flushes a pending call", () => {
    const fn = vi.fn();
    const throttled = throttle(fn, 1000);
    throttled();
    throttled();
    throttled.flush();
    expect(fn).toHaveBeenCalledTimes(2);
    throttled.flush(); // nothing pending
    vi.advanceTimersByTime(2000);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("cancels a pending call", () => {
    const fn = vi.fn();
    const throttled = throttle(fn, 1000);
    throttled();
    throttled();
    throttled.cancel();
    vi.advanceTimersByTime(2000);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
