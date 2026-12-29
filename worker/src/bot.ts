/**
 * Telegram handlers. A new Bot object is cheap; the bot's own details (getMe) are fetched once
 * per Worker instance and reused.
 */
import { Bot, type Context } from "grammy";
import { shouldLeaveChat } from "./access";
import { alertsFor, notifyOwner, HOUR } from "./alerts";
import { ownerId, type Env } from "./env";
import { laneSummary, pickLane, providersForLane, type Lane } from "./lanes";
import { askWithFallback, overallKind, type AskResult, type Failure, type Provider } from "./llm";
import { EXAMPLE_PROFILE, collectClusters, writeBrief, type AskFn, type BriefResult, type Collected } from "./brief";
import { buildMarketSummary, fetchCrypto, fetchIndices } from "./market";
import { needsSearch, tavilySearch } from "./search";
import { dayKey, getHistory, getUsage, putHistory, putUsage, type Usage } from "./store";
import {
  SEARCH_FAILED_NOTE,
  SEARCH_USED_UP_NOTE,
  buildPrompt,
  errorLine,
  isStale,
  mentionsBot,
  splitMessage,
  stripMention,
  type Prompt,
  type SearchResult,
} from "./text";

let cachedBotInfo: Bot["botInfo"] | undefined;

export async function makeBot(env: Env): Promise<Bot> {
  const bot = new Bot(env.TELEGRAM_BOT_TOKEN, cachedBotInfo ? { botInfo: cachedBotInfo } : {});
  if (!cachedBotInfo) {
    await bot.init();
    cachedBotInfo = bot.botInfo;
  }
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
    "Quick questions go to a fast model, and research questions go to a bigger one. You can choose:",
    "  /deep your question  - use the bigger research models",
    "  /quick your question - use the fast model",
    "",
    "Other commands:",
    "  /start         - This welcome message",
    "  /status        - Which models each kind of question uses",
    "  /marketsummary - Today's global market summary",
    "  /brief         - Today's daily brief (posted every day at 8 am)",
    "  /health        - Owner only: today's usage and errors",
  ].join("\n");

/** Count every call a result made, so daily caps see failed calls too. */
export function recordCalls(usage: Usage, lane: Lane, result: AskResult): void {
  usage.byLane[lane] = (usage.byLane[lane] ?? 0) + 1;
  for (const f of result.failures) usage.calls[f.provider] = (usage.calls[f.provider] ?? 0) + 1;
  if (result.ok) {
    usage.calls[result.provider] = (usage.calls[result.provider] ?? 0) + 1;
    usage.byProvider[result.provider] = (usage.byProvider[result.provider] ?? 0) + 1;
  }
}

/** Ask a lane, and if a quick question fails on every light model, move it up to heavy. */
export async function askLane(
  env: Env,
  lane: Lane,
  prompt: Prompt,
  usage: Usage,
  opts: { totalMs?: number; perAttemptMs?: number; providers?: (lane: Lane) => Provider[] } = {},
): Promise<{ result: AskResult; lane: Lane }> {
  const providers = opts.providers ?? ((l: Lane) => providersForLane(env, l, usage.calls));
  const first = await askWithFallback(providers(lane), prompt, opts);
  recordCalls(usage, lane, first);
  if (first.ok || lane !== "light") return { result: first, lane };
  const second = await askWithFallback(providers("heavy"), prompt, opts);
  recordCalls(usage, "heavy", second);
  const failures: Failure[] = [...first.failures, ...second.failures];
  return { result: { ...second, failures, ms: first.ms + second.ms }, lane: "heavy" };
}

