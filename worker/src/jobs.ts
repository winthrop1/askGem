/** The daily brief: built at 7:45 am Singapore, posted at 8:00. Runs inside the Durable Object. */
import { alertsFor, HOUR } from "./alerts";
import {
  EXAMPLE_PROFILE,
  HEADLINE_SEARCHES,
  SEEN_KEY,
  linkedIn,
  type SeenStory,
  briefDate,
  collectClusters,
  composeBrief,
  fallbackBrief,
  pickStories,
  readPicks,
  runSearches,
  type AskFn,
  type Cluster,
  type Item,
  type Pick,
  type Search,
} from "./brief";
import { newsChat, type Env } from "./env";
import { providersForLane } from "./lanes";
import { askWithFallback } from "./llm";
import { fetchCrypto, fetchQuote } from "./market";
import { tavilySearch } from "./search";
import { addUsage, dayKey, type Store } from "./store";
import { sendHtml, telegram, warnOwner } from "./telegram";

/** name, Yahoo symbol, how to show it */
export const BRIEF_PRICES: [string, string, "index" | "usd" | "sgd" | "yield"][] = [
  ["STI", "^STI", "index"],
  ["S&P 500", "^GSPC", "index"],
  ["Nasdaq", "^IXIC", "index"],
  ["Nikkei 225", "^N225", "index"],
  ["Hang Seng", "^HSI", "index"],
  ["Kospi", "^KS11", "index"],
  ["Brent", "BZ=F", "usd"],
  ["Gold", "GC=F", "usd"],
  ["US 10-year yield", "^TNX", "yield"],
  ["DBS", "D05.SI", "sgd"],
  ["UOB", "U11.SI", "sgd"],
  ["OCBC", "O39.SI", "sgd"],
];

export async function marketLines(env: Env, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const num = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const pct = (n: number) => `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;
  const [quotes, crypto] = await Promise.all([
    Promise.all(BRIEF_PRICES.map(([, symbol]) => fetchQuote(symbol, fetchImpl))),
    fetchCrypto(env.COINGECKO_API_KEY, fetchImpl),
  ]);
  const lines: string[] = [];
  BRIEF_PRICES.forEach(([name, , kind], i) => {
    const q = quotes[i];
    if (!q) return;
    if (kind === "yield") lines.push(`${name} ${q.close.toFixed(2)}%`);
    else {
      const unit = kind === "usd" ? "US$" : kind === "sgd" ? "S$" : "";
      lines.push(`${name} ${unit}${num(q.close)} (${pct(q.changePct)})`);
    }
  });
  for (const [name, c] of Object.entries(crypto)) lines.push(`${name} US$${num(c.price)} (${pct(c.changePct)})`);
  return lines;
}

export interface SavedBrief {
  day: string;
  html: string;
  usedAi: boolean;
  note?: string;
}

/** The steps that build a brief, in order. Each runs on its own, with its own 50 web requests. */
export type BuildStep = "pick" | "read" | "search" | "write";

/** What one step leaves for the next. */
interface Work {
  now: string;
  clusters: Cluster[];
  perSource: Record<string, number>;
  picks: Pick[];
  queries: Search[];
  articles: [string, string][];
  extra: Item[];
}

/** What the last 8 am brief linked to, unless that was today's. */
async function shownBefore(store: Store, now: Date): Promise<string[]> {
  const last = (await store.get("brief:shown", "json")) as { day: string; links: string[] } | null;
  return last && last.day !== dayKey(now) ? last.links : [];
}

async function profileOf(store: Store): Promise<string> {
  return ((await store.get("brief:profile")) ?? "").trim() || EXAMPLE_PROFILE;
}

function asker(env: Env, store: Store, now: Date, fetchImpl: typeof fetch): AskFn {
  return async (prompt) => {
    const providers = await providersForLane(env, store, "brief", now, fetchImpl);
    const result = await // Room for all three big models to run slow and the small one still to get its turn.
    // An alarm run may last 15 minutes.
    const result = await askWithFallback(providers, prompt, { totalMs: 480_000, perAttemptMs: 120_000 });
    await warnOwner(env, store, alertsFor(result.failures, true));
    return result.ok
      ? { ok: true, text: result.text, provider: result.provider }
      : { ok: false, why: result.failures.map((f) => `${f.provider}: ${f.kind}`).join(", ") || "no model had requests left" };
  };
}

async function saveDraft(store: Store, now: Date, html: string, usedAi: boolean, note?: string): Promise<void> {
  const saved: SavedBrief = { day: dayKey(now), html, usedAi, ...(note ? { note } : {}) };
  await store.put("brief:draft", JSON.stringify(saved), { expirationTtl: 86400 });
}

/** Run one step. Returns the next one, or null once the draft is saved. */
export async function briefStep(
  env: Env,
  store: Store,
  step: BuildStep,
  opts: { now?: Date; fetchImpl?: typeof fetch } = {},
): Promise<BuildStep | null> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const key = env.TAVILY_API_KEY;
  const keep = (work: Work) => store.put("brief:work", JSON.stringify(work), { expirationTtl: 3600 });

  if (step === "pick") {
    const now = opts.now ?? new Date();
    const date = briefDate(now);
    const { clusters, perSource } = await collectClusters(
      env.NEWSDATA_API_KEY,
      now,
      fetchImpl,
      key
        ? ({ query, topic, time_range }) =>
            tavilySearch(key, query, AbortSignal.timeout(8_000), 8, fetchImpl, undefined, { topic, time_range })
        : undefined,
      {
        saved: ((await store.get(SEEN_KEY, "json")) as SeenStory[] | null) ?? [],
        shown: await shownBefore(store, now),
      },
    );
    if (key) await addUsage(store, now, { briefSearches: HEADLINE_SEARCHES.length });
    console.log("brief sources", JSON.stringify(perSource), "stories after grouping", clusters.length);
    const dead = Object.entries(perSource)
      .filter(([, n]) => n === 0)
      .map(([name]) => name);
    if (dead.length) {
      await warnOwner(env, store, [
        {
          key: `feeds:${dead.join(",")}`,
          text: `These news sources returned nothing for today's brief: ${dead.join(", ")}. Their feed address may have changed.`,
          cooldown: 72 * HOUR,
        },
      ]);
    }
    if (!clusters.length) {
      await saveDraft(store, now, `☀️ <b>Daily Brief · ${date}</b>\n\nNo news sources answered today.`, false, "no stories");
      return null;
    }
    const maxSearches = key ? Number(env.BRIEF_SEARCH_LIMIT || "10") : 0;
    const picked = await pickStories({ ask: asker(env, store, now, fetchImpl), profile: await profileOf(store), clusters, maxSearches, date });
    if (!picked.ok) {
      const prices = await marketLines(env, fetchImpl).catch(() => [] as string[]);
      await saveDraft(store, now, fallbackBrief(clusters, date, prices), false, `picking failed: ${picked.why}`);
      return null;
    }
    await keep({
      now: now.toISOString(),
      clusters,
      perSource,
      picks: picked.picks,
      queries: picked.searches,
      articles: [],
      extra: [],
    });
    return "read";
  }

  const work = (await store.get("brief:work", "json")) as Work | null;
  if (!work) throw new Error(`The brief's notes were gone before the ${step} step.`);
  const now = new Date(work.now);

  if (step === "read") {
    work.articles = [...(await readPicks(work.clusters, work.picks, fetchImpl))];
    await keep(work);
    return "search";
  }
  if (step === "search") {
    if (key) {
      const search = (q: string, domains?: string[]) => tavilySearch(key, q, AbortSignal.timeout(8_000), 3, fetchImpl, domains);
      work.extra = await runSearches(work.queries, search);
      await addUsage(store, now, { briefSearches: work.queries.length });
      await keep(work);
    }
    return "write";
  }
  const brief = await composeBrief({
    ask: asker(env, store, now, fetchImpl),
    profile: await profileOf(store),
    clusters: work.clusters,
    picks: work.picks,
    articles: new Map(work.articles),
    extra: work.extra,
    marketLines: await marketLines(env, fetchImpl).catch(() => [] as string[]),
    pricesAt: new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Singapore", hour: "2-digit", minute: "2-digit" }) + " SGT",
    date: briefDate(now),
  });
  await saveDraft(store, now, brief.html, brief.usedAi, brief.note);
  return null;
}

