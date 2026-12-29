/**
 * End-to-end tests of the Worker with everything outside faked: Telegram, Gemini, Groq, Tavily and KV.
 * Each test sends a real-shaped Telegram update to the Worker and checks what it sent back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/env";

const OWNER = 111;
const FRIEND = 222;
const GROUP = -1001;
const BOT_ID = 999;
const SECRET = "s3cret";

class FakeKV {
  data = new Map<string, string>();
  async get(key: string, type?: string) {
    const v = this.data.get(key);
    if (v === undefined) return null;
    return type === "json" ? JSON.parse(v) : v;
  }
  async put(key: string, value: string) {
    this.data.set(key, value);
  }
}

interface Sent {
  method: string;
  body: Record<string, unknown>;
}

let sent: Sent[];
let geminiStatus: number;
let geminiCalls: number;
let geminiModels: string[];
let groqCalls: number;
let groqStatus: number;
let tavilyCalls: number;
let kv: FakeKV;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  sent = [];
  geminiStatus = 200;
  geminiCalls = 0;
  geminiModels = [];
  groqCalls = 0;
  groqStatus = 200;
  tavilyCalls = 0;
  kv = new FakeKV();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.telegram.org/")) {
      const method = url.split("/").pop() ?? "";
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      sent.push({ method, body });
      if (method === "getMe")
        return json({ ok: true, result: { id: BOT_ID, is_bot: true, first_name: "askGem", username: "askgem_bot" } });
      if (method === "getWebhookInfo")
        return json({ ok: true, result: { url: "https://x", has_custom_certificate: false, pending_update_count: 0 } });
      if (method === "sendMessage")
        return json({ ok: true, result: { message_id: 1, date: 0, chat: { id: body.chat_id, type: "group" } } });
      return json({ ok: true, result: true });
    }
    if (url.startsWith("https://generativelanguage.googleapis.com/")) {
      geminiCalls++;
      geminiModels.push(decodeURIComponent(url.split("/models/")[1]?.split(":")[0] ?? ""));
      if (geminiStatus !== 200) return json({ error: { message: "nope" } }, geminiStatus);
      return json({ candidates: [{ content: { parts: [{ text: "Gemini says hi 👋" }] } }] });
    }
    if (url.startsWith("https://api.groq.com/")) {
      groqCalls++;
      if (groqStatus !== 200) return json({ error: { message: "nope" } }, groqStatus);
      return json({ choices: [{ message: { content: "Groq says hi" } }] });
    }
    if (url.startsWith("https://api.tavily.com/")) {
      tavilyCalls++;
      return json({ results: [{ title: "News", url: "https://news.example/a", content: "Something happened." }] });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
});

afterEach(() => vi.unstubAllGlobals());

function env(): Env {
  return {
    ASKGEM_KV: kv as unknown as KVNamespace,
    TELEGRAM_BOT_TOKEN: "123:abc",
    WEBHOOK_SECRET: SECRET,
    OWNER_ID: String(OWNER),
    GEMINI_API_KEY: "g",
    GROQ_API_KEY: "q",
    TAVILY_API_KEY: "t",
    LIGHT_MODELS: "gemini:gemini-3.5-flash-lite",
    HEAVY_MODELS: "groq:openai/gpt-oss-120b,gemini:gemini-3.8-flash,gemini:gemini-3.5-flash-lite",
    BRIEF_MODELS: "gemini:gemini-3.8-flash,groq:openai/gpt-oss-120b",
    MODEL_DAILY_CAPS: "gemini-3.8-flash=15",
    SEARCH_DAILY_LIMIT: "30",
    BRIEF_TOKEN: "brief-token",
  };
}

let updateId = 1;
function groupMessage(text: string, extra: Record<string, unknown> = {}) {
  return {
    update_id: updateId++,
    message: {
      message_id: 50,
      date: Math.floor(Date.now() / 1000),
      chat: { id: GROUP, type: "supergroup", title: "Us" },
      from: { id: FRIEND, is_bot: false, first_name: "Friend" },
      text,
      ...extra,
    },
  };
}

async function send(update: unknown, opts: { path?: string; header?: string } = {}) {
  const waits: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: () => undefined };
  const res = await worker.fetch(
    new Request(`https://askgem.example.workers.dev${opts.path ?? `/telegram/${SECRET}`}`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": opts.header ?? SECRET },
      body: JSON.stringify(update),
    }),
    env(),
    ctx as unknown as ExecutionContext,
  );
  await Promise.all(waits);
  return res;
}

const messagesTo = (chatId: number) =>
  sent.filter((s) => s.method === "sendMessage" && s.body.chat_id === chatId).map((s) => String(s.body.text));

describe("webhook security", () => {
  it("rejects a wrong secret header and an unknown path", async () => {
    expect((await send(groupMessage("@askgem_bot hi"), { header: "wrong" })).status).toBe(401);
    expect((await send(groupMessage("@askgem_bot hi"), { path: "/telegram/guess" })).status).toBe(404);
    expect(geminiCalls).toBe(0);
  });
});

describe("answering", () => {
  it("answers a mention with Gemini, as a reply to the question", async () => {
    const res = await send(groupMessage("@askgem_bot explain recursion"));
    expect(res.status).toBe(200);
    const reply = sent.find((s) => s.method === "sendMessage" && s.body.chat_id === GROUP);
    expect(reply?.body.text).toBe("Gemini says hi 👋");
    expect((reply?.body.reply_parameters as { message_id: number }).message_id).toBe(50);
    expect(tavilyCalls).toBe(0); // no search for a timeless question
    expect(messagesTo(OWNER)).toEqual([]); // nothing worth an alert
  });

  it("answers a reply to the bot even without an @mention", async () => {
    await send(groupMessage("and what about loops?", { reply_to_message: { message_id: 49, date: 0, chat: { id: GROUP, type: "supergroup" }, from: { id: BOT_ID, is_bot: true, first_name: "askGem" } } }));
    expect(messagesTo(GROUP)).toEqual(["Gemini says hi 👋"]);
  });

  it("ignores messages not meant for it, and old messages", async () => {
    await send(groupMessage("just chatting"));
    await send(groupMessage("@askgem_bot hello?", { date: Math.floor(Date.now() / 1000) - 3600 }));
    expect(geminiCalls).toBe(0);
    expect(messagesTo(GROUP)).toEqual([]);
  });

  it("searches the web for fresh questions and counts the search", async () => {
    await send(groupMessage("@askgem_bot what's the latest news on the STI?"));
    expect(tavilyCalls).toBe(1);
    const usage = JSON.parse([...kv.data.entries()].find(([k]) => k.startsWith("usage:"))![1]);
    expect(usage.searches).toBe(1);
    expect(usage.answered).toBe(1);
  });

  it("falls back to Groq when Gemini's daily limit is used up, and tells the owner once", async () => {
    geminiStatus = 429;
    await send(groupMessage("@askgem_bot explain recursion"));
    await send(groupMessage("@askgem_bot and closures?"));
    expect(messagesTo(GROUP)).toEqual(["Groq says hi", "Groq says hi"]);
    const alerts = messagesTo(OWNER);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("daily free limit");
  });

  it("gives the group a plain reason and alerts the owner when every model fails", async () => {
    geminiStatus = 429;
    groqStatus = 429;
    await send(groupMessage("@askgem_bot explain recursion"));
    expect(messagesTo(GROUP)).toEqual(["I've used today's free AI limit. It resets around 4 pm Singapore time."]);
    expect(messagesTo(OWNER).some((t) => t.includes("unanswered"))).toBe(true);
  });

  it("alerts the owner when Google retires a model", async () => {
    geminiStatus = 404;
    await send(groupMessage("@askgem_bot explain recursion"));
    expect(messagesTo(GROUP)).toEqual(["Groq says hi"]);
    expect(messagesTo(OWNER)[0]).toContain("no longer available");
  });
});

describe("owner tools", () => {
  it("/health works only for the owner", async () => {
    await send(groupMessage("/health", { entities: [{ type: "bot_command", offset: 0, length: 7 }] }));
    expect(messagesTo(GROUP)).toEqual([]);
    await send(
      groupMessage("/health", {
        from: { id: OWNER, is_bot: false, first_name: "Owner" },
        entities: [{ type: "bot_command", offset: 0, length: 7 }],
      }),
    );
    expect(messagesTo(GROUP)[0]).toContain("askGem health");
  });

  it("leaves a group that someone else added it to", async () => {
    await send({
      update_id: updateId++,
      my_chat_member: {
        chat: { id: -2002, type: "group", title: "Strangers" },
        from: { id: FRIEND, is_bot: false, first_name: "Friend" },
        date: Math.floor(Date.now() / 1000),
        old_chat_member: { status: "left", user: { id: BOT_ID, is_bot: true, first_name: "askGem" } },
        new_chat_member: { status: "member", user: { id: BOT_ID, is_bot: true, first_name: "askGem" } },
      },
    });
    expect(sent.some((s) => s.method === "leaveChat" && s.body.chat_id === -2002)).toBe(true);
  });
});

describe("lanes", () => {
  it("sends a research question to the heavy lane (Groq first)", async () => {
    await send(groupMessage("@askgem_bot compare index funds and ETFs for a student in Singapore"));
    expect(messagesTo(GROUP)).toEqual(["Groq says hi"]);
    expect(geminiCalls).toBe(0);
  });

  it("sends a quick question to the light lane", async () => {
    await send(groupMessage("@askgem_bot what is an API?"));
    expect(geminiModels).toEqual(["gemini-3.5-flash-lite"]);
    expect(groqCalls).toBe(0);
  });

  it("/deep forces the heavy lane and /quick the light lane", async () => {
    await send(groupMessage("/deep what is an API?", { entities: [{ type: "bot_command", offset: 0, length: 5 }] }));
    expect(groqCalls).toBe(1);
    await send(groupMessage("/quick compare A and B", { entities: [{ type: "bot_command", offset: 0, length: 6 }] }));
    expect(geminiModels).toEqual(["gemini-3.5-flash-lite"]);
  });

  it("skips gemini-3.8-flash for questions once its daily cap is reached", async () => {
    groqStatus = 429;
    const day = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Singapore" });
    kv.data.set(
      `usage:${day}`,
      JSON.stringify({ questions: 0, answered: 0, errors: 0, searches: 0, byProvider: {}, calls: { "gemini-3.8-flash": 15 }, byLane: {} }),
    );
    await send(groupMessage("@askgem_bot compare index funds and ETFs"));
    expect(geminiModels).toEqual(["gemini-3.5-flash-lite"]);
  });
});

describe("brief endpoint", () => {
  async function brief(token: string, body: unknown) {
    return worker.fetch(
      new Request("https://askgem.example.workers.dev/llm/brief", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }),
      env(),
      { waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext,
    );
  }

  it("refuses a wrong token", async () => {
    expect((await brief("nope", { user: "x" })).status).toBe(401);
    expect(geminiCalls).toBe(0);
  });

  it("uses gemini-3.8-flash first, even past the question cap", async () => {
    const day = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Singapore" });
    kv.data.set(
      `usage:${day}`,
      JSON.stringify({ questions: 0, answered: 0, errors: 0, searches: 0, byProvider: {}, calls: { "gemini-3.8-flash": 15 }, byLane: {} }),
    );
    const res = await brief("brief-token", { system: "You write briefs.", user: "Stories..." });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "Gemini says hi 👋", model: "gemini-3.8-flash" });
  });

  it("falls back to Groq and reports which model wrote it", async () => {
    geminiStatus = 503;
    const res = await brief("brief-token", { user: "Stories..." });
    expect(await res.json()).toEqual({ text: "Groq says hi", model: "groq:openai/gpt-oss-120b" });
  });
});

