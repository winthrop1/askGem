# askGem 2 on Cloudflare Workers

A Telegram group assistant on Cloudflare's free plan, using free Gemini models. It speaks as Señor Alpaca (the character is in `src/text.ts`). It answers @mentions, posts a daily news brief at 8 am Singapore time, and sends breaking news as it happens. The original Python bot in the repository root is retired.

**Running live.** The automated tests fake Gemini, Telegram, Tavily and the news sites. Use a test bot first when changing it (see Setup).

## What it does

| | |
| --- | --- |
| Questions | Queued, then answered within 60 seconds or told why not |
| Daily brief | Built from 7:30, posted at 8:00: top 5, world, markets, finance and economics, payments and AI, Singapore, watch list, explainer. One message, or two when it runs long |
| Breaking news | Checked every 15 minutes, day and night. Sent at 9/10 or more |
| Access | Groups you add it to, or approve with /approve. It leaves groups other people add it to |

## Models

| Use | Models, in order |
| --- | --- |
| Brief, breaking news, news questions | gemini-4-hydrogen, gemini-helium, gemini-3.8-flash |
| Everything else | gemini-3.5-flash-lite |

If all three are busy or slow, the brief is written by the small model instead. The three news models allow 20 requests a day each. Two on each are kept for the brief. When the news models run out, breaking news is scored by the small model. Google resets the counts at midnight Pacific time (3 or 4 pm in Singapore). Change the lists and limits in `wrangler.toml`.

## Breaking news

A story is sent only if all of these hold:

1. It is less than 6 hours old.
2. Two different outlets report it, or an official source does. BBC World and BBC Business count as one.
3. The model's scores add up to `ALERT_MIN_SCORE` (9) out of 10: impact 0-4, relevance to your profile 0-4, novelty 0-2.
4. It wasn't already sent in the last two days.

Separately, a daily move of 3% in the STI or S&P 500, or 5% in Brent, is sent straight from Yahoo's price data.

The 15-minute check saves the stories it reads for 36 hours, because feeds drop older items within hours; the brief picks from those too, and skips events the previous day's brief linked to. A free Worker may make only 50 web requests in one run, so the brief is built in separate runs: pick the stories, read the articles, search, then write. Posting is another.

## News sources

CNA, Business Times, BBC World, BBC Business, the US Federal Reserve, Finextra and TechCrunch (RSS); Newsdata.io headlines (brief only, 12 hours late); up to 13 Tavily searches per brief, including official Singapore sites; prices from Yahoo Finance and CoinGecko. Scam stories are always left out. You get a private message if a feed returns nothing.

## Commands

| Command | Who |
| --- | --- |
| @mention or reply, /ask, /deep, /quick, /brief, /marketsummary, /status, /start | Anyone in an approved group |
| /approve (in a group), /health, /profile and /briefnow (private chat) | Only you |

`/profile` shows your news profile; `/profile <text>` saves it. Without one, an example profile is used.

## Setup

You need Node.js 22, a free Cloudflare account, keys from Google AI Studio and Tavily (Newsdata and CoinGecko are optional), and a second bot from BotFather for testing. Type keys only into the wrangler prompts.

1. ```
   cd worker
   npm install
   npx wrangler login
   npx wrangler queues create askgem-questions
   ```
2. Store the secrets. Make `WEBHOOK_SECRET` and `BRIEF_TOKEN` with `openssl rand -hex 32`.
   ```
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put WEBHOOK_SECRET
   npx wrangler secret put OWNER_ID
   npx wrangler secret put GEMINI_API_KEY
   npx wrangler secret put TAVILY_API_KEY
   npx wrangler secret put NEWSDATA_API_KEY
   npx wrangler secret put BRIEF_TOKEN
   ```
3. `npm run check`, then `npm run deploy`. Deploy prints the Worker's address.
4. Point the **test** bot at it:
   ```
   TELEGRAM_BOT_TOKEN=... WEBHOOK_SECRET=... WORKER_URL=https://askgem.<you>.workers.dev npm run set-webhook
   ```
5. Send the bot /start in a private chat, then /profile with your profile.
6. Try the brief now: send the bot `/briefnow` in your private chat. It builds a fresh brief and posts it to the news chat, and the 8 am brief still goes out. Or from a terminal:
   ```
   curl -X POST -H "Authorization: Bearer $BRIEF_TOKEN" https://askgem.<you>.workers.dev/llm/brief/run
   ```

The brief and alerts go to your private chat unless you set the `BRIEF_CHAT_ID` secret to a group's id (/health shows a chat's id).

## Switching the live bot over

After a week of testing: **suspend the Render service first** (the Python bot points Telegram back at Render each time it starts), put the live bot's token in `TELEGRAM_BOT_TOKEN`, deploy, and run `set-webhook` with it. Then send `/approve` in each group the bot is already in. To go back, resume Render.

## Files

| File | What it holds |
| --- | --- |
| `src/index.ts` | Webhook, queue and schedules |
| `src/bot.ts` | Commands and answering |
| `src/brief.ts` | Feeds, grouping, picking, writing and layout |
| `src/jobs.ts` | Building and posting the brief, price lines |
| `src/breaking.ts` | Breaking news |
| `src/state.ts`, `src/store.ts` | Saved state in one Durable Object |
| `src/lanes.ts`, `src/llm.ts` | Model lists, daily limits, Gemini calls |
