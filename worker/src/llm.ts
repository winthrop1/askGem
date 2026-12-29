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

export function classifyStatus(status: number): FailKind {
  if (status === 429) return "quota";
  if (status === 404) return "gone";
  if (status === 408 || status === 500 || status === 502 || status === 503 || status === 504) return "busy";
  if (status === 400 || status === 401 || status === 403) return "config";
  return "other";
}

async function failFromResponse(provider: string, res: Response): Promise<never> {
  let detail = "";
  try {
    detail = (await res.text()).slice(0, 300);
  } catch {
    /* ignore */
  }
  throw new LlmError(classifyStatus(res.status), provider, `HTTP ${res.status}: ${detail}`, res.status);
}

const MAX_OUTPUT_TOKENS = 2048; // room for any thinking tokens plus a full answer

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
      // 2.5 Flash and Pro think by default and the thinking uses up the output budget.
      // Switch it off where the model allows it (2.5 Flash-Lite already has it off).
      if (model.startsWith("gemini-2.5-flash") && !model.includes("lite")) {
        (body.generationConfig as Record<string, unknown>).thinkingConfig = { thinkingBudget: 0 };
      }
      const res = await fetchImpl(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify(body),
          signal,
        },
      );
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

/** Groq's free tier, through its OpenAI-compatible API. */
export function groqProvider(apiKey: string, model: string, fetchImpl: FetchLike = fetch): Provider {
  const name = `groq:${model}`;
  return {
    name,
    async call(prompt, signal) {
      const res = await fetchImpl("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          temperature: 0.3,
          max_completion_tokens: prompt.maxTokens ?? MAX_OUTPUT_TOKENS,
          messages: [
            { role: "system", content: prompt.system },
            { role: "user", content: prompt.user },
          ],
        }),
        signal,
      });
      if (!res.ok) await failFromResponse(name, res);
      const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      const text = (data.choices?.[0]?.message?.content ?? "").trim();
      if (!text) throw new LlmError("empty", name, "empty answer");
      return text;
    },
  };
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
  /** Total time for all attempts. Workers keeps background work alive for 30 s after replying to Telegram. */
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
  const last = failures[failures.length - 1];
  return last ? last.kind : "other";
}

/** Cloudflare's own Workers AI: no key or extra account, 10,000 free Neurons a day on the free plan. */
export interface AiBinding {
  run(model: string, inputs: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
}

export function workersAiProvider(ai: AiBinding, model: string): Provider {
  const name = `workers-ai:${model}`;
  return {
    name,
    async call(prompt, signal) {
      let out: unknown;
      try {
        out = await Promise.race([
          ai.run(
            model,
            // gpt-oss models on Workers AI take the Responses API shape; the others take chat messages.
            model.includes("gpt-oss")
              ? { instructions: prompt.system, input: prompt.user, max_output_tokens: prompt.maxTokens ?? 1024 }
              : {
                  messages: [
                    { role: "system", content: prompt.system },
                    { role: "user", content: prompt.user },
                  ],
                  max_tokens: prompt.maxTokens ?? 1024,
                  temperature: 0.3,
                },
          ),
          new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
        ]);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (signal.aborted) throw err;
        // The free daily Neuron allowance is used up, or the model is unknown.
        if (/neuron|limit|quota|capacity|429/i.test(msg)) throw new LlmError("quota", name, msg);
        if (/not found|no such model|invalid model/i.test(msg)) throw new LlmError("gone", name, msg);
        throw new LlmError("other", name, msg);
      }
      const text = workersAiText(out);
      if (!text) throw new LlmError("empty", name, "empty answer");
      return text;
    },
  };
}

/**
 * Workers AI models answer as { response }, in the OpenAI chat format, or (gpt-oss) in the
 * Responses API format. Drop any <think> block.
 */
export function workersAiText(out: unknown): string {
  const o = out as {
    response?: unknown;
    choices?: { message?: { content?: string } }[];
    output?: { type?: string; content?: { type?: string; text?: string }[] }[];
  };
  let raw = "";
  if (typeof o?.response === "string") raw = o.response;
  else if (o?.choices?.[0]?.message?.content) raw = o.choices[0].message.content;
  else if (Array.isArray(o?.output)) {
    raw = o.output
      .filter((item) => item.type === "message")
      .flatMap((item) => item.content ?? [])
      .filter((c) => c.type === "output_text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("");
  }
  return raw.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
}
