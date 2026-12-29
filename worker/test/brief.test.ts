import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dropLeftOut,
  articleText,
  buildScoringPrompt,
  dropOld,
  fallbackBrief,
  groupStories,
  parseFeed,
  parseScores,
  sanitizeTelegramHtml,
  selectStories,
  splitBrief,
  type Cluster,
} from "../src/brief";
import type { Env } from "../src/env";
import worker from "../src/index";
import { fakeArticle, fakeAtom, fakeNewsdata, fakeRss } from "./fixtures";

describe("parseFeed", () => {
  it("reads RSS items with CDATA, links and dates", () => {
    const stories = parseFeed(fakeRss("CNA", 3), "CNA");
    expect(stories).toHaveLength(3);
    expect(stories[0]?.title).toBe("Fed holds rates steady as inflation cools");
    expect(stories[0]?.link).toBe("https://news.example/cna/0");
    expect(stories[0]?.summary).not.toContain("<");
    expect(typeof stories[0]?.published).toBe("number");
  });
  it("reads Atom entries and decodes entities", () => {
    const stories = parseFeed(fakeAtom("Fed", 2), "Federal Reserve");
    expect(stories[0]?.link).toBe("https://fed.example/0");
    expect(stories[0]?.summary).toBe("Statement on policy & rates.");
  });
  it("keeps only each feed's newest 25 stories", () => {
    expect(parseFeed(fakeRss("X", 60), "X")).toHaveLength(25);
  });
  it("returns nothing for a broken feed", () => {
    expect(parseFeed("<html>not a feed</html>", "X")).toEqual([]);
  });
});

describe("grouping", () => {
  const s = (title: string, source: string, link = `https://x/${source}`) => ({
    title,
    summary: "",
    link,
    source,
    published: Date.now(),
  });
  it("merges reports of the same event and counts outlets", () => {
    const clusters = groupStories([
      s("Fed holds interest rates steady as inflation cools", "BBC"),
      s("Federal Reserve holds interest rates steady, inflation cools", "CNA"),
      s("Oil prices jump after Gulf supply cut", "BT"),
    ]);
    expect(clusters).toHaveLength(2);
    expect(clusters[0]?.sources).toEqual(["BBC", "CNA"]);
    expect(clusters[0]?.hint).toBe(2);
  });
  it("gives official sources a higher hint", () => {
    expect(groupStories([s("Monetary policy statement issued today", "Federal Reserve")])[0]?.hint).toBe(3);
  });
  it("never keeps scam stories", () => {
    const kept = dropLeftOut([s("Police warn of new phone scam targeting seniors", "A"), s("MAS keeps policy unchanged", "B"), s("Scammers stole $1m", "C")]);
    expect(kept.map((x) => x.title)).toEqual(["MAS keeps policy unchanged"]);
  });
  it("drops stories older than 36 hours but keeps undated ones", () => {
    const now = Date.now();
    const kept = dropOld(
      [
        { ...s("old", "A"), published: now - 40 * 3600_000 },
        { ...s("new", "B"), published: now - 3600_000 },
        { ...s("undated", "C"), published: null },
      ],
      now,
    );
    expect(kept.map((x) => x.title)).toEqual(["new", "undated"]);
  });
});

describe("scoring and selecting", () => {
  const clusters: Cluster[] = Array.from({ length: 12 }, (_, i) => ({
    id: i,
    title: `Story ${i}`,
    summary: "",
    links: [["S", `https://s/${i}`]],
    sources: ["S"],
    hint: 1,
    newest: null,
  }));
  it("tells the scorer to drop scams", () => {
    expect(buildScoringPrompt("p", clusters).user).toMatch(/Scam warnings and scam cases always score 1/);
  });
  it("reads JSON inside code fences and ignores bad rows", () => {
    const scores = parseScores('```json\n[{"id":1,"score":5,"desk":"Markets","why":"rates"},{"id":"x"},{"id":2,"score":4,"desk":"Nope"}]\n```');
    expect(scores.get(1)).toEqual({ score: 5, desk: "Markets", why: "rates" });
    expect(scores.get(2)?.desk).toBe("World");
  });
  it("picks a top five, then up to three per desk", () => {
    const scores = new Map(clusters.map((c) => [c.id, { score: c.id < 3 ? 2 : 4, desk: "World" as const, why: "" }]));
    const { top, byDesk } = selectStories(clusters, scores);
    expect(top).toHaveLength(5);
    expect(top.every((c) => c.score >= 3)).toBe(true);
    expect(byDesk.World).toHaveLength(3);
  });
});

