/**
 * Saved state in Workers KV (free: 100,000 reads and 1,000 writes a day).
 * A question costs about two writes: the chat's history and today's usage record.
 */

export interface Usage {
  questions: number;
  answered: number;
  errors: number;
  searches: number;
  /** Answers by provider. */
  byProvider: Record<string, number>;
  /** Every call made to a provider today, answered or not. Daily caps are checked against this. */
  calls: Record<string, number>;
  /** Requests by lane. */
  byLane: Record<string, number>;
  lastError?: string;
  lastErrorAt?: string;
}

export function emptyUsage(): Usage {
  return { questions: 0, answered: 0, errors: 0, searches: 0, byProvider: {}, calls: {}, byLane: {} };
}

/** Day key in Singapore time, e.g. 2026-12-28. */
export function dayKey(now: Date): string {
  return now.toLocaleDateString("en-CA", { timeZone: "Asia/Singapore" });
}

export async function getUsage(kv: KVNamespace, now: Date): Promise<Usage> {
  const raw = await kv.get(`usage:${dayKey(now)}`, "json");
  return { ...emptyUsage(), ...((raw as Partial<Usage> | null) ?? {}) };
}

export async function putUsage(kv: KVNamespace, now: Date, usage: Usage): Promise<void> {
  // Kept for 8 days so /health can compare with last week if needed.
  await kv.put(`usage:${dayKey(now)}`, JSON.stringify(usage), { expirationTtl: 8 * 86400 });
}

const HISTORY_LINES = 10; // last 5 exchanges, like the Python version

export async function getHistory(kv: KVNamespace, chatId: number): Promise<string[]> {
  return ((await kv.get(`hist:${chatId}`, "json")) as string[] | null) ?? [];
}

export async function putHistory(kv: KVNamespace, chatId: number, lines: string[]): Promise<void> {
  await kv.put(`hist:${chatId}`, JSON.stringify(lines.slice(-HISTORY_LINES)), { expirationTtl: 7 * 86400 });
}