function register(bot: Bot, env: Env): void {
  const owner = ownerId(env);
  const kv = env.ASKGEM_KV;

  // Only the owner may add the bot to a group.
  bot.on("my_chat_member", async (ctx) => {
    const cm = ctx.myChatMember;
    if (shouldLeaveChat(cm.chat.type, cm.old_chat_member.status, cm.new_chat_member.status, cm.from?.id, owner)) {
      const title = "title" in cm.chat ? cm.chat.title : String(cm.chat.id);
      await ctx.api.leaveChat(cm.chat.id).catch(() => undefined);
      await notifyOwner(
        ctx.api,
        kv,
        owner,
        `left:${cm.chat.id}`,
        `I left "${title}" because someone other than you added me (user id ${cm.from?.id}).`,
        HOUR,
      );
    }
  });

  // Everything below only answers in groups, or in a private chat with the owner.
  const allowed = (ctx: Context) =>
    ctx.chat?.type === "group" || ctx.chat?.type === "supergroup" || (ctx.chat?.type === "private" && ctx.from?.id === owner);

  bot.command("start", async (ctx) => {
    if (!allowed(ctx)) return;
    await ctx.reply(START_TEXT(ctx.me.username ?? "askGem"));
  });

  const statusText = () =>
    [
      "📊 Which models answer",
      "",
      `Quick questions: ${laneSummary(env, "light")}`,
      `Research questions: ${laneSummary(env, "heavy")}`,
      `Daily brief: ${laneSummary(env, "brief")}`,
      "",
      "Each list is tried in order; the next model answers if one fails.",
      "Start a question with /deep or /quick to choose yourself.",
    ].join("\n");

  bot.command(["status", "model"], async (ctx) => {
    if (!allowed(ctx)) return;
    await ctx.reply(statusText());
  });

  for (const [command, lane] of [
    ["deep", "heavy"],
    ["quick", "light"],
  ] as const) {
    bot.command(command, async (ctx) => {
      if (!allowed(ctx) || !ctx.message) return;
      if (isStale(ctx.message.date, Date.now())) return;
      const question = stripMention(ctx.match, ctx.me.username ?? "");
      if (!question) {
        await ctx.reply(`Add your question after /${command}, for example: /${command} how do index funds work?`);
        return;
      }
      await answerQuestion(ctx, env, question, ctx.message.message_id, lane);
    });
  }

  bot.command("marketsummary", async (ctx) => {
    if (!allowed(ctx)) return;
    await ctx.replyWithChatAction("typing").catch(() => undefined);
    const now = new Date();
    try {
      const usage = await getUsage(kv, now);
      const text = await buildMarketSummary(
        providersForLane(env, "light", usage.calls),
        { coingecko: env.COINGECKO_API_KEY, newsdata: env.NEWSDATA_API_KEY },
        now,
      );
      await ctx.reply(text, { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
    } catch (err) {
      await ctx.reply("I couldn't build the market summary just now. Try again in a few minutes.");
      await notifyOwner(ctx.api, kv, owner, "market", `Market summary failed: ${describe(err)}`, HOUR);
    }
  });

  bot.command("brief", async (ctx) => {
    if (!allowed(ctx)) return;
    const last = (await kv.get("brief:last", "json")) as { day: string; parts: string[] } | null;
    const today = dayKey(new Date());
    if (!last) {
      await ctx.reply("There's no brief yet. The first one is posted at 8 am Singapore time.");
      return;
    }
    if (last.day !== today) await ctx.reply(`Today's brief comes out at 8 am. Here's the one from ${last.day}:`);
    await sendHtmlParts(ctx.api, ctx.chat!.id, last.parts);
  });

  bot.command("health", async (ctx) => {
    if (ctx.from?.id !== owner) return;
    await ctx.reply(await healthText(ctx, env));
  });

  bot.on(["message:text", "message:caption"], async (ctx) => {
    if (!allowed(ctx)) return;
    const msg = ctx.message;
    const text = msg.text ?? msg.caption ?? "";
    if (text.startsWith("/")) return; // a command for another bot, or one we don't have
    if (isStale(msg.date, Date.now())) return; // never answer questions from a long outage

    const username = ctx.me.username ?? "";
    const isReplyToBot = msg.reply_to_message?.from?.id === ctx.me.id;
    const isPrivate = ctx.chat.type === "private";
    if (!isPrivate && !isReplyToBot && !mentionsBot(text, username)) return;

    const question = stripMention(text, username);
    if (!question) {
      await ctx.reply("Hey, you mentioned me but didn't ask anything! Try again with a question 😊", {
        reply_parameters: { message_id: msg.message_id },
      });
      return;
    }
    await answerQuestion(ctx, env, question, msg.message_id);
  });
}

async function answerQuestion(
  ctx: Context,
  env: Env,
  question: string,
  replyTo: number,
  forcedLane?: "light" | "heavy",
): Promise<void> {
  const kv = env.ASKGEM_KV;
  const owner = ownerId(env);
  const chatId = ctx.chat!.id;
  const now = new Date();
  await ctx.replyWithChatAction("typing").catch(() => undefined);

  const [history, usage] = await Promise.all([getHistory(kv, chatId), getUsage(kv, now)]);
  usage.questions += 1;
  const lane = forcedLane ?? pickLane(question);

  // 1. Search only when the question needs fresh facts, and only within today's free budget.
  //    Research questions get 5 results, quick ones 3.
  let results: SearchResult[] | null = null;
  let note = "";
  if (env.TAVILY_API_KEY && needsSearch(question)) {
    const limit = Number(env.SEARCH_DAILY_LIMIT || "30");
    if (usage.searches >= limit) {
      note = SEARCH_USED_UP_NOTE;
    } else {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 6_000);
      try {
        results = await tavilySearch(env.TAVILY_API_KEY, question, c.signal, lane === "heavy" ? 5 : 3);
        usage.searches += 1;
      } catch {
        note = SEARCH_FAILED_NOTE;
      } finally {
        clearTimeout(t);
      }
    }
  }

  // 2. Ask the lane's models in turn (a failed quick question moves up to the research models).
  const prompt = buildPrompt(question, history, results, now);
  const { result, lane: answeredLane } = await askLane(env, lane, prompt, usage);

  // 3. Reply, record, and alert only when it matters.
  if (result.ok) {
    usage.answered += 1;
    const show = (env.SHOW_MODEL || "off").toLowerCase();
    const footer =
      show === "all" || (show === "heavy" && answeredLane === "heavy")
        ? `\n\n(${answeredLane === "heavy" ? "Deep answer" : "Quick answer"}: ${result.provider})`
        : "";
    const body = `${result.text}${note ? `\n\n${note}` : ""}${footer}`;
    for (const [i, piece] of splitMessage(body).entries()) {
      await ctx.reply(piece, i === 0 ? { reply_parameters: { message_id: replyTo } } : {});
    }
    history.push(`User: ${question}`, `Assistant: ${result.text}`);
    await putHistory(kv, chatId, history);
  } else {
    usage.errors += 1;
    usage.lastError = result.failures.map((f) => `${f.provider}: ${f.kind}`).join(", ") || "no models available";
    usage.lastErrorAt = now.toISOString();
    await ctx.reply(errorLine(overallKind(result.failures)), { reply_parameters: { message_id: replyTo } });
  }
  await putUsage(kv, now, usage);

  for (const a of alertsFor(result.failures, result.ok)) {
    await notifyOwner(ctx.api, kv, owner, a.key, a.text, a.cooldown);
  }
}

async function healthText(ctx: Context, env: Env): Promise<string> {
  const now = new Date();
  const usage: Usage = await getUsage(env.ASKGEM_KV, now);
  const limit = Number(env.SEARCH_DAILY_LIMIT || "30");
  const list = (r: Record<string, number>) =>
    Object.entries(r)
      .map(([k, v]) => `${k} ${v}`)
      .join(", ") || "none yet";
  const lines = [
    "🩺 askGem health (today, Singapore time)",
    "",
    `Questions: ${usage.questions}, answered: ${usage.answered}, failed: ${usage.errors}`,
    `By lane: ${list(usage.byLane)}`,
    `Answered by: ${list(usage.byProvider)}`,
    `Calls per model (counts toward caps): ${list(usage.calls)}`,
    `Web searches: ${usage.searches} of ${limit}${env.TAVILY_API_KEY ? "" : " (no Tavily key set)"}`,
    `Last error: ${usage.lastError ? `${usage.lastError} at ${usage.lastErrorAt}` : "none today"}`,
    `This chat's id: ${ctx.chat?.id} (put a group's id in BRIEF_CHAT_ID to post the brief there)`,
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

/** Daily check (cron, 9 am Singapore): DM the owner only if Telegram reports delivery problems. */
export async function dailyCheck(env: Env): Promise<void> {
  const bot = await makeBot(env);
  const info = await bot.api.getWebhookInfo();
  const problems: string[] = [];
  const dayAgo = Date.now() / 1000 - 86400;
  if (!info.url) problems.push("no webhook is set, so the bot receives nothing. Run npm run set-webhook.");
  if (info.last_error_date && info.last_error_date > dayAgo) {
    problems.push(`Telegram couldn't deliver a message in the last day: ${info.last_error_message}`);
  }
  if (info.pending_update_count > 5) problems.push(`${info.pending_update_count} messages are waiting to be delivered.`);
  if (problems.length) {
    await notifyOwner(bot.api, env.ASKGEM_KV, ownerId(env), "webhook", problems.join(" "), 20 * HOUR);
  }
}

/**
 * The brief lane, for the daily-brief job: POST /llm/brief with {"system": "...", "user": "..."}.
 * Running it here keeps one model list and one daily count, so the 3.8 Flash cap stays accurate.
 */
export async function briefCompletion(env: Env, prompt: Prompt): Promise<AskResult> {
  const now = new Date();
  const usage = await getUsage(env.ASKGEM_KV, now);
  // A direct request has no 30-second background limit, so the brief gets longer attempts.
  const { result } = await askLane(env, "brief", prompt, usage, { totalMs: 90_000, perAttemptMs: 45_000 });
  await putUsage(env.ASKGEM_KV, now, usage);
  if (!result.ok) {
    const bot = await makeBot(env);
    const summary = result.failures.map((f) => `${f.provider}: ${f.kind}`).join(", ") || "no models available";
    await notifyOwner(bot.api, env.ASKGEM_KV, ownerId(env), "brief", `The daily brief got no answer from any model. ${summary}`, 6 * HOUR);
  }
  return result;
}

/** Send HTML parts; if Telegram refuses the formatting, send the same words as plain text. */
export async function sendHtmlParts(api: Bot["api"], chatId: number | string, parts: string[]): Promise<void> {
  for (const part of parts) {
    try {
      await api.sendMessage(chatId, part, { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
    } catch {
      const plain = part
        .replace(/<[^>]+>/g, "")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&");
      await api.sendMessage(chatId, plain, { link_preview_options: { is_disabled: true } });
    }
  }
}

function marketLinesFor(env: Env, fetchImpl?: typeof fetch): () => Promise<string[]> {
  return async () => {
    const [indices, crypto] = await Promise.all([fetchIndices(fetchImpl), fetchCrypto(env.COINGECKO_API_KEY, fetchImpl)]);
    const pct = (n: number) => `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;
    const lines: string[] = [];
    for (const [name, q] of Object.entries(indices)) if (q) lines.push(`${name}: ${q.close.toFixed(2)} (${pct(q.changePct)})`);
    for (const [name, c] of Object.entries(crypto)) lines.push(`${name}: $${c.price.toFixed(0)} (${pct(c.changePct)})`);
    return lines;
  };
}

interface SavedCollection extends Collected {
  day: string;
  at: number;
}

/** Step 1 of the brief (7:55 am cron, or POST /llm/brief/collect): collect and group, then save to KV. */
export async function collectDailyBrief(env: Env, opts: { now?: Date; fetchImpl?: typeof fetch } = {}): Promise<Collected> {
  const now = opts.now ?? new Date();
  const collected = await collectClusters(env.NEWSDATA_API_KEY, now, opts.fetchImpl);
  const saved: SavedCollection = { ...collected, day: dayKey(now), at: now.getTime() };
  await env.ASKGEM_KV.put("brief:clusters", JSON.stringify(saved), { expirationTtl: 86400 });
  return collected;
}

/**
 * The daily brief: build it with the brief lane, post it to BRIEF_CHAT_ID (or your private
 * chat with the bot), and keep a copy for /brief. Runs from the 8 am cron, or from
 * POST /llm/brief/run for a test. Each day's brief is sent once unless force is set.
 */
export async function runDailyBrief(
  env: Env,
  opts: { force?: boolean; now?: Date; fetchImpl?: typeof fetch } = {},
): Promise<{ sent: boolean; reason?: string; result?: BriefResult }> {
  const kv = env.ASKGEM_KV;
  const now = opts.now ?? new Date();
  const day = dayKey(now);
  if (!opts.force && (await kv.get(`brief:sent:${day}`))) return { sent: false, reason: "already sent today" };

  const usage = await getUsage(kv, now);
  const ask: AskFn = async (prompt) => {
    // A cron run may take minutes, so the brief gets longer attempts than a chat answer.
    const { result } = await askLane(env, "brief", prompt, usage, { totalMs: 120_000, perAttemptMs: 50_000 });
    return result.ok
      ? { ok: true, text: result.text, provider: result.provider }
      : { ok: false, why: result.failures.map((f) => `${f.provider}: ${f.kind}`).join(", ") || "no models available" };
  };
  const profile = ((await kv.get("brief:profile")) ?? "").trim() || EXAMPLE_PROFILE;
  // Use the stories collected at 7:55 if they're from the last 3 hours; otherwise collect now.
  const saved = (await kv.get("brief:clusters", "json")) as SavedCollection | null;
  const collected =
    saved && saved.day === day && now.getTime() - saved.at < 3 * 3600_000
      ? saved
      : await collectClusters(env.NEWSDATA_API_KEY, now, opts.fetchImpl);
  const result = await writeBrief({
    ask,
    profile,
    clusters: collected.clusters,
    perSource: collected.perSource,
    now,
    fetchImpl: opts.fetchImpl,
    marketLines: marketLinesFor(env, opts.fetchImpl),
  });
  await putUsage(kv, now, usage);

  const bot = await makeBot(env);
  const chatId = env.BRIEF_CHAT_ID || env.OWNER_ID;
  await sendHtmlParts(bot.api, chatId, result.parts);
  await kv.put(`brief:sent:${day}`, "1", { expirationTtl: 2 * 86400 });
  await kv.put("brief:last", JSON.stringify({ day, parts: result.parts }), { expirationTtl: 3 * 86400 });

  if (!result.usedAi) {
    await notifyOwner(
      bot.api,
      kv,
      ownerId(env),
      "brief",
      `Today's brief went out as headlines only: ${result.note ?? "the AI step failed"}.`,
      20 * HOUR,
    );
  }
  const deadFeeds = Object.entries(result.perSource)
    .filter(([, n]) => n === 0)
    .map(([name]) => name);
  if (deadFeeds.length) {
    await notifyOwner(
      bot.api,
      kv,
      ownerId(env),
      `feeds:${deadFeeds.join(",")}`,
      `These news sources returned nothing for today's brief: ${deadFeeds.join(", ")}. Their feed address may have changed.`,
      3 * 86400,
    );
  }
  return { sent: true, result };
}

/** Last-resort alert for an error none of the handlers planned for. */
export async function reportUnexpected(env: Env, err: unknown): Promise<void> {
  try {
    const bot = await makeBot(env);
    const name = err instanceof Error ? err.name : "Error";
    await notifyOwner(bot.api, env.ASKGEM_KV, ownerId(env), `unexpected:${name}`, `Unexpected error: ${describe(err)}`, HOUR);
  } catch {
    /* nothing more we can do; it is still in the Workers logs */
  }
}
