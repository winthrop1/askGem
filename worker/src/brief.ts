/**
 * The daily brief, ported from the Python daily_brief.py to Workers.
 *
 * It works like a small briefing staff:
 *   1. Collect widely: free RSS feeds plus Newsdata.io headlines.
 *   2. Group stories: reports of the same event from different outlets are merged,
 *      and a story covered by several outlets, or by an official source, starts higher.
 *   3. Score (one AI call): every story is rated 1-5 against your profile.
 *   4. Read: the start of each top story's article is fetched, so details are real.
 *   5. Write (one AI call): top five, then World, Markets, Singapore, Your fields,
 *      a watch list and a short explainer, each item saying why it matters to you.
 * If the AI calls fail, the most-covered headlines are posted instead, so a brief always arrives.
 *
 * Everything here is written to stay light on CPU (the free plan allows 10 ms per run):
 * plain regular expressions instead of an XML parser, and word-overlap grouping. The work is
 * also split in two runs: collecting and grouping at 7:55 am, scoring and writing at 8:00 am.
 */
import type { FetchLike } from "./llm";
import { escapeHtml } from "./market";

export const FEEDS: [string, string][] = [
  ["CNA", "https://www.channelnewsasia.com/api/v1/rss-outbound-feed?_format=xml"],
  ["Business Times", "https://www.businesstimes.com.sg/rss/top-stories"],
  ["BBC World", "https://feeds.bbci.co.uk/news/world/rss.xml"],
  ["BBC Business", "https://feeds.bbci.co.uk/news/business/rss.xml"],
  ["Federal Reserve", "https://www.federalreserve.gov/feeds/press_all.xml"],
];

export const NEWSDATA_QUERIES: Record<string, string>[] = [
  { category: "business" },
  { category: "world" },
  { category: "technology" },
  { country: "sg" },
];

const OFFICIAL_SOURCES = new Set(["federal reserve", "mas", "monetary authority of singapore"]);
export const DESKS = ["World", "Markets", "Singapore", "Your fields"] as const;
export type Desk = (typeof DESKS)[number];

export const MAX_STORY_AGE_HOURS = 36;
export const MAX_CLUSTERS_TO_SCORE = 80;
export const TOP_N = 5;
export const PER_DESK = 3;
export const MIN_SCORE = 3;
const ARTICLE_CHARS = 2500;
const ARTICLE_SCAN_CHARS = 250_000;
const FETCH_TIMEOUT_MS = 10_000;
const HEADERS = { "user-agent": "askGem-daily-brief/2.0" };

/** Used when no profile is saved in KV under brief:profile. */
export const EXAMPLE_PROFILE = `# Daily brief profile (example)
## Who I am
- University student in Singapore, studying computing with a finance focus.
- Applying for internships in payments and fintech (solution and product roles).
- I manage a small personal stock portfolio.
## What matters most
- Anything that moves interest rates, oil or the US dollar.
- Singapore economy, MAS policy, and changes that affect daily life here.
- Big world events that would change markets or Asia's trade.
## Leave out
- Celebrity, entertainment and sports.
- Crime stories with no wider effect.
- Scam warnings and scam cases.`;

export interface Story {
  title: string;
  summary: string;
  link: string;
  source: string;
  published: number | null; // ms since epoch
}

export interface Cluster {
  id: number;
  title: string;
  summary: string;
  links: [string, string][]; // [source, link]
  sources: string[];
  hint: number;
  newest: number | null;
}

export interface Scored extends Cluster {
  score: number;
  desk: Desk;
  why: string;
}

// ---------------------------------------------------------------------------
// Collecting
// ---------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function stripTags(s: string): string {
  return decodeEntities(
    s
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/<[^>]+>/g, " ") // tags that were entity-encoded inside CDATA-less descriptions
    .replace(/\s+/g, " ")
    .trim();
}

// Compiled once: building a new regular expression for every item costs real CPU.
const TAG_RE: Record<string, RegExp> = Object.fromEntries(
  ["title", "description", "link", "pubDate", "dc:date", "summary", "content", "updated", "published"].map((n) => [
    n,
    new RegExp(`<${n}\\b[^>]*>([\\s\\S]*?)</${n}>`, "i"),
  ]),
);

function tag(block: string, name: string): string {
  return block.match(TAG_RE[name] as RegExp)?.[1] ?? "";
}

