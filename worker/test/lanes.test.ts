import { describe, expect, it } from "vitest";
import { laneLimit, laneModels, laneSummary, pickLane } from "../src/lanes";
import { quotaDay } from "../src/store";

const env = { GEMINI_API_KEY: "g" };

describe("pickLane", () => {
  it("sends news and current-events questions to the big models", () => {
    expect(pickLane("what's the latest on oil?")).toBe("news");
    expect(pickLane("who won the election")).toBe("news");
  });
  it("sends everything else to the small one", () => {
    expect(pickLane("what is an API?")).toBe("chat");
    expect(pickLane("compare index funds and ETFs")).toBe("chat");
  });
});

describe("models", () => {
  it("uses the newest Gemini models in order", () => {
    expect(laneModels(env, "news")).toEqual(["gemini-4-hydrogen", "gemini-helium", "gemini-3.8-flash"]);
    expect(laneModels(env, "brief")).toEqual(laneModels(env, "news"));
    expect(laneSummary(env, "chat")).toBe("gemini-3.5-flash-lite");
  });
  it("keeps two requests a model for the brief", () => {
    expect(laneLimit(env, "news")).toBe(18);
    expect(laneLimit(env, "brief")).toBe(20);
    expect(laneLimit(env, "chat")).toBe(Infinity);
  });
  it("counts calls by Google's day, which turns at midnight Pacific", () => {
    expect(quotaDay(new Date("2026-12-29T07:59:00Z"))).toBe("2026-12-28");
    expect(quotaDay(new Date("2026-12-29T08:01:00Z"))).toBe("2026-12-29");
  });
});
