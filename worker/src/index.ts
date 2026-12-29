/**
 * askGem on Cloudflare Workers.
 *
 * Telegram POSTs each update to /telegram/<WEBHOOK_SECRET>. The Worker checks the secret,
 * answers Telegram with 200 straight away, and does the real work in the background
 * (ctx.waitUntil, up to 30 seconds). Telegram never waits, so it never resends a message.
 *
 * Every morning two cron runs build the daily brief: 7:55 am Singapore collects and groups the
 * stories, and 8:00 am scores, writes and posts it. POST /llm/brief/collect and /llm/brief/run do
 * the same on demand, for testing.
 */
import type { Update } from "grammy/types";
import { briefCompletion, collectDailyBrief, dailyCheck, makeBot, reportUnexpected, runDailyBrief } from "./bot";
import type { Env } from "./env";

/** 7:55 am Singapore: collect and group the stories. 8:00 am: score, write and post. */
export const COLLECT_CRON = "55 23 * * *";
export const BRIEF_CRON = "0 0 * * *";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return new Response("ok", { headers: { "content-type": "text/plain" } });
    }

    // Test the brief by hand, in two calls like the two morning runs (each needs
    // Authorization: Bearer <BRIEF_TOKEN>): POST /llm/brief/collect, then POST /llm/brief/run.
    // The run posts to the brief chat even if today's brief was already sent.
    if (request.method === "POST" && url.pathname === "/llm/brief/collect") {
      if (!env.BRIEF_TOKEN || request.headers.get("authorization") !== `Bearer ${env.BRIEF_TOKEN}`) {
        return new Response("Unauthorized", { status: 401 });
      }
      const collected = await collectDailyBrief(env);
      return Response.json({ stories: collected.clusters.length, perSource: collected.perSource });
    }
    if (request.method === "POST" && url.pathname === "/llm/brief/run") {
      if (!env.BRIEF_TOKEN || request.headers.get("authorization") !== `Bearer ${env.BRIEF_TOKEN}`) {
        return new Response("Unauthorized", { status: 401 });
      }
      const out = await runDailyBrief(env, { force: true });
      return Response.json({
        sent: out.sent,
        usedAi: out.result?.usedAi,
        models: out.result?.models,
        stories: out.result?.storyCount,
        perSource: out.result?.perSource,
        note: out.result?.note,
      });
    }

    // The brief lane, for the daily-brief job. Needs Authorization: Bearer <BRIEF_TOKEN>.
    if (request.method === "POST" && url.pathname === "/llm/brief") {
      if (!env.BRIEF_TOKEN || request.headers.get("authorization") !== `Bearer ${env.BRIEF_TOKEN}`) {
        return new Response("Unauthorized", { status: 401 });
      }
      let body: { system?: unknown; user?: unknown };
      try {
        body = (await request.json()) as { system?: unknown; user?: unknown };
      } catch {
        return new Response("Bad request", { status: 400 });
      }
      if (typeof body.user !== "string" || !body.user) return new Response("Bad request", { status: 400 });
      const result = await briefCompletion(env, { system: typeof body.system === "string" ? body.system : "", user: body.user });
      return Response.json(
        result.ok ? { text: result.text, model: result.provider } : { error: "no model answered", failures: result.failures },
        { status: result.ok ? 200 : 503 },
      );
    }

    if (request.method !== "POST" || !env.WEBHOOK_SECRET || url.pathname !== `/telegram/${env.WEBHOOK_SECRET}`) {
      return new Response("Not found", { status: 404 });
    }
    if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
      return new Response("Unauthorized", { status: 401 });
    }

    let update: Update;
    try {
      update = (await request.json()) as Update;
    } catch {
      return new Response("Bad request", { status: 400 });
    }

    ctx.waitUntil(
      (async () => {
        try {
          const bot = await makeBot(env);
          await bot.handleUpdate(update);
        } catch (err) {
          console.error("update failed", err);
          await reportUnexpected(env, err);
        }
      })(),
    );
    return new Response("ok");
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const job: Promise<unknown> =
      event.cron === COLLECT_CRON ? collectDailyBrief(env) : event.cron === BRIEF_CRON ? runDailyBrief(env) : dailyCheck(env);
    ctx.waitUntil(
      job.then(
        () => undefined,
        async (err) => {
          console.error("scheduled job failed", event.cron, err);
          await reportUnexpected(env, err);
        },
      ),
    );
  },
} satisfies ExportedHandler<Env>;
