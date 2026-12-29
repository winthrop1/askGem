/**
 * Private alerts to the owner, for important problems only.
 * Each kind of alert is sent at most once per cooldown.
 */
import type { Api } from "grammy";
import type { Failure } from "./llm";
import type { Store } from "./store";

export const HOUR = 3600;
export const DAY = 86400;

export async function notifyOwner(
  api: Api,
  store: Store,
  ownerId: number,
  key: string,
  text: string,
  cooldownSec: number,
): Promise<boolean> {
  const mark = `alert:${key}`;
  if (!ownerId || !(await store.claim(mark, cooldownSec))) return false;
  try {
    await api.sendMessage(ownerId, `⚠️ askGem: ${text}`);
    return true;
  } catch {
    // Not delivered (for example you haven't sent the bot /start yet), so allow another try.
    await store.delete(mark);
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
        text: `${f.provider} says it's no longer available. Change it in the model lists in wrangler.toml.`,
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
    const summary = failures.map((f) => `${f.provider}: ${f.kind}`).join(", ") || "no model had requests left";
    out.push({ key: "unanswered", text: `A question went unanswered. ${summary}`, cooldown: HOUR });
  }
  return out;
}
