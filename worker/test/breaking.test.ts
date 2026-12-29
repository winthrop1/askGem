import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findCandidates, isConfirmed, parseEvents } from "../src/breaking";
import { GROUP, OWNER, cron, rss, textsTo, world, type World } from "./harness";

const EVERY_15 = "*/15 * * * *";
const STRIKE_CNA = "US strikes naval shipyard in Cuba";
const STRIKE_BBC = "Cuba says US strikes hit Havana shipyard";

let w: World;
let scores: { impact: number; relevance: number; novelty: number };

/** A model that treats every headline about Cuba as one event. */
function scorer(user: string): string {
  const ids = [...user.matchAll(/^(\d+)\. \[[^\]]+\] .*Cuba/gm)].map((m) => Number(m[1]));
  return JSON.stringify({
    events: ids.length
      ? [{ id: ids[0], same: ids.slice(1), ...scores, headline: "US strikes Cuba", summary: "Jets hit Havana.", why: "Market risk." }]
      : [],
  });
}

beforeEach(() => {
  w = world({ BRIEF_CHAT_ID: String(GROUP) });
  w.reply = scorer;
  w.feeds = {
    CNA: rss([{ title: STRIKE_CNA, link: "https://news.example/cna/cuba" }]),
    "BBC World": rss([{ title: STRIKE_BBC, link: "https://news.example/bbc/cuba" }]),
  };
  scores = { impact: 4, relevance: 3, novelty: 2 };
});
afterEach(() => vi.unstubAllGlobals());

const alerts = () => textsTo(w, GROUP);

describe("breaking news", () => {
  it("sends a story scoring 9 that two outlets report, once", async () => {
    await cron(w, EVERY_15);
    await cron(w, EVERY_15);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toContain("🚨 <b>US strikes Cuba</b>");
    expect(alerts()[0]).toContain("Score 9/10");
    expect(w.gemini.map((g) => g.model)).toEqual(["gemini-4-hydrogen"]);
  });

  it("holds back a story scoring 8", async () => {
    scores = { impact: 3, relevance: 3, novelty: 2 };
    await cron(w, EVERY_15);
    expect(alerts()).toHaveLength(0);
  });

  it("waits for a second outlet", async () => {
    delete w.feeds["BBC World"];
    await cron(w, EVERY_15);
    expect(w.gemini).toHaveLength(0);
    w.feeds["BBC World"] = rss([{ title: STRIKE_BBC, link: "https://news.example/bbc/cuba" }]);
    await cron(w, EVERY_15);
    expect(alerts()).toHaveLength(1);
  });

  it("ignores old news", async () => {
    w.feeds = {
      CNA: rss([{ title: STRIKE_CNA, link: "https://news.example/a", ageMin: 8 * 60 }]),
      "BBC World": rss([{ title: STRIKE_BBC, link: "https://news.example/b", ageMin: 8 * 60 }]),
    };
    await cron(w, EVERY_15);
    expect(w.gemini).toHaveLength(0);
  });

  it("uses the small model when the big ones run out", async () => {
    for (const m of ["gemini-4-hydrogen", "gemini-helium", "gemini-3.8-flash"]) w.geminiStatus[m] = 404;
    await cron(w, EVERY_15);
    expect(w.gemini.at(-1)?.model).toBe("gemini-3.5-flash-lite");
    expect(alerts()).toHaveLength(1);
  });

  it("tries again if Telegram didn't take the alert", async () => {
    w.telegramDown = true;
    await cron(w, EVERY_15);
    w.telegramDown = false;
    await cron(w, EVERY_15);
    expect(alerts()).toHaveLength(1);
  });

  it("sends a sharp price move once", async () => {
    w.feeds = {};
    w.quotes["^STI"] = { close: [100, 96], timestamp: [0, Math.floor(Date.now() / 1000)] };
    await cron(w, EVERY_15);
    await cron(w, EVERY_15);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toContain("STI down 4.0%");
    expect(textsTo(w, OWNER)).toEqual([]);
  });
});

describe("rules", () => {
  const story = (title: string, source: string, link: string) => ({ title, source, link, summary: "", published: Date.now() });

  it("counts BBC World and BBC Business as one outlet", () => {
    const found = findCandidates([story(STRIKE_CNA, "BBC World", "a"), story(STRIKE_BBC, "BBC Business", "b")], {});
    expect(found).toEqual([]);
  });

  it("doesn't believe a match that shares no words, and needs two outlets or an official one", () => {
    const candidates = [
      { ...story("Fed cuts rates", "CNA", "a"), id: 0, matches: 0 },
      { ...story("Oil jumps", "BBC World", "b"), id: 1, matches: 0 },
    ];
    const [event] = parseEvents('{"events":[{"id":0,"same":[1],"impact":9,"relevance":4,"novelty":2}]}', candidates)!;
    expect(event?.score).toBe(10);
    expect(isConfirmed(event!)).toBe(false);
    expect(isConfirmed({ ...event!, stories: [{ ...candidates[0]!, source: "Federal Reserve" }] })).toBe(true);
  });
});
