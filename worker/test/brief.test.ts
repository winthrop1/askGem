import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  articleText,
  dropLeftOut,
  dropOld,
  fallbackBrief,
  groupStories,
  parseDraft,
  parseFeed,
  parsePicks,
  renderBrief,
  type Draft,
  type Item,
} from "../src/brief";
import worker from "../src/index";
import { splitSections, visibleLength } from "../src/text";
import { fakeArticle, fakeAtom, fakeRss } from "./fixtures";
import { GROUP, OWNER, alarms, approve, cron, message, rss, send, textsTo, world, type World } from "./harness";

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
  });
  it("never keeps scam stories", () => {
    const kept = dropLeftOut([s("Police warn of new phone scam targeting seniors", "A"), s("MAS keeps policy unchanged", "B")]);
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
  it("takes the article's paragraphs, not its menus or scripts", () => {
    const text = articleText(fakeArticle());
    expect(text.startsWith("Paragraph 0: the central bank")).toBe(true);
    expect(text).not.toContain("var a");
  });
});

const items = new Map<string, Item>(
  Array.from({ length: 30 }, (_, i): [string, Item] => [
    `c${i}`,
    { id: `c${i}`, title: `Story ${i}`, summary: "", links: [["CNA", `https://s/${i}?a=1&b=2`]] },
  ]),
);

const line = (i: number, extra: Record<string, unknown> = {}) => ({ id: `c${i}`, text: `Fact ${i}`, ...extra });

const written = (size = 1) =>
  JSON.stringify({
    theme: "Rates lead today.",
    top: [0, 1, 2, 3, 4].map((i) => ({ id: `c${i}`, title: `Head ${i}`, body: "Body ".repeat(20 * size), why: "It matters." })),
    world: [line(5), line(6, { text: "See https://made-up.example now <b>x</b>" }), { id: "c999", text: "Invented story" }],
    finance: [line(7, { label: "US rates" })],
    payments: [line(8, { text: "Visa &amp; Mastercard " + "y".repeat(100 * size) }), line(9), line(10)],
    singapore: [line(11), line(12), line(13)],
    watch: [line(14, { when: "Thu 31 Dec" })],
    explainer: { title: "why rates matter", text: "They set the cost of borrowing." },
  });

describe("reading the models' answers", () => {
  it("keeps only picks of real stories, once each, within the limits", () => {
    const { picks, searches } = parsePicks(
      '```json\n{"picks":[{"id":"c1","section":"top"},{"id":"c1","section":"world"},{"id":"zz","section":"top"},{"id":"c2","section":"nope"}],' +
        '"searches":[{"query":"MAS survey","official":true},{"query":""},{"query":"b"}]}\n```',
      new Set(["c1", "c2"]),
      1,
    );
    expect(picks.map((p) => p.id)).toEqual(["c1"]);
    expect(searches).toEqual([{ query: "MAS survey", official: true }]);
  });

  it("drops invented items, addresses and tags", () => {
    const draft = parseDraft(written(), items) as Draft;
    expect(draft.world.map((l) => l.id)).toEqual(["c5", "c6"]);
    expect(draft.world[1]?.text).toBe("See now x");
  });

  it("refuses an answer with no top stories", () => {
    expect(parseDraft('{"top":[]}', items)).toBeNull();
    expect(parseDraft("Sorry, I can't.", items)).toBeNull();
  });
});

