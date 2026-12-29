/**
 * Which Gemini models answer what.
 *   news:  news and current-events questions, and breaking-news scoring
 *   chat:  everything else
 *   brief: the daily brief (the news models, including the requests kept back for it,
 *          then the chat models so it isn't left as bare headlines)
 * The lane is picked with simple rules, so sorting costs no AI call.
 */
import { LlmError, geminiProvider, type FetchLike, type Provider } from "./llm";
import { needsSearch } from "./search";
import { addCalls, getCalls, type Store } from "./store";

export type Lane = "news" | "chat" | "brief";

export const DEFAULT_NEWS_MODELS = "gemini-4-hydrogen,gemini-helium,gemini-3.8-flash";
export const DEFAULT_CHAT_MODELS = "gemini-3.5-flash-lite";

/** Free, instant lane choice for a question (no model call). */
export function pickLane(question: string): "news" | "chat" {
  return needsSearch(question) ? "news" : "chat";
}

export interface LaneEnv {
  GEMINI_API_KEY: string;
  NEWS_MODELS?: string;
  CHAT_MODELS?: string;
  NEWS_DAILY_LIMIT?: string;
  BRIEF_RESERVE?: string;
}

export function laneModels(env: LaneEnv, lane: Lane): string[] {
  const set = lane === "chat" ? env.CHAT_MODELS : env.NEWS_MODELS;
  return (set?.trim() || (lane === "chat" ? DEFAULT_CHAT_MODELS : DEFAULT_NEWS_MODELS))
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
}

/** Calls a day each news model allows this lane. Only the brief may use the reserved ones. */
export function laneLimit(env: LaneEnv, lane: Lane): number {
  if (lane === "chat") return Infinity;
  const limit = Number(env.NEWS_DAILY_LIMIT || "20");
  return lane === "brief" ? limit : limit - Number(env.BRIEF_RESERVE || "2");
}

/**
 * The providers for a lane, in order, leaving out models that are used up for the day.
 * Every attempt is counted, answered or not, because Google counts it too.
 */
export async function providersForLane(
  env: LaneEnv,
  store: Store,
  lane: Lane,
  now = new Date(),
  fetchImpl: FetchLike = fetch,
): Promise<Provider[]> {
  if (!env.GEMINI_API_KEY) return [];
  const calls = await getCalls(store, now);
  const limit = laneLimit(env, lane);
  const chat = laneModels(env, "chat");
  const models = lane === "brief" ? [...new Set([...laneModels(env, lane), ...chat])] : laneModels(env, lane);
  return models
    .filter((model) => chat.includes(model) || (calls[model] ?? 0) < limit)
    .map((model) => {
      const inner = geminiProvider(env.GEMINI_API_KEY, model, fetchImpl);
      return {
        name: model,
        async call(prompt, signal) {
          await addCalls(store, now, model);
          try {
            return await inner.call(prompt, signal);
          } catch (err) {
            // Google says today's quota is gone: stop trying this model until it resets.
            if (err instanceof LlmError && err.kind === "quota" && !chat.includes(model)) {
              await addCalls(store, now, model, Number(env.NEWS_DAILY_LIMIT || "20"));
            }
            throw err;
          }
        },
      };
    });
}

/** A lane's model order as text, for /status and /health. */
export function laneSummary(env: LaneEnv, lane: Lane): string {
  return laneModels(env, lane).join(" → ");
}
