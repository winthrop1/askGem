/**
 * Telegram handlers. A new Bot object is cheap; the bot's own details (getMe) are fetched once
 * per Worker instance and reused.
 */
import { Bot, type Context } from "grammy";
import { membershipAction } from "./access";
import { alertsFor, notifyOwner, HOUR } from "./alerts";
import { EXAMPLE_PROFILE } from "./brief";
import { ownerId, type Env } from "./env";
import { laneSummary, pickLane, providersForLane } from "./lanes";
import { askWithFallback, overallKind, type AskResult, type Failure } from "./llm";
import { buildMarketSummary } from "./market";
import { needsSearch, tavilySearch } from "./search";
import { openStore, stateStub } from "./state";
import {
  addUsage,
  dayKey,
  getCalls,
  getHistory,
  getUsage,
  isApproved,
  putHistory,
  setApproved,
  type Store,
} from "./store";
import { sendHtml, telegram } from "./telegram";
import {
  SEARCH_FAILED_NOTE,
  SEARCH_USED_UP_NOTE,
  buildPrompt,
  errorLine,
  isStale,
  mentionsBot,
  splitMessage,
  stripMention,
  stripUnknownLinks,
  type SearchResult,
} from "./text";

/** Every question ends in an answer or a plain error within this long. */
export const ANSWER_MS = 60_000;
const PER_MODEL_MS = 20_000;

export async function makeBot(env: Env): Promise<Bot> {
  const bot = await telegram(env);
  register(bot, env);
  return bot;
}

const START_TEXT = (username: string) =>
  [
    `Hey there! I'm ${username}, your friendly AI assistant.`,
    "",
    "How to use me:",
    `  Mention me in the group: @${username} your question`,
    "  Or reply to one of my messages.",
    "",
    "News and current-events questions go to bigger models. You can choose:",
    "  /deep your question  - use the bigger models",
    "  /quick your question - use the fast model",
    "",
    "Other commands:",
    "  /start         - This welcome message",
    "  /status        - Which models each kind of question uses",
    "  /marketsummary - Today's global market summary",
    "  /brief         - Today's daily brief (posted every day at 8 am)",
    "  /briefnow      - Owner only, private chat: build and send a test brief",
    "  /health        - Owner only: today's usage and errors",
    "  /approve       - Owner only: let me work in this group",
    "  /profile       - Owner only, private chat: see or set your news profile",
  ].join("\n");