describe("layout", () => {
  it("puts sections in order, separated, with links from our sources escaped once", () => {
    const out = renderBrief(parseDraft(written(), items)!, items, ["STI 4,800.00 (+0.10%)"], "Tue, 29 Dec 2026");
    const order = ["TOP 5", "WORLD", "MARKETS", "FINANCE &amp; ECONOMICS", "PAYMENTS &amp; AI", "SINGAPORE", "WATCH", "EXPLAINER"];
    const at = order.map((t) => out.indexOf(`<b>${t}`));
    expect(at.every((p, i) => p > (at[i - 1] ?? 0))).toBe(true);
    expect(out).toContain("━━━━━━━━━━━━");
    expect(out).toContain('<a href="https://s/0?a=1&amp;b=2">CNA</a>');
    expect(out).toContain("Visa &amp; Mastercard");
    expect(out).not.toContain("&amp;amp;");
    expect(out).not.toContain("made-up.example");
    expect(out).toMatch(/(Good (morning|afternoon|evening)|Buenos días), .+\. Rates lead today\./);
    expect(out.endsWith("Charlie November Mike, out.")).toBe(true);
  });

  it("cuts nothing from a long brief, and splits it between sections", () => {
    const long = parseDraft(written(8), items)!;
    for (const l of [...long.world, ...long.finance, ...long.payments, ...long.singapore]) l.text += " word".repeat(60);
    const out = renderBrief(long, items, ["STI 1"], "Tue", "07:30 SGT");
    const parts = splitSections(out);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(visibleLength(p)).toBeLessThanOrEqual(4096);
    const all = parts.join("\n\n━━━━━━━━━━━━\n\n");
    expect(all).toBe(out);
    for (const expected of ["Head 4", "Fact 13", "EXPLAINER", "latest as at 07:30 SGT"]) expect(all).toContain(expected);
  });

  it("falls back to linked headlines", () => {
    const out = fallbackBrief(
      [{ id: 0, title: "A & B", summary: "", links: [["S", "https://s/0"]], sources: ["S"], hint: 2, newest: null }],
      "Tuesday",
    );
    expect(out).toContain('<a href="https://s/0">A &amp; B</a>');
  });
});

/** A model that picks the first stories it sees and writes about them. */
function editor(user: string): string {
  if (user.includes("--- Stories ---") && user.includes('"searches"')) {
    const ids = [...user.matchAll(/^(c\d+)\. /gm)].map((m) => m[1]);
    const sections = ["top", "top", "top", "top", "top", "world", "finance", "payments", "singapore"];
    return JSON.stringify({
      picks: sections.map((section, i) => ({ id: ids[i], section, why: "Affects rates." })),
      searches: [{ query: "MAS announcements", official: true }],
    });
  }
  const ids = [...user.matchAll(/^\[top\][^\n]*\n(c\d+)\./gm)].map((m) => m[1]);
  return JSON.stringify({
    theme: "Rates lead.",
    top: ids.map((id) => ({ id, title: "Fed holds", body: "Rates unchanged.", why: "Loan costs." })),
    singapore: [{ id: "s1", text: "MAS said something." }],
  });
}

