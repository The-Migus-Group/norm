import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseRetryAfterSeconds,
  startMagicLinkCooldown,
} from "./cooldown.js";

describe("magic-link resend cooldown", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("parses positive Retry-After values and rejects invalid values", () => {
    expect(parseRetryAfterSeconds("60")).toBe(60);
    expect(parseRetryAfterSeconds(" 3 ")).toBe(3);
    expect(parseRetryAfterSeconds("-1")).toBeNull();
    expect(parseRetryAfterSeconds("later")).toBeNull();
    expect(parseRetryAfterSeconds(null)).toBeNull();
  });

  it("ticks once per second and completes after the countdown", () => {
    vi.useFakeTimers();
    const ticks: number[] = [];
    let completed = false;
    const stop = startMagicLinkCooldown(
      3,
      (remaining) => ticks.push(remaining),
      () => { completed = true; },
    );

    vi.advanceTimersByTime(3_000);

    expect(ticks).toEqual([3, 2, 1]);
    expect(completed).toBe(true);
    stop();
  });
});
