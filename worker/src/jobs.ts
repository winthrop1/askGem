/** The daily brief: built at 7:45 am Singapore, posted at 8:00. Runs inside the Durable Object. */
import { alertsFor, HOUR } from "./alerts";
import { EXAMPLE_PROFILE, collectClusters, writeBrief, type AskFn, type BriefResult } from "./brief";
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

export async function buildBrief(
  env: Env,
  store: Store,
  opts: { now?: Date; fetchImpl?: typeof fetch } = {},
): Promise<{ built: boolean; stories: number; perSource: Record<string, number>; note?: string; result: BriefResult }> {
  const now = opts.now ?? new Date();
  const fetchImpl = opts.fetchImpl ?? fetch;
  const ask: AskFn = async (prompt) => {
    const providers = await providersForLane(env, store, "brief", now, fetchImpl);
    const result = await askWithFallback(providers, prompt, { totalMs: 300_000, perAttemptMs: 120_000 });
    await warnOwner(env, store, alertsFor(result.failures, true));
    return result.ok
      ? { ok: true, text: result.text, provider: result.provider }
      : { ok: false, why: result.failures.map((f) => `${f.provider}: ${f.kind}`).join(", ") || "no model had requests left" };
  };
  const profile = ((await store.get("brief:profile")) ?? "").trim() || EXAMPLE_PROFILE;
  const collected = await collectClusters(env.NEWSDATA_API_KEY, now, fetchImpl);
  const key = env.TAVILY_API_KEY;
  const result = await writeBrief({
    ask,
    profile,
    ...collected,
    now,
    fetchImpl,
    marketLines: () => marketLines(env, fetchImpl),
    maxSearches: Number(env.BRIEF_SEARCH_LIMIT || "10"),
    ...(key ? { search: (q: string, domains?: string[]) => tavilySearch(key, q, AbortSignal.timeout(8_000), 3, fetchImpl, domains) } : {}),
  });
  await addUsage(store, now, { briefSearches: result.searches });
  const saved: SavedBrief = { day: dayKey(now), html: result.html, usedAi: result.usedAi, ...(result.note ? { note: result.note } : {}) };
  await store.put("brief:draft", JSON.stringify(saved), { expirationTtl: 86400 });

  const dead = Object.entries(result.perSource)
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
  return { built: true, stories: result.storyCount, perSource: result.perSource, note: result.note, result };
}

/** A test run: build a fresh brief and post it. The 8 am post still goes out. */
export async function briefNow(
  env: Env,
  store: Store,
  opts: { now?: Date; fetchImpl?: typeof fetch } = {},
): Promise<void> {
  const now = opts.now ?? new Date();
  await buildBrief(env, store, { ...opts, now });
  await postBrief(env, store, { ...opts, now, force: true });
  await store.delete(`brief:sent:${dayKey(now)}`);
}

/** Post today's brief, building it first if the 7:45 run didn't. Sent once a day unless forced. */
export async function postBrief(
  env: Env,
  store: Store,
  opts: { force?: boolean; now?: Date; fetchImpl?: typeof fetch } = {},
): Promise<{ sent: boolean; reason?: string }> {
  const now = opts.now ?? new Date();
  const day = dayKey(now);
  const mark = `brief:sent:${day}`;
  if (opts.force) await store.delete(mark);
  if (!(await store.claim(mark, 2 * 86400))) return { sent: false, reason: "already sent today" };
  try {
    let draft = (await store.get("brief:draft", "json")) as SavedBrief | null;
    if (!draft || draft.day !== day) {
      await buildBrief(env, store, opts);
      draft = (await store.get("brief:draft", "json")) as SavedBrief;
    }
    const bot = await telegram(env);
    await sendHtml(bot.api, newsChat(env), draft.html);
    await store.put("brief:last", JSON.stringify({ day, html: draft.html }), { expirationTtl: 3 * 86400 });
    if (!draft.usedAi) {
      const text = `Today's brief went out as headlines only: ${draft.note ?? "the AI step failed"}.`;
      await warnOwner(env, store, [{ key: "brief", text, cooldown: 20 * HOUR }]);
    }
    return { sent: true };
  } catch (err) {
    await store.delete(mark); // not delivered, so it can be tried again
    throw err;
  }
}
