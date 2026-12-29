import { describe, expect, it } from "vitest";
import { membershipAction } from "../src/access";
import { needsSearch } from "../src/search";
import { buildPrompt, errorLine, isStale, mentionsBot, splitMessage, stripMention } from "../src/text";

describe("splitMessage", () => {
  it("keeps short text whole", () => {
    expect(splitMessage("hello")).toEqual(["hello"]);
  });
  it("splits long text under the limit, at a break", () => {
    const text = ("word ".repeat(300) + "\n\n").repeat(5);
    const parts = splitMessage(text, 1000);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(1000);
    expect(parts.join(" ").replace(/\s+/g, " ").trim()).toBe(text.replace(/\s+/g, " ").trim());
  });
  it("hard-cuts text with no spaces", () => {
    const parts = splitMessage("x".repeat(2500), 1000);
    expect(parts.map((p) => p.length)).toEqual([1000, 1000, 500]);
  });
});

describe("mentions", () => {
  it("finds the mention in any case and strips it", () => {
    expect(mentionsBot("hey @AskGem_Bot what's up", "askgem_bot")).toBe(true);
    expect(stripMention("hey @AskGem_Bot what's up", "askgem_bot")).toBe("hey what's up");
  });
  it("ignores text without the mention", () => {
    expect(mentionsBot("hey everyone", "askgem_bot")).toBe(false);
  });
});

describe("isStale", () => {
  it("skips messages older than 10 minutes", () => {
    const now = Date.UTC(2026, 11, 28, 13, 0, 0);
    expect(isStale(now / 1000 - 601, now)).toBe(true);
    expect(isStale(now / 1000 - 30, now)).toBe(false);
  });
});

describe("needsSearch", () => {
  it.each(["What's the latest news on Nvidia?", "who won the match yesterday", "STI price today", "weather forecast"])(
    "searches for %s",
    (q) => expect(needsSearch(q)).toBe(true),
  );
  it.each(["explain recursion", "write a haiku about cats", "what is an API gateway"])("doesn't search for %s", (q) =>
    expect(needsSearch(q)).toBe(false),
  );
});

describe("errorLine", () => {
  it("gives a plain reason for each kind", () => {
    expect(errorLine("quota")).toMatch(/limit/);
    expect(errorLine("timeout")).toMatch(/too long/);
    expect(errorLine("gone")).toMatch(/owner/);
  });
});

describe("buildPrompt", () => {
  it("includes history, search results and today's date", () => {
    const p = buildPrompt("q?", ["User: a", "Assistant: b"], [{ title: "T", url: "https://x.y", content: "C" }], new Date("2026-12-28T05:00:00Z"));
    expect(p.system).toContain("28 December 2026");
    expect(p.user).toContain("User: a");
    expect(p.user).toContain("https://x.y");
    expect(p.user).toContain("User: q?");
  });
});

describe("membershipAction", () => {
  it("approves your groups and leaves other people's", () => {
    expect(membershipAction("group", "left", "member", 1, 1)).toBe("approve");
    expect(membershipAction("supergroup", "kicked", "administrator", 2, 1)).toBe("leave");
  });
  it("ignores promotions and private chats, and forgets removed groups", () => {
    expect(membershipAction("group", "member", "administrator", 2, 1)).toBe("none");
    expect(membershipAction("private", "left", "member", 2, 1)).toBe("none");
    expect(membershipAction("group", "member", "kicked", 2, 1)).toBe("forget");
  });
});
