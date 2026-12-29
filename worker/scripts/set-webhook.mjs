// Points your Telegram bot at the Worker. Run once after the first deploy:
//   TELEGRAM_BOT_TOKEN=... WEBHOOK_SECRET=... WORKER_URL=https://askgem.<you>.workers.dev npm run set-webhook
// Stop the Render service FIRST: every time the old Python bot starts, it points the webhook back at Render.
const { TELEGRAM_BOT_TOKEN, WEBHOOK_SECRET, WORKER_URL } = process.env;
if (!TELEGRAM_BOT_TOKEN || !WEBHOOK_SECRET || !WORKER_URL) {
  console.error("Set TELEGRAM_BOT_TOKEN, WEBHOOK_SECRET and WORKER_URL first.");
  process.exit(1);
}
if (!/^[A-Za-z0-9_-]{1,256}$/.test(WEBHOOK_SECRET)) {
  console.error("WEBHOOK_SECRET may only use letters, numbers, _ and - (make one with: openssl rand -hex 32).");
  process.exit(1);
}
const api = (method, body) =>
  fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  }).then((r) => r.json());

const set = await api("setWebhook", {
  url: `${WORKER_URL.replace(/\/$/, "")}/telegram/${WEBHOOK_SECRET}`,
  secret_token: WEBHOOK_SECRET,
  allowed_updates: ["message", "my_chat_member"],
  drop_pending_updates: false, // keep messages sent while switching over
  max_connections: 10,
});
console.log("setWebhook:", set.ok ? "ok" : set.description);
const info = await api("getWebhookInfo");
// Print the status without the URL, which contains your secret.
const { url, ...rest } = info.result ?? {};
console.log("webhook set:", Boolean(url), rest);
