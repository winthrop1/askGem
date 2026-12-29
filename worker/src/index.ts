/**
 * askGem on Cloudflare Workers.
 *
 * Telegram POSTs each update to /telegram/<WEBHOOK_SECRET>. The Worker checks the secret, puts the
 * update on a queue and answers 200. The answer step takes one update at a time from the queue and
 * has up to 60 seconds for each question.
 *
 * Schedules: 7:30 am Singapore starts the daily brief, 8:00 posts it, 9:00 checks the webhook,
 * and every 15 minutes breaking news is checked. POST /llm/brief/build and /llm/brief/run do the
 * brief on demand, for testing.
 */
import type { Update } from "grammy/types";
import { dailyCheck, makeBot, reportUnexpected } from "./bot";
import { ownerId, type Env } from "./env";
import { openStore, stateStub } from "./state";

export { AskGemStore } from "./state";

const BUILD_CRON = "30 23 * * *";
const POST_CRON = "0 0 * * *";
const BREAKING_CRON = "*/15 * * * *";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return new Response("ok", { headers: { "content-type": "text/plain" } });
    }

    // Test the brief by hand (each needs Authorization: Bearer <BRIEF_TOKEN>).
    // The run posts to the news chat even if today's brief was already sent.
    if (request.method === "POST" && (url.pathname === "/llm/brief/build" || url.pathname === "/llm/brief/run")) {
      if (!env.BRIEF_TOKEN || request.headers.get("authorization") !== `Bearer ${env.BRIEF_TOKEN}`) {
        return new Response("Unauthorized", { status: 401 });
      }
      // Both only start the work: it runs in steps and takes a few minutes.
      if (url.pathname.endsWith("/build")) await stateStub(env).startBrief();
      else await stateStub(env).requestBriefNow(ownerId(env));
      return Response.json({ started: true });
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
    // If the queue refuses, this throws, Telegram gets an error and sends the update again.
    await env.QUESTIONS.send(update);
    return new Response("ok");
  },

  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    for (const message of batch.messages) {
      const update = message.body as Update;
      try {
        // A message delivered twice is answered once.
        if (await openStore(env).claim(`update:${update.update_id}`, 86400)) {
          const bot = await makeBot(env);
          await bot.handleUpdate(update);
        }
      } catch (err) {
        console.error("update failed", err);
        await reportUnexpected(env, err);
      }
      message.ack();
    }
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const state = stateStub(env);
    const job: Promise<unknown> =
      event.cron === BREAKING_CRON
        ? state.checkBreaking()
        : event.cron === BUILD_CRON
          ? state.startBrief()
          : event.cron === POST_CRON
            ? state.postBrief()
            : Promise.all([dailyCheck(env), state.sweep()]);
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
