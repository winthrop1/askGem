/**
 * The Durable Object: saved state, plus the brief and breaking-news jobs. Jobs run here because a
 * Durable Object gets 30 s of CPU per request, and a free Worker gets 10 ms.
 */
import { DurableObject } from "cloudflare:workers";
import { ownerId, type Env } from "./env";
import { dayKey, type Store } from "./store";
import { briefStep, postBrief, postTestBrief, type BuildStep } from "./jobs";
import { checkBreaking } from "./breaking";
import { telegram } from "./telegram";

interface Row {
  v: string;
  /** Expiry, ms since epoch. */
  exp?: number;
}

/** The brief being made. One at a time: a newer request replaces an older one. */
interface BriefJob {
  id: number;
  step: BuildStep | "post" | "report";
  /** Set for a test run: it is posted when built, and this chat hears if it fails. */
  testChat?: number;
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

  /** 7:30 am: start building. Each step is a separate run of the alarm. */
  async startBrief(): Promise<void> {
    await this.queue({ id: Date.now(), step: "pick" });
  }

  /** A test brief. It is built by the alarm too, so questions aren't held up behind it. */
  async requestBriefNow(chatId: number): Promise<void> {
    await this.queue({ id: Date.now(), step: "pick", testChat: chatId });
  }

  /** 8 am: post today's brief, or note that it should go out as soon as it is built. */
  async postBrief(): Promise<{ sent: boolean; reason?: string }> {
    const result = await postBrief(this.env, this.local());
    if (result.reason === "not built yet") {
      await this.save("brief:due", dayKey(new Date()), 86400);
      if (!(await this.read("brief:job"))) await this.startBrief();
    }
    return result;
  }

  private async queue(job: BriefJob): Promise<void> {
    // The hour's limit stops a run that was cut off from blocking the next one.
    await this.save("brief:job", JSON.stringify(job), 3600);
    await this.ctx.storage.setAlarm(Date.now());
  }

  /** Move a job on, unless a newer request has taken its place. */
  private async advance(job: BriefJob): Promise<void> {
    const current = await this.read("brief:job");
    if (current && (JSON.parse(current) as BriefJob).id === job.id) await this.queue(job);
  }

  // Every step, the post and any error message are separate runs, because each run gets its own
  // allowance of 50 web requests.
  async alarm(): Promise<void> {
    const saved = await this.read("brief:job");
    if (!saved) return;
    const job = JSON.parse(saved) as BriefJob;
    const due = (await this.read("brief:due")) === dayKey(new Date());
    try {
      if (job.step === "post") {
        await this.remove("brief:job");
        if (due) {
          await this.remove("brief:due");
          await postBrief(this.env, this.local());
        } else {
          await postTestBrief(this.env, this.local());
        }
      } else if (job.step === "report") {
        await this.remove("brief:job");
        const bot = await telegram(this.env);
        await bot.api.sendMessage(job.testChat ?? ownerId(this.env), `The brief failed. ${job.why}`);
      } else {
        const next = await briefStep(this.env, this.local(), job.step);
        const post = job.testChat !== undefined || (await this.read("brief:due")) === dayKey(new Date());
        if (next) await this.advance({ ...job, step: next });
        else if (post) await this.advance({ ...job, step: "post" });
        else await this.remove("brief:job");
      }
    } catch (err) {
      console.error("brief failed at", job.step, err);
      if (job.step === "report") return;
      const why = err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 200) : "unknown error";
      await this.queue({ ...job, step: "report", why });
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
