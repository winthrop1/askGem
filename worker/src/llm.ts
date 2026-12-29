/**
 * The AI layer: each provider is tried in turn, with a time limit, until one gives a real answer.
 * Every failure is classified (quota, gone, busy, timeout, empty, config, other) so the bot can
 * tell the group what happened in one line and alert the owner only when it matters.
 */
import type { FailKind, Prompt } from "./text";

export class LlmError extends Error {
  constructor(
    public kind: FailKind,
    public provider: string,
    message: string,
    public status?: number,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

export interface Provider {
  name: string;
  call(prompt: Prompt, signal: AbortSignal): Promise<string>;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** A 429 is a daily limit only when Google says so; otherwise it is the per-minute limit. */
export function classifyStatus(status: number, body = ""): FailKind {
  if (status === 429) return /per[ _-]?day/i.test(body) ? "quota" : "rate";
  if (status === 404) return "gone";
  if (status === 408 || status === 500 || status === 502 || status === 503 || status === 504) return "busy";
  if (status === 400 || status === 401 || status === 403) return "config";
  return "other";
}

async function failFromResponse(provider: string, res: Response): Promise<never> {
  let detail = "";
  try {
    detail = await res.text();
  } catch {
    /* ignore */
  }
  throw new LlmError(classifyStatus(res.status, detail), provider, `HTTP ${res.status}: ${detail.slice(0, 300)}`, res.status);
}

const MAX_OUTPUT_TOKENS = 4096; // thinking tokens count against this too

/** Google Gemini through the REST API. No Google Search tool: search is done by Tavily instead. */
export function geminiProvider(apiKey: string, model: string, fetchImpl: FetchLike = fetch): Provider {
  const name = model;
  return {
    name,
    async call(prompt, signal) {
      const body: Record<string, unknown> = {
        systemInstruction: { parts: [{ text: prompt.system }] },
        contents: [{ role: "user", parts: [{ text: prompt.user }] }],
        generationConfig: { temperature: 0.3, maxOutputTokens: prompt.maxTokens ?? MAX_OUTPUT_TOKENS },
      };
      const send = () =>
        fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify(body),
          signal,
        });
      const config = body.generationConfig as Record<string, unknown>;
      if (prompt.thinking) config.thinkingConfig = { thinkingLevel: prompt.thinking };
      let res = await send();
      // A model that doesn't take a thinking level is asked again without one.
      if (res.status === 400 && prompt.thinking && /thinking/i.test(await res.clone().text())) {
        delete config.thinkingConfig;
        res = await send();
      }
      if (!res.ok) await failFromResponse(name, res);
      const data = (await res.json()) as GeminiResponse;
      const text = geminiText(data);
      if (!text) {
        const reason = data.promptFeedback?.blockReason ?? data.candidates?.[0]?.finishReason ?? "no text";
        throw new LlmError("empty", name, `empty answer (${reason})`);
      }
      return text;
    },
  };
}

interface GeminiResponse {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
}

export function geminiText(data: GeminiResponse): string {
  const parts = data.candidates?.[0]?.content?.parts ?? [];
  return parts
    .filter((p) => typeof p.text === "string" && !p.thought)
    .map((p) => p.text)
    .join("")
    .trim();
}

export interface Failure {
  provider: string;
  kind: FailKind;
  message: string;
}

export type AskResult =
  | { ok: true; text: string; provider: string; failures: Failure[]; ms: number }
  | { ok: false; failures: Failure[]; ms: number };

export interface AskOptions {
  /** Total time for all attempts. */
  totalMs?: number;
  /** Longest single attempt. */
  perAttemptMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Try each provider in order. A "busy" error gets one quick retry on the same provider;
 * every other failure moves straight on to the next provider.
 */
export async function askWithFallback(providers: Provider[], prompt: Prompt, opts: AskOptions = {}): Promise<AskResult> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? defaultSleep;
  const totalMs = opts.totalMs ?? 24_000;
  const perAttemptMs = opts.perAttemptMs ?? 15_000;
  const start = now();
  const failures: Failure[] = [];

  for (const provider of providers) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const remaining = totalMs - (now() - start);
      if (remaining < 1_000) {
        failures.push({ provider: provider.name, kind: "timeout", message: "no time left" });
        return { ok: false, failures, ms: now() - start };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(perAttemptMs, remaining));
      try {
        const text = await provider.call(prompt, controller.signal);
        if (prompt.accept && !prompt.accept(text)) throw new LlmError("empty", provider.name, "unreadable answer");
        return { ok: true, text, provider: provider.name, failures, ms: now() - start };
      } catch (err) {
        const f = toFailure(provider.name, err, controller.signal.aborted);
        failures.push(f);
        if (f.kind === "busy" && attempt === 0) {
          await sleep(1_000);
          continue;
        }
        break;
      } finally {
        clearTimeout(timer);
      }
    }
  }
  return { ok: false, failures, ms: now() - start };
}

function toFailure(provider: string, err: unknown, aborted: boolean): Failure {
  if (err instanceof LlmError) return { provider, kind: err.kind, message: err.message };
  if (aborted) return { provider, kind: "timeout", message: "timed out" };
  return { provider, kind: "other", message: err instanceof Error ? err.message : String(err) };
}

/**
 * The one kind to show the group when every provider failed. If every provider hit its
 * daily limit, that's "quota"; otherwise the last failure decides.
 */
export function overallKind(failures: Failure[]): FailKind {
  if (!failures.length) return "other";
  if (failures.every((f) => f.kind === "quota")) return "quota";
  if (failures.some((f) => f.kind === "rate")) return "rate";
  const last = failures[failures.length - 1];
  return last ? last.kind : "other";
}
