import { describe, expect, it } from "vitest";
import { HttpError } from "../../src/worker/lib/http";
import {
  DEFAULT_SETTINGS,
  validateSettingsPatch,
} from "../../src/worker/lib/settings";

describe("settings validation", () => {
  it("accepts a valid partial patch", () => {
    expect(validateSettingsPatch({ proxyEnabled: false, maxConcurrent: 1 })).toEqual({
      proxyEnabled: false,
      maxConcurrent: 1,
    });
  });

  it("rejects invalid ranges and types", () => {
    expect(() => validateSettingsPatch({ maxConcurrent: 0 })).toThrow(HttpError);
    expect(() => validateSettingsPatch({ dailyUserLimit: 1.5 })).toThrow(HttpError);
    expect(() => validateSettingsPatch({ dailyGlobalLimit: -1 })).toThrow(HttpError);
  });

  it("provides safe anti-abuse defaults", () => {
    expect(DEFAULT_SETTINGS.proxyEnabled).toBe(true);
    expect(DEFAULT_SETTINGS.maxConcurrent).toBeGreaterThanOrEqual(1);
    expect(DEFAULT_SETTINGS.dailyGlobalLimit).toBeLessThanOrEqual(100_000);
    expect(DEFAULT_SETTINGS.dailyUserLimit).toBeLessThanOrEqual(
      DEFAULT_SETTINGS.dailyGlobalLimit,
    );
  });
});

