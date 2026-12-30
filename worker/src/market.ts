/**
 * /marketsummary on Workers. yfinance can't run here, so index prices come straight from
 * Yahoo Finance's chart data (the same source yfinance reads). That endpoint is unofficial:
 * if Yahoo blocks it, the index shows N/A and the rest of the summary still posts.
 */
import { BRIEFING_STANDARD } from "./text";
import type { FetchLike, Provider } from "./llm";
import { askWithFallback } from "./llm";

export const INDICES: [string, string][] = [
  ["S&P 500", "^GSPC"],
  ["NASDAQ", "^IXIC"],
  ["Dow Jones", "^DJI"],
  ["FTSE 100", "^FTSE"],
  ["DAX", "^GDAXI"],
  ["CAC 40", "^FCHI"],
  ["Nikkei 225", "^N225"],
  ["Hang Seng", "^HSI"],
  ["STI", "^STI"],
  ["SSE", "000001.SS"],
];

export const INDEX_REGIONS: [string, string[]][] = [
  ["🇺🇸 United States", ["S&P 500", "NASDAQ", "Dow Jones"]],
  ["🇬🇧🇪🇺 Europe", ["FTSE 100", "DAX", "CAC 40"]],
  ["🌏 Asia-Pacific", ["Nikkei 225", "Hang Seng", "STI", "SSE"]],
];

export interface Quote {
  close: number;
  changePct: number;
  /** When the latest price is from, ms since epoch. */
  at?: number;
}
export type Indices = Record<string, Quote | null>;
export type Crypto = Record<string, { price: number; changePct: number }>;
export interface Headline {
  title: string;
  link: string;
}

const DATA_TIMEOUT_MS = 8_000;

function timeoutSignal(ms: number): AbortSignal {
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
}

/** Last two daily closes from Yahoo's chart JSON. */
export function parseYahooChart(data: unknown): Quote | null {
  const result = (
    data as {
      chart?: {
        result?: {
          meta?: { regularMarketPrice?: number; regularMarketTime?: number; gmtoffset?: number };
          timestamp?: number[];
          indicators?: { quote?: { close?: (number | null)[] }[] };
        }[];
      };
    }
  )?.chart?.result?.[0];
  const all = result?.indicators?.quote?.[0]?.close ?? [];
  const closes = all.filter((c): c is number => typeof c === "number");
  let latest = closes[closes.length - 1];
  let prev = closes[closes.length - 2];
  let stamp = latest === undefined ? undefined : result?.timestamp?.[all.lastIndexOf(latest)];
  // Yahoo can leave a finished day's close empty for hours. Its latest price is then the newer figure.
  const { regularMarketPrice: price, regularMarketTime: at, gmtoffset = 0 } = result?.meta ?? {};
  const day = (t: number) => Math.floor((t + gmtoffset) / 86400);
  if (typeof price === "number" && at && stamp && day(at) > day(stamp)) {
    [prev, latest, stamp] = [latest, price, at];
  }
  if (latest === undefined || prev === undefined) return null;
  return { close: latest, changePct: ((latest - prev) / prev) * 100, ...(stamp ? { at: stamp * 1000 } : {}) };
}

export async function fetchQuote(symbol: string, fetchImpl: FetchLike = fetch): Promise<Quote | null> {
  try {
    const res = await fetchImpl(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=5d&interval=1d`,
      { headers: { "user-agent": "Mozilla/5.0 (askGem)" }, signal: timeoutSignal(DATA_TIMEOUT_MS) },
    );
    if (!res.ok) return null;
    return parseYahooChart(await res.json());
  } catch {
    return null;
  }
}

export async function fetchIndices(fetchImpl: FetchLike = fetch): Promise<Indices> {
  const entries = await Promise.all(
    INDICES.map(async ([name, symbol]): Promise<[string, Quote | null]> => [name, await fetchQuote(symbol, fetchImpl)]),
  );
  return Object.fromEntries(entries);
}

export async function fetchCrypto(apiKey: string | undefined, fetchImpl: FetchLike = fetch): Promise<Crypto> {
  try {
    const headers: Record<string, string> = {};
    if (apiKey) headers["x-cg-demo-api-key"] = apiKey;
    const res = await fetchImpl(
      "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum&vs_currencies=usd&include_24hr_change=true",
      { headers, signal: timeoutSignal(DATA_TIMEOUT_MS) },
    );
    if (!res.ok) return {};
    const d = (await res.json()) as Record<string, { usd?: number; usd_24h_change?: number }>;
    const out: Crypto = {};
    if (d.bitcoin?.usd) out.Bitcoin = { price: d.bitcoin.usd, changePct: d.bitcoin.usd_24h_change ?? 0 };
    if (d.ethereum?.usd) out.Ethereum = { price: d.ethereum.usd, changePct: d.ethereum.usd_24h_change ?? 0 };
    return out;
  } catch {
    return {};
  }
}

export async function fetchNews(apiKey: string | undefined, fetchImpl: FetchLike = fetch): Promise<Headline[]> {
  if (!apiKey) return [];
  try {
    const url = `https://newsdata.io/api/1/news?apikey=${encodeURIComponent(apiKey)}&category=business&language=en&size=10`;
    const res = await fetchImpl(url, { signal: timeoutSignal(DATA_TIMEOUT_MS) });
    if (!res.ok) return [];
    const d = (await res.json()) as { results?: { title?: string; link?: string }[] };
    return (d.results ?? [])
      .filter((a) => a.title)
      .slice(0, 10)
      .map((a) => ({ title: a.title ?? "", link: a.link ?? "" }));
  } catch {
    return [];
  }
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const arrow = (pct: number) => (pct >= 0 ? "▲" : "▼");
const signed = (pct: number) => `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`;
const num = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const unescapeAmp = (s: string) => s.replace(/&amp;/g, "&");

const LINK_RE = /<a\s+href="(https?:\/\/[^"]+)">(.*?)<\/a>/g;

