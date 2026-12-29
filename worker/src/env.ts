import type { AskGemStore } from "./state";

/** Settings and bindings the Worker receives. Secrets come from `wrangler secret put`. */
export interface Env {
  /** The one Durable Object that holds all saved state and runs the scheduled jobs. */
  STORE: DurableObjectNamespace<AskGemStore>;
  /** Incoming Telegram updates wait here for the answer step. */
  QUESTIONS: Queue<unknown>;
  TELEGRAM_BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
  OWNER_ID: string;
  GEMINI_API_KEY: string;
  TAVILY_API_KEY?: string;
  COINGECKO_API_KEY?: string;
  NEWSDATA_API_KEY?: string;
  /** Lets you build or post the brief by hand (POST /llm/brief/build and /run). */
  BRIEF_TOKEN?: string;
  /** Where the brief and breaking alerts go: a chat id. Empty = your private chat with the bot. */
  BRIEF_CHAT_ID?: string;
  /** Gemini model names, comma-separated, tried in order. */
  NEWS_MODELS?: string;
  CHAT_MODELS?: string;
  /** Free requests per day for each news model, and how many of those are kept for the brief. */
  NEWS_DAILY_LIMIT?: string;
  BRIEF_RESERVE?: string;
  /** "off" (default) or "all": add a line naming the model under answers. */
  SHOW_MODEL?: string;
  /** Web searches a day for questions, and for each brief. */
  SEARCH_DAILY_LIMIT?: string;
  BRIEF_SEARCH_LIMIT?: string;
  /** A story needs this score out of 10 to be sent as breaking news. */
  ALERT_MIN_SCORE?: string;
}

export function ownerId(env: Env): number {
  return Number(env.OWNER_ID || "0");
}

export function newsChat(env: Env): string {
  return env.BRIEF_CHAT_ID || env.OWNER_ID;
}