describe("reading and writing", () => {
  it("takes the article's paragraphs, not its menus or scripts", () => {
    const text = articleText(fakeArticle());
    expect(text.startsWith("Paragraph 0: the central bank")).toBe(true);
    expect(text.length).toBeLessThanOrEqual(2500);
    expect(text).not.toContain("var a");
  });
  it("keeps only safe tags and our own links", () => {
    const out = sanitizeTelegramHtml(
      '<b>Top</b> <a href="https://ok.example/1">ok</a> <a href="https://evil.example">bad</a> <script>x</script> & <i>open',
      new Set(["https://ok.example/1"]),
    );
    expect(out).toBe('<b>Top</b> <a href="https://ok.example/1">ok</a> bad &lt;script&gt;x&lt;/script&gt; &amp; <i>open</i>');
  });
  it("splits a long brief at paragraph breaks", () => {
    const parts = splitBrief(Array.from({ length: 30 }, (_, i) => `Paragraph ${i} ${"x".repeat(300)}`).join("\n\n"));
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(4000);
  });
  it("falls back to linked headlines", () => {
    const out = fallbackBrief(
      [{ id: 0, title: "A & B", summary: "", links: [["S", "https://s/0"]], sources: ["S"], hint: 2, newest: null }],
      "Tuesday",
    );
    expect(out).toContain('<a href="https://s/0">A &amp; B</a>');
  });
});

// ---------------------------------------------------------------------------
// The two morning runs, end to end, with every outside service faked.
// ---------------------------------------------------------------------------

class FakeKV {
  data = new Map<string, string>();
  async get(key: string, type?: string) {
    const v = this.data.get(key);
    if (v === undefined) return null;
    return type === "json" ? JSON.parse(v) : v;
  }
  async put(key: string, value: string) {
    this.data.set(key, value);
  }
}

const OWNER = 111;
const GROUP = -1001;
let kv: FakeKV;
let sent: { method: string; body: Record<string, unknown> }[];
let geminiCalls: { model: string; text: string }[];
let geminiDown: boolean;
let feedsDown: Set<string>;

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

const WRITTEN = (link: string) =>
  `<b>Top of the day</b>\nRates and oil lead today.\n\n1. The Fed held rates. Why it matters to you: loan costs stay put. <a href="${link}">Source</a>\n\n` +
  `<b>Explainer</b>\nA rate hold means <a href="https://made-up.example">nothing changes</a>.`;

beforeEach(() => {
  kv = new FakeKV();
  sent = [];
  geminiCalls = [];
  geminiDown = false;
  feedsDown = new Set();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.telegram.org/")) {
      const method = url.split("/").pop() ?? "";
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      sent.push({ method, body });
      if (method === "getMe") return json({ ok: true, result: { id: 999, is_bot: true, first_name: "askGem", username: "askgem_bot" } });
      return json({ ok: true, result: { message_id: 1, date: 0, chat: { id: body.chat_id, type: "group" } } });
    }
    if (url.startsWith("https://generativelanguage.googleapis.com/")) {
      const model = decodeURIComponent(url.split("/models/")[1]?.split(":")[0] ?? "");
      const prompt = JSON.parse(String(init?.body)).contents[0].parts[0].text as string;
      if (geminiDown) return json({ error: {} }, 503);
      geminiCalls.push({ model, text: prompt });
      if (prompt.includes("rate the stories")) {
        // Score the first ten stories in the prompt.
        const ids = [...prompt.matchAll(/^(\d+)\. /gm)].slice(0, 10).map((m) => Number(m[1]));
        return json({ candidates: [{ content: { parts: [{ text: JSON.stringify(ids.map((id, i) => ({ id, score: 5 - (i % 3), desk: i % 2 ? "Singapore" : "World", why: "Affects rates." }))) }] } }] });
      }
      const link = prompt.match(/link \([^)]+\): (\S+)/)?.[1] ?? "";
      return json({ candidates: [{ content: { parts: [{ text: WRITTEN(link) }] } }] });
    }
    if (url.startsWith("https://query1.finance.yahoo.com/")) {
      return json({ chart: { result: [{ indicators: { quote: [{ close: [100, 101] }] } }] } });
    }
    if (url.startsWith("https://api.coingecko.com/")) return json({ bitcoin: { usd: 90000, usd_24h_change: 1 } });
    if (url.startsWith("https://newsdata.io/")) return json(fakeNewsdata(10));
    if (url.startsWith("https://news.example/") || url.startsWith("https://wire.example/")) {
      return new Response(fakeArticle(), { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    for (const host of ["channelnewsasia", "businesstimes", "bbci", "federalreserve"]) {
      if (url.includes(host)) {
        if (feedsDown.has(host)) return new Response("gone", { status: 404 });
        return new Response(host === "federalreserve" ? fakeAtom("Fed", 10) : fakeRss(host, 40), { headers: { "content-type": "application/rss+xml" } });
      }
    }
    throw new Error(`unexpected fetch ${url}`);
  });
});

afterEach(() => vi.unstubAllGlobals());

