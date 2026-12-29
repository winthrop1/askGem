/** Small Telegram helpers shared by the bot and the scheduled jobs. */
import { Bot, type Api } from "grammy";
import { notifyOwner } from "./alerts";
import { ownerId, type Env } from "./env";
import type { Store } from "./store";
import { splitMessage, splitSections } from "./text";

let cachedBotInfo: Bot["botInfo"] | undefined;

export async function telegram(env: Env): Promise<Bot> {
  // grammY waits 500 s by default, far longer than a question may take.
  const client = { timeoutSeconds: 15 };
  const bot = new Bot(env.TELEGRAM_BOT_TOKEN, cachedBotInfo ? { client, botInfo: cachedBotInfo } : { client });
  if (!cachedBotInfo) {
    // init() retries network errors forever unless it is given a time limit.
    await bot.init(AbortSignal.timeout(10_000) as unknown as Parameters<Bot["init"]>[0]);
    cachedBotInfo = bot.botInfo;
  }
  return bot;
}

/** DM the owner from a scheduled job. Never throws, so a failed warning can't stop the job. */
export async function warnOwner(
  env: Env,
  store: Store,
  warnings: { key: string; text: string; cooldown: number }[],
): Promise<void> {
  if (!warnings.length) return;
  try {
    const bot = await telegram(env);
    for (const w of warnings) await notifyOwner(bot.api, store, ownerId(env), w.key, w.text, w.cooldown);
  } catch (err) {
    console.error("could not warn the owner", err);
  }
}

/** Send HTML; if Telegram refuses the formatting, send the same words as plain text. */
export async function sendHtml(api: Api, chatId: number | string, html: string): Promise<void> {
  const options = { link_preview_options: { is_disabled: true } };
  for (const part of splitSections(html)) await sendOne(api, chatId, part, options);
}

async function sendOne(
  api: Api,
  chatId: number | string,
  html: string,
  options: { link_preview_options: { is_disabled: boolean } },
): Promise<void> {
  try {
    await api.sendMessage(chatId, html, { parse_mode: "HTML", ...options });
  } catch {
    const plain = html
      .replace(/<[^>]+>/g, "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&");
    for (const piece of splitMessage(plain)) await api.sendMessage(chatId, piece, options);
  }
}
