/** Pure text helpers: no network, easy to test. */

export const TELEGRAM_LIMIT = 4096;
export const MAX_MESSAGE_AGE_SECONDS = 600; // skip questions older than 10 minutes

export type FailKind = "quota" | "gone" | "busy" | "timeout" | "empty" | "config" | "other";

/** One plain line the group sees when an answer fails, instead of "Oops". */
export function errorLine(kind: FailKind): string {
  switch (kind) {
    case "quota":
      return "I've used today's free AI limit. It resets around 4 pm Singapore time.";
    case "busy":
      return "The AI service is busy right now. Try again in a minute.";
    case "timeout":
      return "That took too long. Try again, or ask a shorter question.";
    case "empty":
      return "I couldn't put an answer together. Try rewording it.";
    case "gone":
    case "config":
      return "Something in my setup needs fixing. I've told the owner.";
    default:
      return "Something went wrong on my side. I've told the owner.";
  }
}

export const SEARCH_USED_UP_NOTE =
  "(Today's free web search is used up, so this answer is from the AI's own knowledge.)";
export const SEARCH_FAILED_NOTE = "(Web search didn't work just now, so this answer is from the AI's own knowledge.)";

/** True when a Telegram message (date in seconds) is too old to answer. */
export function isStale(messageDateSec: number, nowMs: number, maxAgeSec = MAX_MESSAGE_AGE_SECONDS): boolean {
  return nowMs / 1000 - messageDateSec > maxAgeSec;
}

export function mentionsBot(text: string, username: string): boolean {
  if (!username) return false;
  return text.toLowerCase().includes(`@${username.toLowerCase()}`);
}

export function stripMention(text: string, username: string): string {
  if (!username) return text.trim();
  const re = new RegExp(`@${username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "gi");
  return text.replace(re, "").replace(/\s{2,}/g, " ").trim();
}

/** Split a reply into Telegram-sized pieces, preferring paragraph, line, then word breaks. */
export function splitMessage(text: string, limit = TELEGRAM_LIMIT): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = window.lastIndexOf("\n\n");
    if (cut < limit / 2) cut = window.lastIndexOf("\n");
    if (cut < limit / 2) cut = window.lastIndexOf(" ");
    if (cut <= 0) cut = limit;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

export interface SearchResult {
  title: string;
  url: string;
  content: string;
}

export interface Prompt {
  system: string;
  user: string;
  /** Longest answer allowed, including any thinking. Default 2,048 tokens. */
  maxTokens?: number;
}

/** Today's date in Singapore, e.g. "Monday, 28 December 2026". */
export function todaySgt(now: Date): string {
  return now.toLocaleDateString("en-GB", {
    timeZone: "Asia/Singapore",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

export function systemPrompt(now: Date): string {
  return [
    "You are a friendly and helpful AI assistant in a Telegram group chat.",
    `Today is ${todaySgt(now)} (Singapore time).`,
    "Guidelines:",
    "- Be casual and conversational, like chatting with a friend",
    "- Use occasional emojis (1-2 per response) to keep things friendly",
    "- Keep answers to 1-2 short paragraphs",
    "- Be direct and helpful, get to the point",
    "- Write plain text only: no Markdown, no HTML",
    "- If web search results are given, answer from them and end with 1-3 source links as plain URLs",
    "- If no search results are given and the question needs current facts, say your information may be out of date",
    "- Stay respectful and inclusive",
  ].join("\n");
}

export function buildPrompt(
  question: string,
  history: string[],
  results: SearchResult[] | null,
  now: Date,
): Prompt {
  const parts: string[] = ["--- Recent conversation ---"];
  parts.push(...(history.length ? history : ["(No previous conversation)"]));
  if (results && results.length) {
    parts.push("", "--- Web search results ---");
    results.forEach((r, i) => {
      parts.push(`[${i + 1}] ${r.title}\n${r.url}\n${r.content}`);
    });
  }
  parts.push("", "--- Current message ---", `User: ${question}`);
  return { system: systemPrompt(now), user: parts.join("\n") };
}