function env(extra: Partial<Env> = {}): Env {
  return {
    ASKGEM_KV: kv as unknown as KVNamespace,
    TELEGRAM_BOT_TOKEN: "123:abc",
    WEBHOOK_SECRET: "s",
    OWNER_ID: String(OWNER),
    GEMINI_API_KEY: "g",
    NEWSDATA_API_KEY: "n",
    BRIEF_CHAT_ID: String(GROUP),
    BRIEF_TOKEN: "t",
    BRIEF_MODELS: "gemini:gemini-3.8-flash",
    ...extra,
  };
}

async function cron(cronExpr: string, e = env()) {
  const waits: Promise<unknown>[] = [];
  await worker.scheduled(
    { cron: cronExpr, scheduledTime: Date.now(), noRetry: () => undefined } as unknown as ScheduledController,
    e,
    { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: () => undefined } as unknown as ExecutionContext,
  );
  await Promise.all(waits);
}

const posts = (chat: number) =>
  sent.filter((s) => s.method === "sendMessage" && s.body.chat_id == chat).map((s) => s.body);

describe("daily brief runs", () => {
  it("collects at 7:55, then writes and posts at 8:00 with the brief model", async () => {
    await cron("55 23 * * *");
    const saved = JSON.parse(kv.data.get("brief:clusters") ?? "{}");
    expect(saved.clusters.length).toBeGreaterThan(5);
    expect(posts(GROUP)).toHaveLength(0);

    await cron("0 0 * * *");
    expect(geminiCalls.map((c) => c.model)).toEqual(["gemini-3.8-flash", "gemini-3.8-flash"]);
    const msgs = posts(GROUP);
    expect(msgs).toHaveLength(1);
    const text = String(msgs[0]?.text);
    expect(text.startsWith("<b>Daily brief, ")).toBe(true);
    expect(text).toContain("Why it matters to you");
    expect(text).toContain('<a href="https://');
    expect(text).not.toContain("made-up.example"); // a link the model invented is removed
    expect(msgs[0]?.parse_mode).toBe("HTML");
    // The writer saw real article text, not only headlines.
    expect(geminiCalls[1]?.text).toContain("Paragraph 0: the central bank");
    // Scam stories never reach the scorer.
    expect(geminiCalls[0]?.text.split("--- Stories ---")[1]).not.toMatch(/scam/i);
  });

  it("sends each day's brief only once", async () => {
    await cron("0 0 * * *");
    await cron("0 0 * * *");
    expect(posts(GROUP)).toHaveLength(1);
  });

  it("posts headlines and tells the owner when no model answers", async () => {
    geminiDown = true;
    await cron("0 0 * * *");
    expect(String(posts(GROUP)[0]?.text)).toContain("most-covered headlines");
    expect(posts(OWNER).some((m) => String(m.text).includes("headlines only"))).toBe(true);
  });

  it("tells the owner when a news feed returns nothing", async () => {
    feedsDown.add("businesstimes");
    await cron("0 0 * * *");
    expect(posts(OWNER).some((m) => String(m.text).includes("Business Times"))).toBe(true);
  });

  it("uses the profile saved in KV", async () => {
    kv.data.set("brief:profile", "I follow Visa and MAS closely.");
    await cron("0 0 * * *");
    expect(geminiCalls[0]?.text).toContain("I follow Visa and MAS closely.");
  });

  it("posts to your private chat when no brief chat is set", async () => {
    await cron("0 0 * * *", env({ BRIEF_CHAT_ID: undefined }));
    expect(posts(OWNER)[0]?.text).toMatch(/^<b>Daily brief/);
  });

  it("/brief resends the latest brief", async () => {
    await cron("0 0 * * *");
    sent = [];
    const update = {
      update_id: 1,
      message: {
        message_id: 5,
        date: Math.floor(Date.now() / 1000),
        chat: { id: GROUP, type: "supergroup", title: "Us" },
        from: { id: 222, is_bot: false, first_name: "Friend" },
        text: "/brief",
        entities: [{ type: "bot_command", offset: 0, length: 6 }],
      },
    };
    const waits: Promise<unknown>[] = [];
    await worker.fetch(
      new Request("https://w.example/telegram/s", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": "s", "content-type": "application/json" },
        body: JSON.stringify(update),
      }),
      env(),
      { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: () => undefined } as unknown as ExecutionContext,
    );
    await Promise.all(waits);
    expect(String(posts(GROUP)[0]?.text)).toMatch(/^<b>Daily brief/);
  });

  it("the test endpoints need the brief token", async () => {
    const call = (path: string, token: string) =>
      worker.fetch(
        new Request(`https://w.example${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` } }),
        env(),
        { waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext,
      );
    expect((await call("/llm/brief/run", "wrong")).status).toBe(401);
    expect((await call("/llm/brief/collect", "t")).status).toBe(200);
    const res = await call("/llm/brief/run", "t");
    expect(await res.json()).toMatchObject({ sent: true, usedAi: true });
  });
});
