import type { AiBinding } from "./llm";

/** Settings and bindings the Worker receives. Secrets come from `wrangler secret put`. */
export interface Env {
  ASKGEM_KV: KVNamespace;
  /** Workers AI binding (free models, no key). */
  AI?: AiBinding;
  TELEGRAM_BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
  OWNER_ID: string;
  GEMINI_API_KEY: string;
  GROQ_API_KEY?: string;
  TAVILY_API_KEY?: string;
  COINGECKO_API_KEY?: string;
  NEWSDATA_API_KEY?: string;
  /** Lets you run the brief by hand (POST /llm/brief/run) or call the brief lane (POST /llm/brief). */
  BRIEF_TOKEN?: string;
  /** Where the 8 am brief is posted: a group's chat id. Empty = your private chat with the bot. */
  BRIEF_CHAT_ID?: string;
  /** Model lists per lane, as kind:model, comma-separated. */
  LIGHT_MODELS?: string;
  HEAVY_MODELS?: string;
  BRIEF_MODELS?: string;
  /** Daily caps for questions, as model=number, comma-separated. The brief ignores them. */
  MODEL_DAILY_CAPS?: string;
  /** "off" (default), "heavy" or "all": add a line naming the model under answers. */
  SHOW_MODEL?: string;
  SEARCH_DAILY_LIMIT?: string;
}

export function ownerId(env: Env): number {
  return Number(env.OWNER_ID || "0");
}