function register(bot: Bot, env: Env): void {
  const owner = ownerId(env);
  const store = openStore(env);

  // Only you may add the bot to a group.
  bot.on("my_chat_member", async (ctx) => {
    const cm = ctx.myChatMember;
    const action = membershipAction(cm.chat.type, cm.old_chat_member.status, cm.new_chat_member.status, cm.from?.id, owner);
    if (action === "approve") await setApproved(store, cm.chat.id, true);
    if (action === "forget") await setApproved(store, cm.chat.id, false);
    if (action === "leave") {
      const title = "title" in cm.chat ? cm.chat.title : String(cm.chat.id);
      await ctx.api.leaveChat(cm.chat.id).catch(() => undefined);
      await notifyOwner(
        ctx.api,
        store,
        owner,
        `left:${cm.chat.id}`,
        `I left "${title}" because someone other than you added me (user id ${cm.from?.id}).`,
        HOUR,
      );
    }
  });

  // A group that becomes a supergroup gets a new id; its approval moves with it.
  bot.on("message:migrate_to_chat_id", async (ctx) => {
    if (await isApproved(store, ctx.chat.id)) {
      await setApproved(store, ctx.message.migrate_to_chat_id, true);
      await setApproved(store, ctx.chat.id, false);
    }
  });

  // Everything below only answers in approved groups, or in a private chat with you.
  const allowed = async (ctx: Context) => {
    const chat = ctx.chat;
    if (chat?.type === "private") return ctx.from?.id === owner;
    if (chat?.type !== "group" && chat?.type !== "supergroup") return false;
    return isApproved(store, chat.id);
  };

  bot.command("approve", async (ctx) => {
    if (ctx.from?.id !== owner || (ctx.chat.type !== "group" && ctx.chat.type !== "supergroup")) return;
    await setApproved(store, ctx.chat.id, true);
    await ctx.reply("This group is approved. Everyone here can use me now.");
  });

  bot.command("profile", async (ctx) => {
    if (ctx.from?.id !== owner || ctx.chat.type !== "private") return;
    const text = ctx.match.trim();
    if (text) {
      await store.put("brief:profile", text);
      await ctx.reply("Saved. The next brief and breaking-news checks use this profile.");
    } else {
      const saved = (await store.get("brief:profile")) ?? `${EXAMPLE_PROFILE}\n\n(This is the example. Send /profile followed by yours.)`;
      for (const piece of splitMessage(saved)) await ctx.reply(piece);
    }
  });

  bot.command("start", async (ctx) => {
    if (!(await allowed(ctx))) return;
    await ctx.reply(START_TEXT(ctx.me.username ?? "askGem"));
  });

  const statusText = () =>
    [
      "📊 Which models answer",
      "",
      `News questions: ${laneSummary(env, "news")}`,
      `Other questions: ${laneSummary(env, "chat")}`,
      `Daily brief: ${laneSummary(env, "brief")}`,
      "",
      "Each list is tried in order; the next model answers if one fails.",
      "Start a question with /deep or /quick to choose yourself.",
    ].join("\n");

  bot.command(["status", "model"], async (ctx) => {
    if (!(await allowed(ctx))) return;
    await ctx.reply(statusText());
  });

  for (const [command, lane] of [
    ["deep", "news"],
    ["quick", "chat"],
  ] as const) {
    bot.command(command, async (ctx) => {
      if (!ctx.message || !(await allowed(ctx))) return;
      if (isStale(ctx.message.date, Date.now())) return;
      const question = stripMention(ctx.match, ctx.me.username ?? "");
      if (!question) {
        await ctx.reply(`Add your question after /${command}, for example: /${command} how do index funds work?`);
        return;
      }
      await answerQuestion(ctx, env, store, question, ctx.message.message_id, lane);
    });
  }

  bot.command("marketsummary", async (ctx) => {
    if (!(await allowed(ctx))) return;
    await ctx.replyWithChatAction("typing").catch(() => undefined);
    const now = new Date();
    try {
      const text = await buildMarketSummary(
        await providersForLane(env, store, "chat", now),
        { coingecko: env.COINGECKO_API_KEY, newsdata: env.NEWSDATA_API_KEY },
        now,
      );
      await sendHtml(ctx.api, ctx.chat!.id, text);
    } catch (err) {
      await ctx.reply("I couldn't build the market summary just now. Try again in a few minutes.");
      await notifyOwner(ctx.api, store, owner, "market", `Market summary failed: ${describe(err)}`, HOUR);
    }
  });

  bot.command("brief", async (ctx) => {
    if (!(await allowed(ctx))) return;
    const last = (await store.get("brief:last", "json")) as { day: string; html: string } | null;
    if (!last) {
      await ctx.reply("There's no brief yet. The first one is posted at 8 am Singapore time.");
      return;
    }
    if (last.day !== dayKey(new Date())) await ctx.reply(`Today's brief comes out at 8 am. Here's the one from ${last.day}:`);
    await sendHtml(ctx.api, ctx.chat!.id, last.html);
  });

  bot.command("briefnow", async (ctx) => {
    if (ctx.from?.id !== owner || ctx.chat.type !== "private") return;
    await ctx.reply("Building a test brief. This can take a few minutes.");
    try {
      await stateStub(env).briefNow();
    } catch (err) {
      await ctx.reply(`The test brief failed. ${describe(err)}`);
    }
  });

  bot.command("health", async (ctx) => {
    if (ctx.from?.id !== owner) return;
    await ctx.reply(await healthText(ctx, env, store));
  });

  bot.on(["message:text", "message:caption"], async (ctx) => {
    const msg = ctx.message;
    const text = msg.text ?? msg.caption ?? "";
    if (text.startsWith("/")) return; // a command for another bot, or one we don't have
    if (isStale(msg.date, Date.now())) return; // never answer questions from a long outage

    const username = ctx.me.username ?? "";
    const isReplyToBot = msg.reply_to_message?.from?.id === ctx.me.id;
    const isPrivate = ctx.chat.type === "private";
    if (!isPrivate && !isReplyToBot && !mentionsBot(text, username)) return;
    if (!(await allowed(ctx))) return;

    const question = stripMention(text, username);
    if (!question) {
      await ctx.reply("Hey, you mentioned me but didn't ask anything! Try again with a question 😊", {
        reply_parameters: { message_id: msg.message_id },
      });
      return;
    }
    await answerQuestion(ctx, env, store, question, msg.message_id);
  });
}

