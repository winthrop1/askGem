/**
 * Model lanes. Every request goes to one lane, and each lane has its own free models in order:
 *   light: chat, definitions, quick facts, follow-ups
 *   heavy: research, comparisons, "explain why", current events
 *   brief: the daily brief
 * The lane is picked with simple rules, so sorting costs no AI call.
 */
import {
  geminiProvider,
  groqProvider,
  workersAiProvider,
  type AiBinding,
  type FetchLike,
  type Provider,
} from "./llm";

export type Lane = "light" | "heavy" | "brief";

export const DEFAULT_LANES: Record<Lane, string> = {
  light: "gemini:gemini-3.5-flash-lite,workers-ai:@cf/qwen/qwen3-30b-a3b-fp8",
  heavy:
    "groq:openai/gpt-oss-120b,gemini:gemini-3.8-flash,workers-ai:@cf/openai/gpt-oss-120b,gemini:gemini-3.5-flash-lite",
  brief: "gemini:gemini-3.8-flash,groq:openai/gpt-oss-120b,workers-ai:@cf/openai/gpt-oss-120b",
};

/** gemini-3.8-flash allows about 20 free requests a day; questions stop at 15 so the brief keeps its 2. */
export const DEFAULT_CAPS = "gemini-3.8-flash=15";

const RESEARCH_WORDS = [
  "compare", "comparison", "versus", "vs", "pros and cons", "analyse", "analyze", "analysis", "explain why",
  "why does", "why do", "why is", "how does", "how do", "step by step", "in detail", "detailed", "research",
  "summarise", "summarize", "summary of", "impact", "implications", "should i", "difference between",
  "deep dive", "breakdown", "break down", "evaluate", "review",
];
const RESEARCH_RE = new RegExp(`\\b(${RESEARCH_WORDS.map((w) => w.replace(/ /g, "\\s+")).join("|")})\\b`, "i");
const LINK_RE = /https?:\/\/\S+/i;
export const HEAVY_WORD_COUNT = 25;

/** Free, instant lane choice for a question (no model call). */
export function pickLane(question: string): "light" | "heavy" {
  const words = question.trim().split(/\s+/).filter(Boolean).length;
  const questionMarks = (question.match(/\?/g) ?? []).length;
  if (RESEARCH_RE.test(question)) return "heavy";
  if (words > HEAVY_WORD_COUNT) return "heavy";
  if (questionMarks > 1) return "heavy";
  if (LINK_RE.test(question)) return "heavy";
  return "light";
}

export interface ProviderSpec {
  kind: "gemini" | "groq" | "workers-ai";
  model: string;
}

/** "gemini:gemini-3.5-flash-lite,groq:openai/gpt-oss-120b" -> specs. Unknown kinds are dropped. */
export function parseSpecs(list: string): ProviderSpec[] {
  return list
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const i = s.indexOf(":");
      return { kind: s.slice(0, i), model: s.slice(i + 1) } as ProviderSpec;
    })
    .filter((s) => (s.kind === "gemini" || s.kind === "groq" || s.kind === "workers-ai") && s.model.length > 0);
}

/** "gemini-3.8-flash=15,groq:openai/gpt-oss-120b=90" -> { model: cap }. */
export function parseCaps(list: string): Record<string, number> {
  const caps: Record<string, number> = {};
  for (const part of list.split(",")) {
    const [name, n] = part.split("=").map((x) => x.trim());
    if (name && n && Number.isFinite(Number(n))) caps[name] = Number(n);
  }
  return caps;
}

export interface LaneEnv {
  GEMINI_API_KEY: string;
  GROQ_API_KEY?: string;
  AI?: AiBinding;
  LIGHT_MODELS?: string;
  HEAVY_MODELS?: string;
  BRIEF_MODELS?: string;
  MODEL_DAILY_CAPS?: string;
}

export function laneList(env: LaneEnv, lane: Lane): string {
  const set = { light: env.LIGHT_MODELS, heavy: env.HEAVY_MODELS, brief: env.BRIEF_MODELS }[lane];
  return set?.trim() || DEFAULT_LANES[lane];
}

/**
 * The providers for a lane, in order. Providers without a key are skipped. In the light and
 * heavy lanes, a model that reached its daily cap is skipped too; the brief lane ignores caps,
 * because the caps exist to keep room for the brief.
 */
export function providersForLane(
  env: LaneEnv,
  lane: Lane,
  callsToday: Record<string, number> = {},
  fetchImpl: FetchLike = fetch,
): Provider[] {
  const caps = parseCaps(env.MODEL_DAILY_CAPS ?? DEFAULT_CAPS);
  const out: Provider[] = [];
  for (const spec of parseSpecs(laneList(env, lane))) {
    const cap = caps[spec.model];
    if (lane !== "brief" && cap !== undefined && (callsToday[providerName(spec)] ?? 0) >= cap) continue;
    if (spec.kind === "gemini" && env.GEMINI_API_KEY) out.push(geminiProvider(env.GEMINI_API_KEY, spec.model, fetchImpl));
    if (spec.kind === "groq" && env.GROQ_API_KEY) out.push(groqProvider(env.GROQ_API_KEY, spec.model, fetchImpl));
    if (spec.kind === "workers-ai" && env.AI) out.push(workersAiProvider(env.AI, spec.model));
  }
  return out;
}

/** The provider name as llm.ts reports it, so counts line up with caps. */
export function providerName(spec: ProviderSpec): string {
  if (spec.kind === "groq") return `groq:${spec.model}`;
  if (spec.kind === "workers-ai") return `workers-ai:${spec.model}`;
  return spec.model;
}

/** A lane's model order as text, for /status and /health. */
export function laneSummary(env: LaneEnv, lane: Lane): string {
  return parseSpecs(laneList(env, lane))
    .map((s) => providerName(s))
    .join(" → ");
}
