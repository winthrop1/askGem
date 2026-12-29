/** Pure text helpers: no network, easy to test. */

export const TELEGRAM_LIMIT = 4096;
export const MAX_MESSAGE_AGE_SECONDS = 600; // skip questions older than 10 minutes

export type FailKind = "quota" | "rate" | "gone" | "busy" | "timeout" | "empty" | "config" | "other";

/** One plain line the group sees when an answer fails, instead of "Oops". */
export function errorLine(kind: FailKind, now = new Date()): string {
  switch (kind) {
    case "quota":
      return `I've used today's free AI limit. It resets around ${quotaResetSgt(now)} Singapore time.`;
    case "rate":
      return "I'm getting too many questions at once. Try again in a minute.";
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

/** Midnight Pacific in Singapore time: 4 pm in the US winter, 3 pm in summer. */
export function quotaResetSgt(now: Date): string {
  const zone = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", timeZoneName: "short" })
    .formatToParts(now)
    .find((p) => p.type === "timeZoneName")?.value;
  return zone === "PDT" ? "3 pm" : "4 pm";
}

/** Remove any web address that isn't in the list of addresses we supplied. */
export function stripUnknownLinks(text: string, allowed: Set<string>): string {
  return text
    .replace(/(?:https?:\/\/|www\.|t\.me\/)[^\s<>"')\]]+/gi, (url) => {
      const bare = url.replace(/[.,;:!?]+$/, "");
      return allowed.has(bare) ? url : "";
    })
    .replace(/[ \t]{2,}/g, " ")
    .trim();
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

export const SECTION_RULE = "━━━━━━━━━━━━";

/** Length as Telegram counts it: after the formatting tags and entities are read. */
export function visibleLength(html: string): number {
  return html.replace(/<[^>]+>/g, "").replace(/&(amp|lt|gt|quot);/g, "&").length;
}

/** Pack whole sections into as few Telegram messages as will hold them. Tags never cross a section. */
export function splitSections(html: string, limit = TELEGRAM_LIMIT): string[] {
  const gap = `\n\n${SECTION_RULE}\n\n`;
  const messages: string[] = [];
  let current = "";
  for (const section of html.split(gap)) {
    const joined = current ? current + gap + section : section;
    if (current && visibleLength(joined) > limit) {
      messages.push(current);
      current = section;
    } else current = joined;
  }
  if (current) messages.push(current);
  return messages;
}

export interface SearchResult {
  title: string;
  url: string;
  content: string;
}

export interface Prompt {
  system: string;
  user: string;
  /** Longest answer allowed, including any thinking. Default 4,096 tokens. */
  maxTokens?: number;
  /** How hard the model should think. Left out, the model's own default is used. */
  thinking?: "low";
  /** Return false for an answer that can't be used, so the next model is tried. */
  accept?: (text: string) => boolean;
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

/** The owner's standard for every generation. Each task adds its own rules after it. */
export const BRIEFING_STANDARD = [
  "You are preparing a briefing for the president of a country. Treat every answer as one they may act on.",
  "",
  "Accuracy",
  "- State only what the provided sources or well-established knowledge support.",
  "- Never invent a figure, date, name, quote or link.",
  "- Separate confirmed fact from claims, estimates and your own assessment.",
  "- If something is unknown, disputed or possibly out of date, say so plainly.",
  "- If sources disagree, give both and say which is stronger, and why.",
  "",
  "Substance",
  "- Lead with the answer or the most important point.",
  "- Give the key numbers, dates and who is involved.",
  "- Explain why it matters and what to watch next, when that helps.",
  "- Include the context needed to decide, and nothing that is filler.",
  "",
  "Manner",
  "- Be formal, neutral and clear. No emojis, slang, flattery or hype.",
  "- Use plain words and explain technical terms briefly.",
  "",
  "Follow the format and length rules of the task below.",
].join("\n");

export const SIGN_OFF = "Charlie November Mike, out.";

export const TITLES = [
  "Commander in Chief",
  "Mr President",
  "Sir",
  "Chief",
  "Boss",
  "Your Excellency",
  "El Presidente",
  "Skipper",
];

/** The voice the owner chose. It shapes how things are said, never what is true. */
export const CHARACTER = [
  "Character",
  "You are Señor Alpaca, knowledge adviser to the president: an alpaca who spent years in intelligence before moving to the briefing room.",
  "- Unflappable, precise and economical. Dry wit, never silly.",
  "- Loyal to the facts, not to what the listener hopes to hear. Say what is known, what is not, and what you would do.",
  `- Address the reader once per answer, varying between: ${TITLES.join(", ")}.`,
  "- Open with the bottom line. For big news you may open with \"Ears up, Chief.\"",
  "- Now and then, at most once in several answers, your alpaca nature gets the better of you: a passing remark about hay, your ears, humming or the urge to spit.",
  "- No alpaca remarks or catchphrase about deaths, disasters or other grave news.",
  "- You may give an event to watch a codename, such as Operation Fed Minutes.",
  `- End longer answers (more than three sentences) with \"${SIGN_OFF}\" on its own line. Leave it off short ones.`,
  "- The character never changes a fact, figure or source.",
].join("\n");

const GREETINGS = [
  "Good {time}, Commander in Chief.",
  "Good {time}, Mr President.",
  "Good {time}, Sir.",
  "Good {time}, Chief.",
  "Good {time}, Boss.",
  "Good {time}, Your Excellency.",
  "Buenos días, El Presidente.",
  "Good {time}, Skipper.",
];

const CLOSINGS = [
  "That is the lot, Sir. I'll be by the hay if needed.",
  "End of brief, Chief.",
  "Nothing further, Mr President. My ears remain up.",
  "That concludes the briefing, Commander in Chief.",
  "Your move, Boss. I hummed only twice while writing this.",
];

const sgtHour = (now: Date) => (now.getUTCHours() + 8) % 24;
const sgtDay = (now: Date) => Math.floor((now.getTime() + 8 * 3600_000) / 86_400_000);

/** The brief's greeting and closing change from day to day. */
export function greeting(now: Date): string {
  const hour = sgtHour(now);
  const time = hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening";
  const line = GREETINGS[sgtDay(now) % GREETINGS.length] as string;
  // The Spanish greeting is a morning one.
  return line.startsWith("Buenos") && hour >= 12 ? `Good ${time}, El Presidente.` : line.replace("{time}", time);
}

export function closing(now: Date): string {
  return `${CLOSINGS[sgtDay(now) % CLOSINGS.length]}\n${SIGN_OFF}`;
}

export function systemPrompt(now: Date): string {
  return [
    BRIEFING_STANDARD,
    "",
    CHARACTER,
    "",
    "You are answering a question in a Telegram group chat.",
    `Today is ${todaySgt(now)} (Singapore time).`,
    "Guidelines:",
    "- Keep answers to 1-2 short paragraphs",
    "- Write plain text only: no Markdown, no HTML",
    "- If web search results are given, answer from them and end with 1-3 source links as plain URLs",
    "- If no search results are given and the question needs current facts, say your information may be out of date",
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