function parseDate(value: string): number | null {
  if (!value) return null;
  const t = Date.parse(value.trim());
  return Number.isFinite(t) ? t : null;
}

/** Feeds list newest first; the brief only needs each feed's newest stories. */
export const MAX_ITEMS_PER_FEED = 25;

/** Parse an RSS 2.0 or Atom feed into stories. Pure, no network. */
export function parseFeed(xml: string, source: string, maxItems = MAX_ITEMS_PER_FEED): Story[] {
  const stories: Story[] = [];
  for (const m of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    if (stories.length >= maxItems) break;
    const block = m[1] ?? "";
    const title = stripTags(tag(block, "title"));
    if (!title) continue;
    stories.push({
      title,
      summary: stripTags(tag(block, "description").slice(0, 1500)).slice(0, 400),
      link: stripTags(tag(block, "link")),
      source,
      published: parseDate(stripTags(tag(block, "pubDate")) || stripTags(tag(block, "dc:date"))),
    });
  }
  for (const m of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    if (stories.length >= maxItems) break;
    const block = m[1] ?? "";
    const title = stripTags(tag(block, "title"));
    if (!title) continue;
    const href = block.match(/<link\b[^>]*href="([^"]+)"/i)?.[1] ?? "";
    stories.push({
      title,
      summary: stripTags((tag(block, "summary") || tag(block, "content")).slice(0, 1500)).slice(0, 400),
      link: decodeEntities(href),
      source,
      published: parseDate(stripTags(tag(block, "updated")) || stripTags(tag(block, "published"))),
    });
  }
  return stories;
}

function timeout(ms: number): AbortSignal {
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
}

