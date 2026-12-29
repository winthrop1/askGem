/** The Worker with everything outside faked: Cloudflare storage and queue, Telegram and the web. */
import { vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/env";
import { AskGemStore, openStore } from "../src/state";
import { fakeArticle, fakeAtom, fakeNewsdata, fakeRss } from "./fixtures";

export const OWNER = 111;
export const FRIEND = 222;
export const GROUP = -1001;
export const BOT_ID = 999;
export const SECRET = "s3cret";

class FakeStorage {
  data = new Map<string, unknown>();
  async get(key: string) {
    return this.data.get(key);
  }
  async put(key: string, value: unknown) {
    this.data.set(key, structuredClone(value));
  }
  async delete(key: string | string[]) {
    for (const k of [key].flat()) this.data.delete(k);
  }
  alarmAt: number | null = null;
  async setAlarm(at: number) {
    this.alarmAt = at;
  }
  async list() {
    return new Map(this.data);
  }
}

export interface World {
  env: Env;
  storage: FakeStorage;
  queued: unknown[];
  sent: { method: string; body: Record<string, any> }[];
  gemini: { model: string; system: string; user: string }[];
  searches: { query: string; include_domains?: string[] }[];
  /** Status Gemini answers with, per model; 200 when not listed. */
  geminiStatus: Record<string, number>;
  geminiError: string;
  /** What Gemini says for a prompt. */
  reply: (user: string, model: string) => string;
  feeds: Record<string, string>;
  quotes: Record<string, { close: number[]; timestamp?: number[] }>;
  telegramDown: boolean;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export const FEED_HOSTS: Record<string, string> = {
  channelnewsasia: "CNA",
  businesstimes: "Business Times",
  "bbci.co.uk/news/world": "BBC World",
  "bbci.co.uk/news/business": "BBC Business",
  federalreserve: "Federal Reserve",
  finextra: "Finextra",
  techcrunch: "TechCrunch",
};

export function defaultFeeds(): Record<string, string> {
  return Object.fromEntries(
    Object.values(FEED_HOSTS).map((name) => [name, name === "Federal Reserve" ? fakeAtom("Fed", 10) : fakeRss(name, 20)]),
  );
}

export function rss(items: { title: string; link: string; ageMin?: number }[]): string {
  const body = items.map(
    (i) =>
      `<item><title>${i.title}</title><link>${i.link}</link><description>${i.title}.</description>` +
      `<pubDate>${new Date(Date.now() - (i.ageMin ?? 5) * 60_000).toUTCString()}</pubDate></item>`,
  );
  return `<rss version="2.0"><channel>${body.join("")}</channel></rss>`;
}

export function world(extra: Partial<Env> = {}): World {
  const storage = new FakeStorage();
  const w = {
    storage,
    queued: [] as unknown[],
    sent: [],
    gemini: [],
    searches: [],
    geminiStatus: {},
    geminiError: "nope",
    reply: () => "Gemini says hi 👋",
    feeds: defaultFeeds(),
    quotes: {},
    telegramDown: false,
  } as unknown as World;

  let store: AskGemStore;
  w.env = {
    STORE: { idFromName: () => "main", get: () => store } as unknown as Env["STORE"],
    QUESTIONS: { send: async (m: unknown) => void w.queued.push(m) } as unknown as Env["QUESTIONS"],
    TELEGRAM_BOT_TOKEN: "123:abc",
    WEBHOOK_SECRET: SECRET,
    OWNER_ID: String(OWNER),
    GEMINI_API_KEY: "g",
    TAVILY_API_KEY: "t",
    BRIEF_TOKEN: "brief-token",
    ...extra,
  };
  store = new AskGemStore({ storage } as unknown as DurableObjectState, w.env);

  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.telegram.org/")) {
      const method = url.split("/").pop() ?? "";
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (method === "sendMessage" && w.telegramDown) return json({ ok: false, error_code: 500, description: "down" }, 500);
      w.sent.push({ method, body });
      if (method === "getMe")
        return json({ ok: true, result: { id: BOT_ID, is_bot: true, first_name: "askGem", username: "askgem_bot" } });
      if (method === "getWebhookInfo")
        return json({ ok: true, result: { url: "https://x", has_custom_certificate: false, pending_update_count: 0 } });
      if (method === "sendMessage")
        return json({ ok: true, result: { message_id: 1, date: 0, chat: { id: body.chat_id, type: "group" } } });
      return json({ ok: true, result: true });
    }
    if (url.startsWith("https://generativelanguage.googleapis.com/")) {
      const model = decodeURIComponent(url.split("/models/")[1]?.split(":")[0] ?? "");
      const body = JSON.parse(String(init?.body));
      const user = body.contents[0].parts[0].text as string;
      w.gemini.push({ model, system: body.systemInstruction.parts[0].text, user });
      const status = w.geminiStatus[model] ?? w.geminiStatus["*"] ?? 200;
      if (status !== 200) return json({ error: { message: w.geminiError } }, status);
      return json({ candidates: [{ content: { parts: [{ text: w.reply(user, model) }] } }] });
    }
    if (url.startsWith("https://api.tavily.com/")) {
      w.searches.push(JSON.parse(String(init?.body)));
      return json({ results: [{ title: "Search hit", url: "https://news.example/search", content: "Something happened." }] });
    }
    if (url.startsWith("https://query1.finance.yahoo.com/")) {
      const symbol = decodeURIComponent(url.split("/chart/")[1]?.split("?")[0] ?? "");
      const q = w.quotes[symbol] ?? { close: [100, 101] };
      return json({ chart: { result: [{ timestamp: q.timestamp, indicators: { quote: [{ close: q.close }] } }] } });
    }
    if (url.startsWith("https://api.coingecko.com/")) return json({ bitcoin: { usd: 90000, usd_24h_change: 1 } });
    if (url.startsWith("https://newsdata.io/")) return json(fakeNewsdata(10));
    for (const [host, name] of Object.entries(FEED_HOSTS)) {
      if (url.includes(host)) {
        const xml = w.feeds[name];
        if (xml === undefined) return new Response("gone", { status: 404 });
        return new Response(xml, { headers: { "content-type": "application/rss+xml" } });
      }
    }
    if (url.startsWith("https://news.example/") || url.startsWith("https://wire.example/")) {
      return new Response(fakeArticle(), { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  return w;
}

export const ctx = () => {
  const waits: Promise<unknown>[] = [];
  return {
    waits,
    ctx: { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: () => undefined } as unknown as ExecutionContext,
  };
};

/** Run whatever is waiting on the queue, as Cloudflare would. */
export async function drain(w: World) {
  while (w.queued.length) {
    const body = w.queued.shift();
    await worker.queue({ messages: [{ body, ack: () => undefined }] } as unknown as MessageBatch<unknown>, w.env);
  }
  await alarms(w);
}

/** Run the Durable Object's alarm until nothing is left, counting the web requests of each run. */
export async function alarms(w: World): Promise<number[]> {
  const runs: number[] = [];
  const inner = globalThis.fetch;
  while (w.storage.alarmAt !== null) {
    w.storage.alarmAt = null;
    let requests = 0;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      requests++;
      return inner(input, init);
    });
    await (w.env.STORE.get(w.env.STORE.idFromName("main")) as unknown as AskGemStore).alarm();
    vi.stubGlobal("fetch", inner);
    runs.push(requests);
  }
  return runs;
}

/** Telegram delivers an update to the webhook, then the answer step runs. */
export async function send(w: World, update: unknown, opts: { path?: string; header?: string } = {}) {
  const res = await worker.fetch(
    new Request(`https://askgem.example.workers.dev${opts.path ?? `/telegram/${SECRET}`}`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": opts.header ?? SECRET },
      body: JSON.stringify(update),
    }),
    w.env,
  );
  await drain(w);
  return res;
}

export async function cron(w: World, expression: string) {
  const c = ctx();
  await worker.scheduled({ cron: expression } as ScheduledController, w.env, c.ctx);
  await Promise.all(c.waits);
  return alarms(w);
}

let updateId = 1;
export function message(text: string, extra: Record<string, unknown> = {}) {
  const command = text.match(/^\/\w+/)?.[0];
  return {
    update_id: updateId++,
    message: {
      message_id: 50,
      date: Math.floor(Date.now() / 1000),
      chat: { id: GROUP, type: "supergroup", title: "Us" },
      from: { id: FRIEND, is_bot: false, first_name: "Friend" },
      text,
      ...(command ? { entities: [{ type: "bot_command", offset: 0, length: command.length }] } : {}),
      ...extra,
    },
  };
}

export const fromOwner = { from: { id: OWNER, is_bot: false, first_name: "Owner" } };
export const privately = { ...fromOwner, chat: { id: OWNER, type: "private", first_name: "Owner" } };

export function membership(by: number, oldStatus: string, newStatus: string, chatId = GROUP) {
  const user = { id: BOT_ID, is_bot: true, first_name: "askGem" };
  return {
    update_id: updateId++,
    my_chat_member: {
      chat: { id: chatId, type: "supergroup", title: "Strangers" },
      from: { id: by, is_bot: false, first_name: "Someone" },
      date: Math.floor(Date.now() / 1000),
      old_chat_member: { status: oldStatus, user },
      new_chat_member: { status: newStatus, user },
    },
  };
}

export const approve = (w: World, chatId = GROUP) => openStore(w.env).put(`group:${chatId}`, "1");

export const textsTo = (w: World, chat: number) =>
  w.sent.filter((s) => s.method === "sendMessage" && s.body.chat_id == chat).map((s) => String(s.body.text));
