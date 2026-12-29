/**
 * The Durable Object: saved state, plus the brief and breaking-news jobs. Jobs run here because a
 * Durable Object gets 30 s of CPU per request, and a free Worker gets 10 ms.
 */
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import type { Store } from "./store";
import { buildBrief, postBrief, postTestBrief } from "./jobs";
import { checkBreaking } from "./breaking";
import { telegram } from "./telegram";

interface Row {
  v: string;
  /** Expiry, ms since epoch. */
  exp?: number;
}

interface TestBrief {
  chatId: number;
  step: "build" | "post" | "report";
  why?: string;
}

export class AskGemStore extends DurableObject<Env> {
  private async row(key: string): Promise<Row | null> {
    const row = await this.ctx.storage.get<Row>(key);
    if (!row) return null;
    if (row.exp && row.exp <= Date.now()) {
      await this.ctx.storage.delete(key);
      return null;
    }
    return row;
  }

  private async save(key: string, v: string, ttlSec?: number): Promise<void> {
    await this.ctx.storage.put<Row>(key, ttlSec ? { v, exp: Date.now() + ttlSec * 1000 } : { v });
  }

  async read(key: string): Promise<string | null> {
    return (await this.row(key))?.v ?? null;
  }

  async write(key: string, value: string, ttlSec?: number): Promise<void> {
    await this.save(key, value, ttlSec);
  }

  async remove(key: string): Promise<void> {
    await this.ctx.storage.delete(key);
  }

  // Storage calls with no other waiting in between are not interleaved with other requests,
  // so these read-then-write steps are safe.
  async add(key: string, deltas: Record<string, number>, ttlSec: number): Promise<void> {
    const row = await this.row(key);
    const counts = row ? (JSON.parse(row.v) as Record<string, number>) : {};
    for (const [k, n] of Object.entries(deltas)) counts[k] = (counts[k] ?? 0) + n;
    await this.save(key, JSON.stringify(counts), ttlSec);
  }

  async take(key: string, ttlSec: number): Promise<boolean> {
    if (await this.row(key)) return false;
    await this.save(key, "1", ttlSec);
    return true;
  }

  /** Delete expired entries (once a day). */
  async sweep(): Promise<number> {
    const all = await this.ctx.storage.list<Row>();
    const old = [...all].filter(([, r]) => r.exp && r.exp <= Date.now()).map(([k]) => k);
    for (let i = 0; i < old.length; i += 128) await this.ctx.storage.delete(old.slice(i, i + 128));
    return old.length;
  }

  private local(): Store {
    return asStore(this);
  }

  async buildBrief(): Promise<{ built: boolean; stories: number; perSource: Record<string, number>; note?: string }> {
    return buildBrief(this.env, this.local());
  }

  async postBrief(force = false): Promise<{ sent: boolean; reason?: string }> {
    return postBrief(this.env, this.local(), { force });
  }

  /** Ask for a test brief. It is built by the alarm, so questions aren't held up behind it. */
  async requestBriefNow(chatId: number): Promise<void> {
    await this.queueTest({ chatId, step: "build" });
  }

  private async queueTest(job: TestBrief): Promise<void> {
    await this.ctx.storage.put<Row>("briefnow", { v: JSON.stringify(job) });
    await this.ctx.storage.setAlarm(Date.now());
  }

  // Building and posting are separate runs: each gets its own allowance of web requests,
  // so a heavy build can't stop the brief (or the error message) from being sent.
  async alarm(): Promise<void> {
    const saved = await this.read("briefnow");
    if (!saved) return;
    const job = JSON.parse(saved) as TestBrief;
    await this.remove("briefnow"); // first, so a failure is never retried on its own
    try {
      if (job.step === "build") {
        await buildBrief(this.env, this.local());
        await this.queueTest({ ...job, step: "post" });
      } else if (job.step === "post") {
        await postTestBrief(this.env, this.local());
      } else {
        const bot = await telegram(this.env);
        await bot.api.sendMessage(job.chatId, `The test brief failed. ${job.why}`);
      }
    } catch (err) {
      console.error("test brief failed", job.step, err);
      if (job.step === "report") return;
      const why = err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 200) : "unknown error";
      await this.queueTest({ chatId: job.chatId, step: "report", why });
    }
  }

  async checkBreaking(): Promise<{ sent: number }> {
    return checkBreaking(this.env, this.local());
  }
}

type Methods = Pick<AskGemStore, "read" | "write" | "remove" | "add" | "take">;

function asStore(target: Methods): Store {
  async function get(key: string, type?: "json"): Promise<any> {
    const v = await target.read(key);
    return v !== null && type === "json" ? JSON.parse(v) : v;
  }
  return {
    get,
    put: async (key, value, options) => void (await target.write(key, value, options?.expirationTtl)),
    delete: async (key) => void (await target.remove(key)),
    increment: async (key, deltas, ttl) => void (await target.add(key, deltas, ttl)),
    claim: async (key, ttl) => await target.take(key, ttl),
  };
}

export function stateStub(env: Env): DurableObjectStub<AskGemStore> {
  return env.STORE.get(env.STORE.idFromName("main"));
}

export function openStore(env: Env): Store {
  return asStore(stateStub(env) as unknown as Methods);
}
