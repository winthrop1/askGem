import { describe, expect, it } from "vitest";
import { laneSummary, parseCaps, parseSpecs, pickLane, providersForLane } from "../src/lanes";

describe("pickLane", () => {
  it.each([
    "compare index funds and ETFs",
    "what are the pros and cons of a robo-advisor?",
    "explain why the Fed raised rates",
    "how does MEPS settle payments",
    "should I learn AWS or Azure first",
    "what's the difference between a VPN and a proxy",
    "summarise this https://example.com/article",
    "what is it? and why?",
  ])("sends %s to heavy", (q) => expect(pickLane(q)).toBe("heavy"));

  it.each(["hi!", "what is an API?", "translate thank you to Japanese", "tell me a joke"])("sends %s to light", (q) =>
    expect(pickLane(q)).toBe("light"),
  );

  it("sends long questions to heavy", () => {
    expect(pickLane("word ".repeat(30))).toBe("heavy");
  });
});

describe("parsing", () => {
  it("reads lane lists and drops unknown kinds", () => {
    expect(parseSpecs("gemini:a, groq:openai/b ,foo:c,workers-ai:@cf/x")).toEqual([
      { kind: "gemini", model: "a" },
      { kind: "groq", model: "openai/b" },
      { kind: "workers-ai", model: "@cf/x" },
    ]);
  });
  it("reads caps", () => {
    expect(parseCaps("gemini-3.8-flash=15, x=3")).toEqual({ "gemini-3.8-flash": 15, x: 3 });
  });
});

describe("providersForLane", () => {
  const ai = { run: async () => ({ response: "x" }) };
  const env = {
    GEMINI_API_KEY: "g",
    GROQ_API_KEY: "q",
    AI: ai,
    HEAVY_MODELS: "groq:openai/gpt-oss-120b,gemini:gemini-3.8-flash,workers-ai:@cf/openai/gpt-oss-120b",
    BRIEF_MODELS: "gemini:gemini-3.8-flash,groq:openai/gpt-oss-120b",
    MODEL_DAILY_CAPS: "gemini-3.8-flash=15",
  };

  it("keeps the lane's order", () => {
    expect(providersForLane(env, "heavy").map((p) => p.name)).toEqual([
      "groq:openai/gpt-oss-120b",
      "gemini-3.8-flash",
      "workers-ai:@cf/openai/gpt-oss-120b",
    ]);
  });

  it("skips a capped model for questions but not for the brief", () => {
    const calls = { "gemini-3.8-flash": 15 };
    expect(providersForLane(env, "heavy", calls).map((p) => p.name)).not.toContain("gemini-3.8-flash");
    expect(providersForLane(env, "brief", calls).map((p) => p.name)[0]).toBe("gemini-3.8-flash");
  });

  it("skips providers with no key or binding", () => {
    const bare = { GEMINI_API_KEY: "g", HEAVY_MODELS: env.HEAVY_MODELS };
    expect(providersForLane(bare, "heavy").map((p) => p.name)).toEqual(["gemini-3.8-flash"]);
  });

  it("uses the built-in lists when none are set", () => {
    expect(laneSummary({ GEMINI_API_KEY: "g" }, "light")).toBe(
      "gemini-3.5-flash-lite → workers-ai:@cf/qwen/qwen3-30b-a3b-fp8",
    );
  });
});