describe("daily brief runs", () => {
  let w: World;
  beforeEach(async () => {
    w = world({ BRIEF_CHAT_ID: String(GROUP), NEWSDATA_API_KEY: "n" });
    w.reply = editor;
    await approve(w);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("builds from 7:30 with the big model and posts at 8:00", async () => {
    await cron(w, "30 23 * * *");
    expect(w.gemini.map((g) => g.model)).toEqual(["gemini-4-hydrogen", "gemini-4-hydrogen"]);
    expect(textsTo(w, GROUP)).toHaveLength(0);
    // The writer saw article text and official search results; scam stories never reached the picker.
    expect(w.gemini[1]?.user).toContain("Paragraph 0: the central bank");
    expect(w.searches.flatMap((s) => s.include_domains ?? [])).toContain("mas.gov.sg");
    // The headline searches run first, and what they find can be picked.
    expect(w.gemini[0]?.user).toContain("Search hit");
    expect(w.gemini[0]?.user.split("--- Stories ---")[1]).not.toMatch(/scam/i);

    await cron(w, "0 0 * * *");
    expect(w.gemini).toHaveLength(2);
    const [post] = w.sent.filter((s) => s.method === "sendMessage");
    expect(post?.body.parse_mode).toBe("HTML");
    expect(post?.body.text).toMatch(/^☀️ <b>Daily Brief · /);
    expect(post?.body.text).toContain("STI 101.00 (+1.00%)");
    expect(post?.body.text).toContain('<a href="https://news.example/search">news.example</a>');
  });

  it("still has a story the feed has since dropped", async () => {
    w.feeds.CNA = rss([{ title: "Tankers struck while transiting Hormuz", link: "https://news.example/tankers", ageMin: 600 }]);
    await cron(w, "*/15 * * * *");
    w.feeds.CNA = rss([{ title: "Newer story about something else entirely", link: "https://news.example/newer" }]);
    w.gemini.length = 0;
    await cron(w, "30 23 * * *");
    expect(w.gemini[0]?.user).toMatch(/Tankers struck while transiting Hormuz .*10h old/);
  });

  it("leaves out what yesterday's brief linked to, but not what a test linked to", async () => {
    const picker = () => w.gemini.find((g) => g.user.includes('"searches"'))?.user ?? "";
    await cron(w, "0 0 * * *");
    const links = [...(textsTo(w, GROUP)[0] ?? "").matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    const first = picker().match(/^c\d+\. (.+?) \|/m)?.[1] as string;
    expect(links.length).toBeGreaterThan(0);

    w.gemini.length = 0;
    await cron(w, "30 23 * * *"); // same day: nothing is left out
    expect(picker()).toContain(first);

    w.gemini.length = 0;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 24 * 3600_000 });
    await cron(w, "30 23 * * *");
    vi.useRealTimers();
    expect(picker()).not.toContain(`. ${first} |`);
  });

  it("sends each day's brief only once, building it if the 7:30 run was missed", async () => {
    await cron(w, "0 0 * * *");
    await cron(w, "0 0 * * *");
    expect(textsTo(w, GROUP)).toHaveLength(1);
  });

  it("tries the next model when an answer can't be read", async () => {
    w.reply = (user, model) => (model === "gemini-4-hydrogen" ? "not json" : editor(user));
    await cron(w, "30 23 * * *");
    expect(w.gemini.map((g) => g.model)).toEqual(["gemini-4-hydrogen", "gemini-helium", "gemini-4-hydrogen", "gemini-helium"]);
  });

  it("keeps every run under the free Worker's 50 web requests, with nothing cut", async () => {
    const sections = ["top", "top", "top", "top", "top", ...["world", "markets", "finance", "payments", "singapore"].flatMap((s) => [s, s, s, s])];
    w.reply = (user) => {
      const ids = [...user.matchAll(/^c(\d+) \| |^c(\d+)\. /gm)].map((m) => `c${m[1] ?? m[2]}`);
      if (!ids.length) return editor(user);
      return JSON.stringify({
        picks: sections.map((section, i) => ({ id: ids[i], section, why: "x" })),
        searches: Array.from({ length: 12 }, (_, i) => ({ query: `q${i}`, official: false })),
      });
    };
    const runs = await cron(w, "30 23 * * *");
    expect(runs).toHaveLength(4); // pick, read, search, write
    expect(w.searches).toHaveLength(13); // 3 for headlines, 10 chosen by the model
    expect(Math.max(...runs)).toBeLessThanOrEqual(40);
    expect(runs[1]).toBeGreaterThan(6); // every picked article is read, not the first six
  });

  it("writes with the small model when every news model fails", async () => {
    for (const m of ["gemini-4-hydrogen", "gemini-helium", "gemini-3.8-flash"]) w.geminiStatus[m] = 404;
    await cron(w, "0 0 * * *");
    expect(w.gemini.at(-1)?.model).toBe("gemini-3.5-flash-lite");
    expect(textsTo(w, OWNER).join("\n")).not.toContain("headlines only");
  });

  it("posts headlines and tells the owner when no model answers", async () => {
    w.geminiStatus["*"] = 404;
    await cron(w, "0 0 * * *");
    expect(textsTo(w, GROUP)[0]).toContain("most-covered headlines");
    expect(textsTo(w, OWNER).some((t) => t.includes("headlines only"))).toBe(true);
  });

  it("carries on when a feed is down, and tells the owner", async () => {
    delete w.feeds["Business Times"];
    await cron(w, "0 0 * * *");
    expect(textsTo(w, GROUP)).toHaveLength(1);
    expect(textsTo(w, OWNER).some((t) => t.includes("Business Times"))).toBe(true);
  });

  it("can be tried again if Telegram didn't take it", async () => {
    w.telegramDown = true;
    await cron(w, "0 0 * * *");
    expect(textsTo(w, GROUP)).toHaveLength(0);
    w.telegramDown = false;
    await cron(w, "0 0 * * *");
    expect(textsTo(w, GROUP)).toHaveLength(1);
  });

  it("/brief resends the latest brief", async () => {
    await cron(w, "0 0 * * *");
    await send(w, message("/brief"));
    expect(textsTo(w, GROUP)).toHaveLength(2);
  });

  it("the test endpoints need the brief token", async () => {
    const call = (path: string, token: string) =>
      worker.fetch(new Request(`https://w.example${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` } }), w.env);
    expect((await call("/llm/brief/run", "wrong")).status).toBe(401);
    expect((await call("/llm/brief/build", "brief-token")).status).toBe(200);
    expect(await (await call("/llm/brief/run", "brief-token")).json()).toEqual({ started: true });
    await alarms(w);
    expect(textsTo(w, GROUP)).toHaveLength(1);
  });
});