async function answerQuestion(
  ctx: Context,
  env: Env,
  store: Store,
  question: string,
  replyTo: number,
  forcedLane?: "news" | "chat",
): Promise<void> {
  const owner = ownerId(env);
  const chatId = ctx.chat!.id;
  const now = new Date();
  const deadline = Date.now() + ANSWER_MS;
  await ctx.replyWithChatAction("typing").catch(() => undefined);

  const [history, usage] = await Promise.all([getHistory(store, chatId), getUsage(store, now)]);
  const lane = forcedLane ?? pickLane(question);

  // 1. Search only when the question needs fresh facts, and only within today's free budget.
  let results: SearchResult[] | null = null;
  let note = "";
  let searched = 0;
  if (env.TAVILY_API_KEY && needsSearch(question)) {
    if ((usage.searches ?? 0) >= Number(env.SEARCH_DAILY_LIMIT || "20")) {
      note = SEARCH_USED_UP_NOTE;
    } else {
      try {
        results = await tavilySearch(env.TAVILY_API_KEY, question, AbortSignal.timeout(6_000), lane === "news" ? 5 : 3);
        searched = 1;
      } catch {
        note = SEARCH_FAILED_NOTE;
      }
    }
  }

  // 2. Ask the lane's models in turn. A quick question that fails moves up to the news models.
  const prompt = buildPrompt(question, history, results, now);
  const ask = async (l: "news" | "chat") =>
    askWithFallback(await providersForLane(env, store, l, now), prompt, {
      totalMs: deadline - Date.now() - 2_000,
      perAttemptMs: PER_MODEL_MS,
    });
  let result: AskResult = await ask(lane);
  if (!result.ok && lane === "chat") {
    const first: Failure[] = result.failures;
    const second = await ask("news");
    result = { ...second, failures: [...first, ...second.failures] };
  }

  // 3. Reply, record, and alert only when it matters.
  if (result.ok) {
    const footer = (env.SHOW_MODEL || "off").toLowerCase() === "all" ? `\n\n(${result.provider})` : "";
    // With search results in play, only their links may appear in the answer.
    const answer = results?.length ? stripUnknownLinks(result.text, new Set(results.map((r) => r.url))) : result.text;
    const body = `${answer}${note ? `\n\n${note}` : ""}${footer}`;
    for (const [i, piece] of splitMessage(body).entries()) {
      await ctx.reply(piece, i === 0 ? { reply_parameters: { message_id: replyTo } } : {});
    }
    history.push(`User: ${question}`, `Assistant: ${answer}`);
    await putHistory(store, chatId, history);
    await addUsage(store, now, { questions: 1, answered: 1, searches: searched, [`by:${result.provider}`]: 1 });
  } else {
    // No failures at all means every model was already used up for the day.
    const kind = result.failures.length ? overallKind(result.failures) : "quota";
    const why = result.failures.map((f) => `${f.provider}: ${f.kind}`).join(", ") || "no model had requests left";
    await store.put("lastError", `${why} at ${now.toISOString()}`, { expirationTtl: 86400 });
    await ctx.reply(errorLine(kind, now), { reply_parameters: { message_id: replyTo } });
    await addUsage(store, now, { questions: 1, errors: 1, searches: searched });
  }

  for (const a of alertsFor(result.failures, result.ok)) {
    await notifyOwner(ctx.api, store, owner, a.key, a.text, a.cooldown);
  }
}

async function healthText(ctx: Context, env: Env, store: Store): Promise<string> {
  const now = new Date();
  const [usage, calls, lastError] = await Promise.all([getUsage(store, now), getCalls(store, now), store.get("lastError")]);
  const list = (entries: [string, number][]) => entries.map(([k, v]) => `${k} ${v}`).join(", ") || "none yet";
  const lines = [
    "🩺 askGem health (today, Singapore time)",
    "",
    `Questions: ${usage.questions ?? 0}, answered: ${usage.answered ?? 0}, failed: ${usage.errors ?? 0}`,
    `Answered by: ${list(Object.entries(usage).filter(([k]) => k.startsWith("by:")).map(([k, v]) => [k.slice(3), v]))}`,
    `Model calls since Google's last reset: ${list(Object.entries(calls))}`,
    `Web searches: ${usage.searches ?? 0} for questions, ${usage.briefSearches ?? 0} for the brief${env.TAVILY_API_KEY ? "" : " (no Tavily key set)"}`,
    `Last error: ${lastError ?? "none today"}`,
    `This chat's id: ${ctx.chat?.id} (put a group's id in BRIEF_CHAT_ID to post news there)`,
  ];
  try {
    const info = await ctx.api.getWebhookInfo();
    lines.push(`Telegram waiting messages: ${info.pending_update_count}`);
    if (info.last_error_date) {
      lines.push(
        `Telegram's last delivery error: ${info.last_error_message} at ${new Date(info.last_error_date * 1000).toISOString()}`,
      );
    }
  } catch {
    lines.push("Telegram webhook status: couldn't check");
  }
  return lines.join("\n");
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 200) : String(err).slice(0, 200);
}

/** Daily check (cron, 9 am Singapore): DM you only if Telegram reports delivery problems. */
export async function dailyCheck(env: Env): Promise<void> {
  const bot = await telegram(env);
  const info = await bot.api.getWebhookInfo();
  const problems: string[] = [];
  const dayAgo = Date.now() / 1000 - 86400;
  if (!info.url) problems.push("no webhook is set, so the bot receives nothing. Run npm run set-webhook.");
  if (info.last_error_date && info.last_error_date > dayAgo) {
    problems.push(`Telegram couldn't deliver a message in the last day: ${info.last_error_message}`);
  }
  if (info.pending_update_count > 5) problems.push(`${info.pending_update_count} messages are waiting to be delivered.`);
  if (problems.length) {
    await notifyOwner(bot.api, openStore(env), ownerId(env), "webhook", problems.join(" "), 20 * HOUR);
  }
}

/** Last-resort alert for an error none of the handlers planned for. */
export async function reportUnexpected(env: Env, err: unknown): Promise<void> {
  try {
    const bot = await telegram(env);
    const name = err instanceof Error ? err.name : "Error";
    await notifyOwner(bot.api, openStore(env), ownerId(env), `unexpected:${name}`, `Unexpected error: ${describe(err)}`, HOUR);
  } catch {
    /* nothing more we can do; it is still in the Workers logs */
  }
}
