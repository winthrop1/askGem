/**
 * Private alerts to the owner, for important problems only.
 * Each kind of alert is sent at most once per cooldown, remembered in KV with an expiry.
 */
import type { Api } from "grammy";
import type { Failure } from "./llm";

export const HOUR = 3600;
export const DAY = 86400;

export async function notifyOwner(
  api: Api,
  kv: KVNamespace,
  ownerId: number,
  key: string,
  text: string,
  cooldownSec: number,
): Promise<boolean> {
  if (!ownerId) return false;
  const mark = `alert:${key}`;
  if (await kv.get(mark)) return false;
  // KV expiry must be at least 60 seconds.
  await kv.put(mark, "1", { expirationTtl: Math.max(60, cooldownSec) });
  try {
    await api.sendMessage(ownerId, `⚠️ askGem: ${text}`);
    return true;
  } catch {
    // The owner hasn't sent the bot /start in a private chat yet, so Telegram refuses.
    return false;
  }
}

/** Decide which alerts a set of failures deserves. Pure, so it can be tested. */
export function alertsFor(failures: Failure[], answered: boolean): { key: string; text: string; cooldown: number }[] {
  const out: { key: string; text: string; cooldown: number }[] = [];
  for (const f of failures) {
    if (f.kind === "gone") {
      out.push({
        key: `gone:${f.provider}`,
        text: `${f.provider} says it's no longer available. Change it in the lane lists in wrangler.toml.`,
        cooldown: DAY,
      });
    } else if (f.kind === "quota") {
      out.push({ key: `quota:${f.provider}`, text: `${f.provider} reached its daily free limit.`, cooldown: DAY });
    } else if (f.kind === "config") {
      out.push({
        key: `config:${f.provider}`,
        text: `${f.provider} refused the request (${f.message.slice(0, 120)}). Check its API key and settings.`,
        cooldown: HOUR,
      });
    }
  }
  if (!answered) {
    const summary = failures.map((f) => `${f.provider}: ${f.kind}`).join(", ") || "no providers configured";
    out.push({ key: "unanswered", text: `A question went unanswered. ${summary}`, cooldown: HOUR });
  }
  return out;
}