/** Keep the model's <a href="https://..."> links, escape everything else (port of the Python formatter). */
export function safeNarrative(narrative: string): string {
  const pieces: string[] = [];
  let last = 0;
  for (const m of narrative.matchAll(LINK_RE)) {
    const start = m.index ?? 0;
    pieces.push(escapeHtml(narrative.slice(last, start)));
    // The model may already have written &amp;, so decode before escaping once.
    pieces.push(`<a href="${escapeHtml(unescapeAmp(m[1] ?? ""))}">${escapeHtml(unescapeAmp(m[2] ?? ""))}</a>`);
    last = start + m[0].length;
  }
  pieces.push(escapeHtml(narrative.slice(last)));
  return pieces.join("");
}

export function formatMarketMessage(
  indices: Indices,
  crypto: Crypto,
  news: Headline[],
  narrative: string,
  now: Date,
): string {
  const today = now.toLocaleDateString("en-GB", {
    timeZone: "Asia/Singapore",
    weekday: "long",
    day: "2-digit",
    month: "long",
    year: "numeric",
  });
  const parts: string[] = [`📊 <b>Daily Market Summary — ${today}</b>\n`];
  for (const [region, names] of INDEX_REGIONS) {
    parts.push(region);
    for (const name of names) {
      const q = indices[name];
      parts.push(q ? `  ${name}: ${num(q.close)}  ${arrow(q.changePct)} ${signed(q.changePct)}` : `  ${name}: N/A`);
    }
    parts.push("");
  }
  const coins = Object.entries(crypto);
  if (coins.length) {
    parts.push("₿ <b>Crypto</b>");
    for (const [name, c] of coins) parts.push(`  ${name}: $${num(c.price)}  ${arrow(c.changePct)} ${signed(c.changePct)}`);
    parts.push("");
  }
  if (news.length) {
    parts.push("📰 <b>Top Business Headlines</b>");
    news.forEach((a, i) => {
      const title = escapeHtml(a.title);
      parts.push(a.link ? `  ${i + 1}. <a href="${escapeHtml(a.link)}">${title}</a>` : `  ${i + 1}. ${title}`);
    });
    parts.push("");
  }
  if (narrative) {
    parts.push("💬 <b>Market Commentary</b>");
    parts.push(safeNarrative(narrative));
  }
  return parts.join("\n");
}

export async function buildMarketSummary(
  providers: Provider[],
  keys: { coingecko?: string; newsdata?: string },
  now: Date,
  fetchImpl: FetchLike = fetch,
): Promise<string> {
  const [indices, crypto, news] = await Promise.all([
    fetchIndices(fetchImpl),
    fetchCrypto(keys.coingecko, fetchImpl),
    fetchNews(keys.newsdata, fetchImpl),
  ]);
  const lines: string[] = [];
  for (const [name, q] of Object.entries(indices)) if (q) lines.push(`${name}: ${num(q.close)} (${signed(q.changePct)})`);
  for (const [name, c] of Object.entries(crypto)) lines.push(`${name}: $${num(c.price)} (${signed(c.changePct)})`);
  const top = news.slice(0, 3).map((a) => `- ${a.title} (${a.link || "no link"})`);
  let narrative = "";
  if (lines.length) {
    const result = await askWithFallback(
      providers,
      {
        system: `${BRIEFING_STANDARD}\n\nYou are a concise financial analyst.`,
        user:
          "Based on the following market data, write exactly 2-3 sentences summarising the overall market mood and key themes. " +
          "Be direct and insightful. Do not repeat the raw numbers verbatim. " +
          'Reference relevant headlines by linking to them in HTML format (e.g. <a href="URL">short description</a>).\n\n' +
          "Market data:\n" +
          lines.join("\n") +
          (top.length ? "\n\nTop headlines:\n" + top.join("\n") : ""),
      },
      { totalMs: 12_000, perAttemptMs: 8_000 },
    );
    if (result.ok) narrative = result.text;
  }
  return formatMarketMessage(indices, crypto, news, narrative, now);
}