/** The second half of a test run: post what was just built. The 8 am post still goes out. */
export async function postTestBrief(
  env: Env,
  store: Store,
  opts: { now?: Date; fetchImpl?: typeof fetch } = {},
): Promise<void> {
  const now = opts.now ?? new Date();
  await postBrief(env, store, { ...opts, now, force: true });
  await store.delete(`brief:sent:${dayKey(now)}`);
}

/** Post today's saved brief. Sent once a day unless forced. */
export async function postBrief(
  env: Env,
  store: Store,
  opts: { force?: boolean; now?: Date } = {},
): Promise<{ sent: boolean; reason?: string }> {
  const now = opts.now ?? new Date();
  const day = dayKey(now);
  const mark = `brief:sent:${day}`;
  if (opts.force) await store.delete(mark);
  if (!(await store.claim(mark, 2 * 86400))) return { sent: false, reason: "already sent today" };
  try {
    const draft = (await store.get("brief:draft", "json")) as SavedBrief | null;
    if (!draft || draft.day !== day) {
      await store.delete(mark);
      return { sent: false, reason: "not built yet" };
    }
    const bot = await telegram(env);
    await sendHtml(bot.api, newsChat(env), draft.html);
    await store.put("brief:last", JSON.stringify({ day, html: draft.html }), { expirationTtl: 3 * 86400 });
    // A forced post is a test, so its stories can still go in the real brief.
    if (!opts.force && draft.usedAi) {
      await store.put("brief:shown", JSON.stringify({ day, links: linkedIn(draft.html) }), { expirationTtl: 2 * 86400 });
    }
    if (!draft.usedAi) {
      const text = `Today's brief went out as headlines only: ${draft.note ?? "the AI step failed"}.`;
      // One warning for each day's brief and for every test, so a failed test can't silence the real one.
      const key = opts.force ? `brief:test:${now.getTime()}` : `brief:${day}`;
      await warnOwner(env, store, [{ key, text, cooldown: 20 * HOUR }]);
    }
    return { sent: true };
  } catch (err) {
    await store.delete(mark); // not delivered, so it can be tried again
    throw err;
  }
}
