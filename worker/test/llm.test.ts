import { describe, expect, it } from "vitest";
import { alertsFor } from "../src/alerts";
import {
  LlmError,
  askWithFallback,
  classifyStatus,
  geminiProvider,
  overallKind,
  type Provider,
} from "../src/llm";

const prompt = { system: "s", user: "u" };
const noSleep = async () => undefined;

function fake(name: string, behaviour: () => Promise<string>): Provider & { calls: number } {
  const p = { name, calls: 0, call: async () => { p.calls++; return behaviour(); } };
  return p;
}

describe("askWithFallback", () => {
  it("moves to the next model when the first hits its daily limit", async () => {
    const a = fake("a", async () => { throw new LlmError("quota", "a", "429"); });
    const b = fake("b", async () => "answer");
    const r = await askWithFallback([a, b], prompt, { sleep: noSleep });
    expect(r.ok && r.text).toBe("answer");
    expect(r.ok && r.provider).toBe("b");
    expect(r.failures.map((f) => f.kind)).toEqual(["quota"]);
  });

  it("retries a busy model once before moving on", async () => {
    let n = 0;
    const a = fake("a", async () => { if (n++ === 0) throw new LlmError("busy", "a", "503"); return "second try"; });
    const r = await askWithFallback([a], prompt, { sleep: noSleep });
    expect(r.ok && r.text).toBe("second try");
    expect(a.calls).toBe(2);
  });

  it("treats an empty answer as a failure and tries the next model", async () => {
    const a = fake("a", async () => { throw new LlmError("empty", "a", "MAX_TOKENS"); });
    const b = fake("b", async () => "ok");
    const r = await askWithFallback([a, b], prompt, { sleep: noSleep });
    expect(r.ok).toBe(true);
  });

  it("times out a model that hangs", async () => {
    const hang: Provider = {
      name: "hang",
      call: (_p, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
    };
    const r = await askWithFallback([hang], prompt, { totalMs: 3000, perAttemptMs: 50, sleep: noSleep });
    expect(r.ok).toBe(false);
    expect(r.failures[0]?.kind).toBe("timeout");
  });

  it("moves on when an answer can't be used", async () => {
    const a = fake("a", async () => "nonsense");
    const b = fake("b", async () => "good");
    const r = await askWithFallback([a, b], { ...prompt, accept: (t) => t === "good" }, { sleep: noSleep });
    expect(r.ok && r.provider).toBe("b");
  });

  it("reports quota when every model hit its limit", async () => {
    const q = (n: string) => fake(n, async () => { throw new LlmError("quota", n, "429"); });
    const r = await askWithFallback([q("a"), q("b")], prompt, { sleep: noSleep });
    expect(r.ok).toBe(false);
    expect(overallKind(r.failures)).toBe("quota");
  });
});

describe("classifyStatus", () => {
  it("maps HTTP codes to kinds", () => {
    expect(classifyStatus(429, "GenerateRequestsPerDayPerProjectPerModel")).toBe("quota");
    expect(classifyStatus(429, "GenerateRequestsPerMinutePerProjectPerModel")).toBe("rate");
    expect(classifyStatus(404)).toBe("gone");
    expect(classifyStatus(503)).toBe("busy");
    expect(classifyStatus(400)).toBe("config");
  });
});

describe("geminiProvider", () => {
  const respond = (status: number, body: unknown) => async () =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("returns the answer text and skips thought parts", async () => {
    const p = geminiProvider("k", "gemini-3.5-flash-lite", respond(200, {
      candidates: [{ content: { parts: [{ text: "thinking...", thought: true }, { text: "Hello!" }] } }],
    }));
    expect(await p.call(prompt, new AbortController().signal)).toBe("Hello!");
  });

  it("turns an empty reply into an 'empty' error instead of sending nothing", async () => {
    const p = geminiProvider("k", "gemini-2.5-flash", respond(200, { candidates: [{ finishReason: "MAX_TOKENS", content: {} }] }));
    await expect(p.call(prompt, new AbortController().signal)).rejects.toMatchObject({ kind: "empty" });
  });

  it("turns a 404 into 'gone'", async () => {
    const p = geminiProvider("k", "gemini-2.5-pro", respond(404, { error: { message: "no longer available" } }));
    await expect(p.call(prompt, new AbortController().signal)).rejects.toMatchObject({ kind: "gone", status: 404 });
  });
});

describe("alertsFor", () => {
  it("stays quiet when a retry fixed a busy error", () => {
    expect(alertsFor([{ provider: "a", kind: "busy", message: "" }], true)).toEqual([]);
  });
  it("alerts on a retired model and on an unanswered question", () => {
    const keys = alertsFor([{ provider: "a", kind: "gone", message: "" }, { provider: "b", kind: "timeout", message: "" }], false).map((a) => a.key);
    expect(keys).toEqual(["gone:a", "unanswered"]);
  });
});

describe("thinking level", () => {
  const answer = () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }));

  it("is sent, and dropped for a model that doesn't take it", async () => {
    const bodies: any[] = [];
    const fake = async (_: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return bodies.length === 1 ? new Response("thinking level is not supported", { status: 400 }) : answer();
    };
    const out = await geminiProvider("k", "m", fake).call({ system: "s", user: "u", thinking: "low" }, new AbortController().signal);
    expect(out).toBe("ok");
    expect(bodies[0].generationConfig.thinkingConfig).toEqual({ thinkingLevel: "low" });
    expect(bodies[1].generationConfig.thinkingConfig).toBeUndefined();
  });
});
