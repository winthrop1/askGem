/**
 * Saved state. Everything lives in one Durable Object (see state.ts), which handles one storage
 * operation at a time, so two jobs running together can't overwrite each other's counts.
 */

export interface Store {
  get(key: string): Promise<string | null>;
  get(key: string, type: "json"): Promise<unknown>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  /** Add to the counters in a saved object, in one step. */
  increment(key: string, deltas: Record<string, number>, ttlSec: number): Promise<void>;
  /** True only for the first caller of this key within the time limit. */
  claim(key: string, ttlSec: number): Promise<boolean>;
}

const DAY = 86400;

/** Day key in Singapore time, e.g. 2026-12-28. Used for usage and the brief. */
export function dayKey(now: Date): string {
  return now.toLocaleDateString("en-CA", { timeZone: "Asia/Singapore" });
}

/** Google resets free Gemini quotas at midnight Pacific time, so model calls are counted by that date. */
export function quotaDay(now: Date): string {
  return now.toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
}

/** Today's counters: questions, answered, errors, searches, "by:<model>". */
export async function getUsage(store: Store, now: Date): Promise<Record<string, number>> {
  return ((await store.get(`usage:${dayKey(now)}`, "json")) as Record<string, number> | null) ?? {};
}

export async function addUsage(store: Store, now: Date, deltas: Record<string, number>): Promise<void> {
  await store.increment(`usage:${dayKey(now)}`, deltas, 8 * DAY);
}

/** Calls made to each model since Google's last reset. */
export async function getCalls(store: Store, now: Date): Promise<Record<string, number>> {
  return ((await store.get(`calls:${quotaDay(now)}`, "json")) as Record<string, number> | null) ?? {};
}

export async function addCalls(store: Store, now: Date, model: string, n = 1): Promise<void> {
  await store.increment(`calls:${quotaDay(now)}`, { [model]: n }, 3 * DAY);
}

const HISTORY_LINES = 10; // last 5 exchanges, like the Python version

export async function getHistory(store: Store, chatId: number): Promise<string[]> {
  return ((await store.get(`hist:${chatId}`, "json")) as string[] | null) ?? [];
}

export async function putHistory(store: Store, chatId: number, lines: string[]): Promise<void> {
  await store.put(`hist:${chatId}`, JSON.stringify(lines.slice(-HISTORY_LINES)), { expirationTtl: 7 * DAY });
}

/** Groups you've approved. */
export async function isApproved(store: Store, chatId: number): Promise<boolean> {
  return (await store.get(`group:${chatId}`)) !== null;
}

export async function setApproved(store: Store, chatId: number, approved: boolean): Promise<void> {
  if (approved) await store.put(`group:${chatId}`, "1");
  else await store.delete(`group:${chatId}`);
}
