/** Free web search through Tavily, used only for questions that need fresh facts. */
import type { SearchResult } from "./text";
import type { FetchLike } from "./llm";

const FRESH_WORDS = [
  "today", "tonight", "yesterday", "tomorrow", "now", "current", "currently", "latest", "recent", "recently",
  "news", "this week", "this month", "this year", "price", "prices", "stock", "stocks", "share price",
  "rate", "rates", "score", "scores", "won", "who won", "result", "results", "weather", "forecast",
  "update", "updates", "release", "released", "announced", "election", "2025", "2026", "2027",
];

const FRESH_RE = new RegExp(`\\b(${FRESH_WORDS.map((w) => w.replace(/ /g, "\\s+")).join("|")})\\b`, "i");

/** Free keyword check: does this question need a web search? */
export function needsSearch(question: string): boolean {
  return FRESH_RE.test(question);
}

export async function tavilySearch(
  apiKey: string,
  query: string,
  signal: AbortSignal,
  maxResults = 3,
  fetchImpl: FetchLike = fetch,
  domains?: string[],
  filter: { topic?: "general" | "news"; time_range?: "day" | "week" } = {},
): Promise<SearchResult[]> {
  const res = await fetchImpl("https://api.tavily.com/search", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ query: query.slice(0, 400), max_results: maxResults, search_depth: "basic", topic: "general", include_domains: domains, ...filter }),
    signal,
  });
  if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);
  const data = (await res.json()) as { results?: { title?: string; url?: string; content?: string }[] };
  return (data.results ?? [])
    .filter((r) => r.url && r.title)
    .slice(0, maxResults)
    .map((r) => ({ title: r.title ?? "", url: r.url ?? "", content: (r.content ?? "").slice(0, 600) }));
}