async function fetchFeed(source: string, url: string, fetchImpl: FetchLike): Promise<Story[]> {
  try {
    const res = await fetchImpl(url, { headers: HEADERS, signal: timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) return [];
    return parseFeed(await res.text(), source);
  } catch {
    return [];
  }
}

async function fetchNewsdata(apiKey: string, params: Record<string, string>, fetchImpl: FetchLike): Promise<Story[]> {
  try {
    const qs = new URLSearchParams({ apikey: apiKey, language: "en", size: "10", ...params });
    const res = await fetchImpl(`https://newsdata.io/api/1/news?${qs}`, { signal: timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      results?: { title?: string; description?: string; link?: string; source_name?: string; source_id?: string; pubDate?: string }[];
    };
    return (data.results ?? [])
      .filter((a) => a.title)
      .map((a) => ({
        title: (a.title ?? "").trim(),
        summary: (a.description ?? "").slice(0, 400),
        link: a.link ?? "",
        source: a.source_name || a.source_id || "Newsdata",
        // Newsdata gives "2026-12-28 23:10:00" in UTC.
        published: parseDate(a.pubDate ? `${a.pubDate.replace(" ", "T")}Z` : ""),
      }));
  } catch {
    return [];
  }
}

export interface CollectResult {
  stories: Story[];
  perSource: Record<string, number>;
}

export async function collectStories(newsdataKey: string | undefined, fetchImpl: FetchLike = fetch): Promise<CollectResult> {
  const jobs: Promise<[string, Story[]]>[] = FEEDS.map(
    async ([s, u]): Promise<[string, Story[]]> => [s, await fetchFeed(s, u, fetchImpl)],
  );
  if (newsdataKey) {
    for (const q of NEWSDATA_QUERIES) {
      jobs.push(
        fetchNewsdata(newsdataKey, q, fetchImpl).then((r): [string, Story[]] => [`Newsdata ${Object.values(q).join("")}`, r]),
      );
    }
  }
  const results = await Promise.all(jobs);
  const perSource: Record<string, number> = {};
  const stories: Story[] = [];
  for (const [name, list] of results) {
    perSource[name] = list.length;
    stories.push(...list);
  }
  return { stories, perSource };
}

// ---------------------------------------------------------------------------
// Grouping
// ---------------------------------------------------------------------------

const STOPWORDS = new Set(
  "a an and are as at be by for from has have in into is it its of on or over says say said than that the this to up was were will with after amid new us".split(
    " ",
  ),
);

export function titleWords(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .replace(/[^a-z0-9 ]+/g, " ")
      .split(" ")
      .filter((w) => w.length > 1 && !STOPWORDS.has(w)),
  );
}

function overlap(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / Math.min(a.size, b.size);
}

// Scam warnings and scam cases never go in the brief (your standing rule), whatever the scorer says.
const LEFT_OUT_RE = /\bscam(s|mer|mers|med|ming)?\b|\bphishing\b/i;

/** Drop stories the brief always leaves out. Pure. */
export function dropLeftOut(stories: Story[]): Story[] {
  return stories.filter((s) => !LEFT_OUT_RE.test(s.title));
}

/** Keep stories from the last 36 hours (undated ones are kept). Pure. */
export function dropOld(stories: Story[], now: number): Story[] {
  const cutoff = now - MAX_STORY_AGE_HOURS * 3600_000;
  return stories.filter((s) => s.published === null || s.published >= cutoff);
}

/**
 * Merge reports of the same event (shared words make up at least 60% of the shorter
 * title). Pure. Returns clusters with a coverage hint: outlets, plus 2 for an official source.
 */
export function groupStories(stories: Story[], threshold = 0.6): Cluster[] {
  const groups: { words: Set<string>; c: Omit<Cluster, "id" | "hint"> }[] = [];
  // Word -> groups that contain it, so each story is only compared with groups it shares a word with.
  const index = new Map<string, number[]>();
  for (const s of stories) {
    const words = titleWords(s.title);
    const candidates = new Set<number>();
    for (const w of words) for (const g of index.get(w) ?? []) candidates.add(g);
    let match: (typeof groups)[number] | undefined;
    for (const gi of [...candidates].sort((a, b) => a - b)) {
      const g = groups[gi];
      if (g && Math.min(words.size, g.words.size) >= 3 && overlap(words, g.words) >= threshold) {
        match = g;
        break;
      }
    }
    if (!match) {
      match = { words, c: { title: s.title, summary: s.summary, links: [], sources: [], newest: s.published } };
      groups.push(match);
      for (const w of words) {
        const list = index.get(w);
        if (list) list.push(groups.length - 1);
        else index.set(w, [groups.length - 1]);
      }
    }
    const c = match.c;
    if (s.link && !c.links.some(([, l]) => l === s.link)) c.links.push([s.source, s.link]);
    if (!c.sources.includes(s.source)) c.sources.push(s.source);
    if (!c.summary && s.summary) c.summary = s.summary;
    if (s.published && (!c.newest || s.published > c.newest)) c.newest = s.published;
  }
  return groups.map(({ c }, id) => ({
    ...c,
    id,
    hint: c.sources.length + (c.sources.some((x) => OFFICIAL_SOURCES.has(x.toLowerCase())) ? 2 : 0),
  }));
}

/** The best-covered, newest clusters, so the scoring prompt stays a sensible size. Pure. */
export function capClusters(clusters: Cluster[], max = MAX_CLUSTERS_TO_SCORE): Cluster[] {
  return [...clusters].sort((a, b) => b.hint - a.hint || (b.newest ?? 0) - (a.newest ?? 0)).slice(0, max);
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

export function buildScoringPrompt(profile: string, clusters: Cluster[]): { system: string; user: string } {
  const lines = clusters.map(
    (c) => `${c.id}. ${c.title} | ${c.summary.slice(0, 200)} | outlets: ${c.sources.length}, hint: ${c.hint}`,
  );
  return {
    system: "You are the chief of staff deciding what reaches one person's daily brief. You reply with JSON only.",
    user:
      "Read their profile, then rate the stories below from 1 to 5:\n" +
      "5 = changes their money, career plans or daily life this week\n" +
      "4 = clearly relevant to them, or a major world event\n" +
      "3 = worth one line\n" +
      "1-2 = noise for this person (celebrity, sport, local crime abroad, minor updates)\n" +
      "A higher hint means more outlets or an official source covered it.\n" +
      "Never keep a topic the profile says to leave out. Scam warnings and scam cases always score 1.\n" +
      `Put each story on one desk: ${DESKS.join(", ")}. "Your fields" is for the firms and topics the profile follows.\n\n` +
      "Reply with a JSON list only, and include only stories that score 3 or more. Each object has keys " +
      '"id" (int), "score" (int), "desk" (string) and "why" (under 15 words, why it matters to this person).\n\n' +
      `--- Profile ---\n${profile}\n\n--- Stories ---\n${lines.join("\n")}`,
  };
}

/** Read the scorer's JSON, tolerating code fences and extra text. Pure. */
export function parseScores(text: string): Map<number, { score: number; desk: Desk; why: string }> {
  const out = new Map<number, { score: number; desk: Desk; why: string }>();
  let data: unknown;
  const cleaned = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  try {
    data = JSON.parse(cleaned);
  } catch {
    const m = cleaned.match(/\[[\s\S]*\]/);
    if (!m) return out;
    try {
      data = JSON.parse(m[0]);
    } catch {
      return out;
    }
  }
  if (!Array.isArray(data)) return out;
  for (const row of data as Record<string, unknown>[]) {
    const id = Number(row?.id);
    if (!Number.isInteger(id)) continue;
    const desk = DESKS.includes(row.desk as Desk) ? (row.desk as Desk) : "World";
    out.set(id, { score: Number(row.score) || 0, desk, why: String(row.why ?? "").slice(0, 120) });
  }
  return out;
}

/** Pick the top five, then up to three more per desk. Pure. */
export function selectStories(
  clusters: Cluster[],
  scores: Map<number, { score: number; desk: Desk; why: string }>,
): { top: Scored[]; byDesk: Record<Desk, Scored[]> } {
  const ranked: Scored[] = [];
  for (const c of clusters) {
    const s = scores.get(c.id);
    if (s && s.score >= MIN_SCORE) ranked.push({ ...c, ...s });
  }
  ranked.sort((a, b) => b.score - a.score || b.hint - a.hint);
  const top = ranked.slice(0, TOP_N);
  const byDesk = Object.fromEntries(DESKS.map((d) => [d, [] as Scored[]])) as Record<Desk, Scored[]>;
  for (const c of ranked.slice(TOP_N)) if (byDesk[c.desk].length < PER_DESK) byDesk[c.desk].push(c);
  return { top, byDesk };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** The first paragraphs of an article page. Pure. */
export function articleText(html: string, maxChars = ARTICLE_CHARS): string {
  const parts: string[] = [];
  let length = 0;
  for (const m of html.slice(0, ARTICLE_SCAN_CHARS).matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
    const t = stripTags(m[1] ?? "");
    if (t.length < 40) continue; // skip captions, bylines and buttons
    parts.push(t);
    length += t.length + 1;
    if (length >= maxChars) break;
  }
  return parts.join(" ").slice(0, maxChars);
}

async function fetchArticle(url: string, fetchImpl: FetchLike): Promise<string> {
  if (!/^https?:\/\//.test(url)) return "";
  try {
    const res = await fetchImpl(url, { headers: HEADERS, signal: timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok || !(res.headers.get("content-type") ?? "").includes("html")) return "";
    return articleText(await res.text());
  } catch {
    return "";
  }
}

export async function readArticles(stories: Scored[], fetchImpl: FetchLike = fetch): Promise<Map<number, string>> {
  const entries = await Promise.all(
    stories.map(async (c): Promise<[number, string]> => [c.id, c.links[0] ? await fetchArticle(c.links[0][1], fetchImpl) : ""]),
  );
  return new Map(entries);
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

function storyBlock(c: Scored, article: string): string {
  const links = c.links
    .slice(0, 3)
    .map(([src, link]) => `  link (${src}): ${link}`)
    .join("\n");
  return (
    `[${c.desk}] ${c.title}\n` +
    `  why it was kept: ${c.why}\n` +
    `  summary: ${c.summary}\n` +
    `  article text: ${article || "(not available, use the summary only)"}\n` +
    links
  );
}

export function buildWritingPrompt(
  profile: string,
  top: Scored[],
  byDesk: Record<Desk, Scored[]>,
  articles: Map<number, string>,
  marketLines: string[],
  today: string,
): { system: string; user: string } {
  const topBlocks = top.map((c) => storyBlock(c, articles.get(c.id) ?? "")).join("\n\n");
  const deskBlocks = DESKS.filter((d) => byDesk[d].length)
    .map((d) => `== ${d} ==\n` + byDesk[d].map((c) => storyBlock(c, articles.get(c.id) ?? "")).join("\n\n"))
    .join("\n\n");
  return {
    system: "You write one person's private morning news brief. You are accurate, plain and brief.",
    user:
      `Write today's brief (${today}) for the person in the profile.\n` +
      'Format for Telegram HTML: use only <b>, <i> and <a href="URL">text</a>. No other tags, no markdown, no tables.\n\n' +
      "Layout, in this order, each section starting with its name in <b>bold</b> on its own line:\n" +
      "1. Top of the day: one sentence on the day's main theme, then five numbered items. Each item: what happened, " +
      "with the key number or date; then 'Why it matters to you:' in one sentence; then a link to its source.\n" +
      "2. World, 3. Markets, 4. Singapore, 5. Your fields: one or two sentences per item, each with why it matters to " +
      "this person and a link. Markets also gets two or three sentences on the market data below. Leave out a section with no stories.\n" +
      "6. Watch list: up to four dates or events coming up that the stories mention, one line each. Leave it out if the stories name none.\n" +
      "7. Explainer: two or three sentences explaining one term or idea from today's top story to someone new to finance.\n\n" +
      "Rules:\n" +
      "- Use only facts in the article text, summaries and market data. Never invent numbers, dates or quotes.\n" +
      "- If a claim comes from one side (a government, a company), say who claims it.\n" +
      "- Link each item to one of its given links, and use no other links.\n" +
      "- Never include scam warnings or scam cases.\n" +
      "- Plain, clear sentences. No hype words. No emoji.\n" +
      "- Keep the whole brief under 3,500 characters.\n\n" +
      `--- Profile ---\n${profile}\n\n` +
      `--- Market data ---\n${marketLines.join("\n") || "(not available)"}\n\n` +
      `--- Top stories ---\n${topBlocks}\n\n` +
      `--- More by desk ---\n${deskBlocks || "(none)"}`,
  };
}

const ALLOWED_TAG_RE = /<\/?(?:b|i)>|<a\s+href="(https?:\/\/[^"]+)">|<\/a>/g;

/**
 * Keep <b>, <i> and <a> tags whose address came from our own sources; escape everything else.
 * Telegram never rejects the message, and the model can't add links we didn't give it. Pure.
 */
export function sanitizeTelegramHtml(text: string, allowedLinks: Set<string>): string {
  const out: string[] = [];
  const linkStack: boolean[] = [];
  let last = 0;
  const src = text.replace(/\u0000/g, "");
  for (const m of src.matchAll(ALLOWED_TAG_RE)) {
    const start = m.index ?? 0;
    out.push(escapeHtml(src.slice(last, start)).replace(/&quot;/g, '"'));
    last = start + m[0].length;
    const t = m[0];
    if (t.startsWith("<a")) {
      const ok = allowedLinks.has(m[1] ?? "");
      linkStack.push(ok);
      if (ok) out.push(`<a href="${escapeHtml(m[1] ?? "")}">`);
    } else if (t === "</a>") {
      if (linkStack.pop()) out.push("</a>");
    } else {
      out.push(t);
    }
  }
  out.push(escapeHtml(src.slice(last)).replace(/&quot;/g, '"'));
  let safe = out.join("");
  safe += "</a>".repeat(linkStack.filter(Boolean).length);
  for (const t of ["b", "i"]) {
    const missing = (safe.match(new RegExp(`<${t}>`, "g"))?.length ?? 0) - (safe.match(new RegExp(`</${t}>`, "g"))?.length ?? 0);
    if (missing > 0) safe += `</${t}>`.repeat(missing);
  }
  return safe;
}

/** Split on paragraph breaks so each part fits one Telegram message. Pure. */
export function splitBrief(text: string, limit = 4000): string[] {
  const parts: string[] = [];
  let current = "";
  for (let para of text.split("\n\n")) {
    const candidate = current ? `${current}\n\n${para}` : para;
    if (candidate.length <= limit) {
      current = candidate;
      continue;
    }
    if (current) parts.push(current);
    while (para.length > limit) {
      parts.push(para.slice(0, limit));
      para = para.slice(limit);
    }
    current = para;
  }
  if (current) parts.push(current);
  return parts;
}

/** Headlines only, ranked by coverage, for when no AI model answers. Pure. */
export function fallbackBrief(clusters: Cluster[], today: string, n = 8): string {
  const ranked = [...clusters].sort((a, b) => b.hint - a.hint).slice(0, n);
  const lines = [
    `<b>Daily brief, ${escapeHtml(today)}</b>`,
    "",
    "The AI summary isn't available today, so here are the most-covered headlines:",
  ];
  ranked.forEach((c, i) => {
    const title = escapeHtml(c.title);
    lines.push(c.links[0] ? `${i + 1}. <a href="${escapeHtml(c.links[0][1])}">${title}</a>` : `${i + 1}. ${title}`);
  });
  return lines.join("\n");
}

export function briefDate(now: Date): string {
  return now.toLocaleDateString("en-GB", {
    timeZone: "Asia/Singapore",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

// ---------------------------------------------------------------------------
// Putting it together
// ---------------------------------------------------------------------------

export type AskFn = (prompt: { system: string; user: string; maxTokens?: number }) => Promise<
  { ok: true; text: string; provider: string } | { ok: false; why: string }
>;

export interface BriefResult {
  parts: string[];
  usedAi: boolean;
  models: string[];
  storyCount: number;
  perSource: Record<string, number>;
  note?: string;
}

export interface Collected {
  clusters: Cluster[];
  perSource: Record<string, number>;
}

/** Step 1 (7:55 am run): collect, drop old stories, group and keep the best-covered 80. */
export async function collectClusters(newsdataKey: string | undefined, now: Date, fetchImpl: FetchLike = fetch): Promise<Collected> {
  const { stories, perSource } = await collectStories(newsdataKey, fetchImpl);
  return { clusters: capClusters(groupStories(dropLeftOut(dropOld(stories, now.getTime())))), perSource };
}

/** Both steps in one go (used when no collected stories are saved, and in tests). */
export async function generateBrief(opts: {
  ask: AskFn;
  profile: string;
  newsdataKey?: string;
  marketLines?: () => Promise<string[]>;
  now?: Date;
  fetchImpl?: FetchLike;
}): Promise<BriefResult> {
  const now = opts.now ?? new Date();
  const collected = await collectClusters(opts.newsdataKey, now, opts.fetchImpl ?? fetch);
  return writeBrief({ ...opts, ...collected, now });
}

/** Step 2 (8:00 am run): score, read the top stories, write and clean the brief. */
export async function writeBrief(opts: {
  ask: AskFn;
  profile: string;
  clusters: Cluster[];
  perSource: Record<string, number>;
  marketLines?: () => Promise<string[]>;
  now?: Date;
  fetchImpl?: FetchLike;
}): Promise<BriefResult> {
  const now = opts.now ?? new Date();
  const fetchImpl = opts.fetchImpl ?? fetch;
  const today = briefDate(now);
  const header = `<b>Daily brief, ${escapeHtml(today)}</b>`;
  const { clusters, perSource } = opts;
  if (!clusters.length) {
    return { parts: [`${header}\n\nNo news sources answered today.`], usedAi: false, models: [], storyCount: 0, perSource, note: "no stories" };
  }

  const models: string[] = [];
  const scoring = await opts.ask({ ...buildScoringPrompt(opts.profile, clusters), maxTokens: 4096 });
  if (!scoring.ok) return fallback(`scoring failed: ${scoring.why}`);
  models.push(scoring.provider);
  const { top, byDesk } = selectStories(clusters, parseScores(scoring.text));
  if (!top.length) return fallback("the scorer kept no stories");

  const [articles, marketLines] = await Promise.all([
    readArticles(top, fetchImpl),
    opts.marketLines ? opts.marketLines().catch(() => []) : Promise.resolve([] as string[]),
  ]);
  const writing = await opts.ask({
    ...buildWritingPrompt(opts.profile, top, byDesk, articles, marketLines, today),
    maxTokens: 8192,
  });
  if (!writing.ok) return fallback(`writing failed: ${writing.why}`);
  models.push(writing.provider);

  const kept = [...top, ...DESKS.flatMap((d) => byDesk[d])];
  const allowed = new Set(kept.flatMap((c) => c.links.map(([, l]) => l)));
  const body = sanitizeTelegramHtml(writing.text, allowed);
  return { parts: splitBrief(`${header}\n\n${body}`), usedAi: true, models, storyCount: clusters.length, perSource };

  function fallback(note: string): BriefResult {
    return { parts: splitBrief(fallbackBrief(clusters, today)), usedAi: false, models, storyCount: clusters.length, perSource, note };
  }
}
