/** End-to-end: a real-shaped Telegram update goes in, and we check what the bot sent back. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCalls, getUsage } from "../src/store";
import { openStore } from "../src/state";
import {
  BOT_ID,
  FRIEND,
  GROUP,
  OWNER,
  approve,
  drain,
  fromOwner,
  membership,
  message,
  privately,
  send,
  textsTo,
  world,
  type World,
} from "./harness";

let w: World;
beforeEach(async () => {
  w = world();
  await approve(w);
});
afterEach(() => vi.unstubAllGlobals());

const PER_DAY = "Quota exceeded: GenerateRequestsPerDayPerProjectPerModel-FreeTier";

describe("webhook", () => {
  it("rejects a wrong secret header and an unknown path", async () => {
    expect((await send(w, message("@askgem_bot hi"), { header: "wrong" })).status).toBe(401);
    expect((await send(w, message("@askgem_bot hi"), { path: "/telegram/guess" })).status).toBe(404);
    expect(w.gemini).toHaveLength(0);
  });

  it("answers Telegram at once and leaves the work on the queue", async () => {
    const worker = (await import("../src/index")).default;
    const res = await worker.fetch(
      new Request("https://w.example/telegram/s3cret", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": "s3cret" },
        body: JSON.stringify(message("@askgem_bot hi")),
      }),
      w.env,
    );
    expect(res.status).toBe(200);
    expect(w.gemini).toHaveLength(0);
    expect(w.queued).toHaveLength(1);
    await drain(w);
    expect(textsTo(w, GROUP)).toEqual(["Gemini says hi 👋"]);
  });

  it("answers a message delivered twice only once", async () => {
    const update = message("@askgem_bot what is an API?");
    await send(w, update);
    await send(w, update);
    expect(textsTo(w, GROUP)).toHaveLength(1);
  });
});

describe("answering", () => {
  it("answers a mention as a reply to the question, with the small model", async () => {
    await send(w, message("@askgem_bot explain recursion"));
    const reply = w.sent.find((s) => s.method === "sendMessage");
    expect(reply?.body.text).toBe("Gemini says hi 👋");
    expect(reply?.body.reply_parameters.message_id).toBe(50);
    expect(w.gemini.map((g) => g.model)).toEqual(["gemini-3.5-flash-lite"]);
    expect(w.searches).toHaveLength(0);
  });

  it("answers a reply to the bot even without an @mention", async () => {
    await send(
      w,
      message("and what about loops?", {
        reply_to_message: { message_id: 49, date: 0, chat: { id: GROUP, type: "supergroup" }, from: { id: BOT_ID, is_bot: true, first_name: "askGem" } },
      }),
    );
    expect(textsTo(w, GROUP)).toEqual(["Gemini says hi 👋"]);
  });

  it("ignores messages not meant for it, and old messages", async () => {
    await send(w, message("just chatting"));
    await send(w, message("@askgem_bot hello?", { date: Math.floor(Date.now() / 1000) - 3600 }));
    expect(w.gemini).toHaveLength(0);
  });

  it("sends news questions to the big model with a search", async () => {
    await send(w, message("@askgem_bot what's the latest news on the STI?"));
    expect(w.gemini.map((g) => g.model)).toEqual(["gemini-4-hydrogen"]);
    expect(w.searches).toHaveLength(1);
    const store = openStore(w.env);
    expect(await getUsage(store, new Date())).toMatchObject({ searches: 1, answered: 1 });
    expect(await getCalls(store, new Date())).toEqual({ "gemini-4-hydrogen": 1 });
  });

  it("removes links that didn't come from the search", async () => {
    w.reply = () => "See https://news.example/search and https://evil.example/x today";
    await send(w, message("@askgem_bot latest news?"));
    expect(textsTo(w, GROUP)).toEqual(["See https://news.example/search and today"]);
  });

  it("/deep, /ask and /quick choose the models", async () => {
    await send(w, message("/deep what is an API?"));
    await send(w, message("/quick latest news?"));
    expect(w.gemini.map((g) => g.model)).toEqual(["gemini-4-hydrogen", "gemini-3.5-flash-lite"]);
    await send(w, message("/ask latest news?"));
    expect(w.gemini.at(-1)?.model).toBe("gemini-3.5-flash-lite");
  });

  it("moves on when a model is out for the day, stops asking it, and tells the owner once", async () => {
    w.geminiStatus["gemini-4-hydrogen"] = 429;
    w.geminiError = PER_DAY;
    await send(w, message("@askgem_bot latest news?"));
    await send(w, message("@askgem_bot and today's news?"));
    expect(w.gemini.map((g) => g.model)).toEqual(["gemini-4-hydrogen", "gemini-helium", "gemini-helium"]);
    expect(textsTo(w, OWNER)).toHaveLength(1);
    expect(textsTo(w, OWNER)[0]).toContain("daily free limit");
  });

  it("says when the daily limit is used up, with the reset time", async () => {
    w.geminiStatus["*"] = 429;
    w.geminiError = PER_DAY;
    await send(w, message("@askgem_bot latest news?"));
    expect(textsTo(w, GROUP)[0]).toMatch(/today's free AI limit.*[34] pm Singapore/);
  });

  it("says when it is only the per-minute limit", async () => {
    w.geminiStatus["*"] = 429;
    w.geminiError = "GenerateRequestsPerMinutePerProjectPerModel-FreeTier";
    await send(w, message("@askgem_bot explain recursion"));
    expect(textsTo(w, GROUP)).toEqual(["I'm getting too many questions at once. Try again in a minute."]);
  });

  it("leaves the brief its reserved requests", async () => {
    const store = openStore(w.env);
    const { addCalls } = await import("../src/store");
    for (const m of ["gemini-4-hydrogen", "gemini-helium", "gemini-3.8-flash"]) await addCalls(store, new Date(), m, 18);
    await send(w, message("@askgem_bot latest news?"));
    expect(w.gemini).toHaveLength(0);
    expect(textsTo(w, GROUP)[0]).toContain("today's free AI limit");
  });
});

describe("who can use it", () => {
  it("approves a group you add it to, and leaves one that someone else adds it to", async () => {
    await send(w, membership(OWNER, "left", "member", -2001));
    await send(w, message("@askgem_bot hi", { chat: { id: -2001, type: "supergroup" } }));
    expect(textsTo(w, -2001)).toHaveLength(1);

    await send(w, membership(FRIEND, "left", "member", -2002));
    expect(w.sent.some((s) => s.method === "leaveChat" && s.body.chat_id === -2002)).toBe(true);
    await send(w, message("@askgem_bot hi", { chat: { id: -2002, type: "supergroup" } }));
    expect(textsTo(w, -2002)).toHaveLength(0);
  });

  it("forgets the approval when it is removed", async () => {
    await send(w, membership(OWNER, "member", "left"));
    await send(w, message("@askgem_bot hi"));
    expect(w.gemini).toHaveLength(0);
  });

  it("stays quiet in an unapproved group until you /approve it", async () => {
    const chat = { id: -3000, type: "supergroup" };
    await send(w, message("@askgem_bot hi", { chat }));
    await send(w, message("/approve", { chat }));
    expect(textsTo(w, -3000)).toHaveLength(0);
    await send(w, message("/approve", { chat, ...fromOwner }));
    await send(w, message("@askgem_bot hi", { chat }));
    expect(textsTo(w, -3000)).toHaveLength(2);
  });

  it("answers you in private, and nobody else", async () => {
    await send(w, message("hello", { chat: { id: FRIEND, type: "private" } }));
    expect(w.gemini).toHaveLength(0);
    await send(w, message("hello", privately));
    expect(textsTo(w, OWNER)).toEqual(["Gemini says hi 👋"]);
  });

  it("keeps /health and /profile for you", async () => {
    await send(w, message("/health"));
    expect(textsTo(w, GROUP)).toEqual([]);
    await send(w, message("/health", fromOwner));
    expect(textsTo(w, GROUP)[0]).toContain("askGem health");
    await send(w, message("/profile I follow Visa and MAS.", privately));
    expect(await openStore(w.env).get("brief:profile")).toBe("I follow Visa and MAS.");
  });

  it("/briefnow builds and posts a test brief for you only, and leaves the 8 am post in place", async () => {
    await send(w, message("/briefnow", { ...privately, from: { id: FRIEND, is_bot: false, first_name: "Friend" } }));
    expect(w.sent.filter((s) => s.method === "sendMessage")).toEqual([]);
    await send(w, message("/briefnow", privately));
    const texts = textsTo(w, OWNER);
    expect(texts[0]).toContain("Building a test brief");
    expect(texts.length).toBeGreaterThan(1);
    expect(await openStore(w.env).get("brief:last")).not.toBeNull();
    expect([...w.storage.data.keys()].filter((k) => k.startsWith("brief:sent:"))).toEqual([]);
  });
});
