# askGem 2 on Cloudflare Workers

askGem is a Telegram group assistant that answers @mentions with AI. This version runs on Cloudflare Workers' free plan. It never sleeps, it switches AI models by itself when one fails, it posts your daily news brief at 8 am, and it tells you what went wrong in plain words. Everything it uses is free, and it doesn't depend on Gemini alone.

## What changed from the Render version, and why

| Problem in the Python version | What this version does |
| --- | --- |
| Gemini's free limits ran out and the bot said "Oops" | Each kind of question has its own list of free models, tried in turn (see Model lanes) |
| Gemini's thinking used up the 500-token limit, so answers came back empty | Allows 2,048 tokens, switches thinking off on 2.5 Flash, and treats an empty answer as a failure so the next model is tried |
| Render's free tier slept, and messages sent during wake-up were deleted | Workers don't sleep, and waiting messages are never deleted |
| The Gemini call blocked the whole bot, so Telegram resent messages | The Worker answers Telegram at once and does the work in the background |
| No timeout, so "🔍 Searching..." could hang forever | 15 seconds a model, 24 seconds in total, then a plain message |
| Replies to the bot without an @mention were ignored | Replies to the bot's messages and photo captions are answered |
| Search grounding is no longer free on current Gemini models | Free web search through Tavily, only for questions that need fresh facts |
| The bot token was written to Render's logs | Nothing logs request addresses |
| Failures only showed in logs | One plain line in the group, and private alerts to you for important problems only |

## Free limits it runs inside

| Service | Free allowance | How askGem uses it |
| --- | --- | --- |
| Cloudflare Workers | 100,000 requests a day, 10 ms of CPU per request (waiting on the network doesn't count) | One request per Telegram message |
| Workers KV | 100,000 reads and 1,000 writes a day | About 2 writes per question, so roughly 400 questions a day |
| Gemini API, free tier | About 500 requests a day on 3.5 Flash-Lite and about 20 on 3.8 Flash (measured by others; Google doesn't publish it) | Quick questions; the brief |
| Groq, free tier | About 100 requests a day on gpt-oss-120b | Research questions |
| Workers AI | 10,000 Neurons a day, no key needed (about 16 per quick answer on qwen3-30b, about 120 per research answer on gpt-oss-120b) | Fallback in every lane |
| Tavily, free plan | 1,000 searches a month, no card | Capped at 30 a day (SEARCH_DAILY_LIMIT) |
| CoinGecko, Newsdata.io | As before | /marketsummary, and the daily brief (Newsdata's free plan allows 200 requests a day; the brief uses 4) |
| RSS feeds | Free | The daily brief: CNA, Business Times, BBC World, BBC Business, Federal Reserve |

Index prices come from Yahoo Finance's chart data, the same source yfinance reads. It's unofficial and Yahoo can block it; if it does, those lines show N/A and the rest of the summary still posts.

## Model lanes

Every request goes into one of three lanes, and each lane tries its free models in order:

| Lane | Used for | Models, in order |
| --- | --- | --- |
| Light | Chat, definitions, quick facts, follow-ups, market commentary | gemini-3.5-flash-lite, Workers AI qwen3-30b |
| Heavy | Research, comparisons, "explain why", long questions, links | Groq gpt-oss-120b, gemini-3.8-flash, Workers AI gpt-oss-120b, gemini-3.5-flash-lite |
| Brief | The daily brief at 8 am, and `POST /llm/brief` | gemini-3.8-flash, Groq gpt-oss-120b, Workers AI gpt-oss-120b |

The lane is picked by rules in `src/lanes.ts`, with no AI call: research words (compare, vs, pros and cons, explain why, how does, step by step, summarise, should I and others), more than 25 words, more than one question, or a link send a question to Heavy. Everything else goes to Light. Start a question with `/deep` or `/quick` to choose yourself. If every Light model fails, the question moves up to Heavy.

gemini-3.8-flash allows only about 20 free requests a day, so questions stop using it after 15 (`MODEL_DAILY_CAPS`). The brief ignores the cap, so it always has room for its 2 calls.

Change any list in `wrangler.toml` (`LIGHT_MODELS`, `HEAVY_MODELS`, `BRIEF_MODELS`) and deploy. Set `SHOW_MODEL = "heavy"` to add a line naming the model under research answers. `/status` shows the lists, and `/health` shows calls per lane and per model.

## The daily brief

Every morning the bot posts a personal news brief to Telegram. It follows the layout of your sample brief:
**Top of the day** (five items, each with what happened, why it matters to you and its source), then **World**, **Markets**, **Singapore** and **Your fields**, a **Watch list** of dates coming up, and a short **Explainer**. Scam warnings and scam cases are always left out, both by a filter in the code and by the scorer's instructions.

How it's made, in two cron runs so each stays inside the free plan's 10 ms of CPU:

1. **7:55 am Singapore:** fetch the five RSS feeds and Newsdata.io, drop stories older than 36 hours and scam stories, merge reports of the same event, and save the 80 best-covered stories in KV. This used about 6 ms of CPU in tests on realistic feed sizes.
2. **8:00 am Singapore:** the Brief lane scores every story against your profile, the bot reads the start of the top five articles, the Brief lane writes the brief, and the bot posts it. This part used about 2 ms of CPU; waiting for the AI and the websites doesn't count.

If every AI model fails, the bot posts the most-covered headlines instead and tells you privately. It also tells you if a news feed returns nothing, since feed addresses change. Each day's brief is posted once.

- **Your profile:** the scorer judges stories against `brief_profile.md`. Save yours in KV so it stays off GitHub:
  ```
  npx wrangler kv key put brief:profile --path=brief_profile.md --binding=ASKGEM_KV --remote
  ```
  Without it, the bot uses a general example profile.
- **Where it's posted:** your private chat with the bot, unless you set `BRIEF_CHAT_ID` to a group's id. /health in a chat shows that chat's id.
- **/brief:** resends today's brief in the chat, or the latest one before 8 am.
- **Try it now:** run both steps by hand. Each needs your BRIEF_TOKEN, and the second posts the brief even if today's was already sent:
  ```
  curl -X POST -H "Authorization: Bearer $BRIEF_TOKEN" https://askgem.<you>.workers.dev/llm/brief/collect
  curl -X POST -H "Authorization: Bearer $BRIEF_TOKEN" https://askgem.<you>.workers.dev/llm/brief/run
  ```
  The second answers with which models wrote it and how many stories each feed gave.
- **Change the feeds:** edit `FEEDS` in `src/brief.ts`. If Cloudflare ever shows the 7:55 run stopped for using too much CPU, lower `MAX_ITEMS_PER_FEED` (now 25) or remove a feed.

## What you'll see when something goes wrong

In the group, a failed answer gets one line, such as "I've used today's free AI limit. It resets around 4 pm Singapore time." or "That took too long. Try again, or ask a shorter question."

In a private chat, the bot sends you an alert only for:

- a question nobody got an answer to (at most once an hour)
- a model Google has retired (once a day per model)
- a model reaching its daily limit (once a day per model)
- a provider refusing the request, which usually means a wrong key (at most once an hour)
- an error the code didn't plan for (at most once an hour per kind)
- Telegram reporting delivery problems, checked every day at 9 am Singapore time
- leaving a group someone else added it to
- the daily brief going out as headlines only, or a news feed returning nothing

A busy error that a retry fixed, or a slow answer that still arrived, sends nothing.

Send the bot /start in a private chat once, because Telegram doesn't let bots message you first. Then /health, which only you can use, shows today's questions, answers, failures, searches left, model order, the last error and Telegram's delivery status.

## Setup (about 30 minutes, once)

You need Node.js 22, a free Cloudflare account, and free keys from Google AI Studio, Groq and Tavily. Use a second bot from BotFather for testing, never the live token on your Mac.

1. Install and sign in:
   ```
   npm install
   npx wrangler login
   ```
2. Create the storage and paste the id it prints into `wrangler.toml` in place of `REPLACE_WITH_YOUR_KV_NAMESPACE_ID`:
   ```
   npx wrangler kv namespace create ASKGEM_KV
   ```
3. Make a webhook secret with `openssl rand -hex 32`, then store each secret. Each command asks you to paste the value:
   ```
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put WEBHOOK_SECRET
   npx wrangler secret put OWNER_ID
   npx wrangler secret put GEMINI_API_KEY
   npx wrangler secret put GROQ_API_KEY
   npx wrangler secret put TAVILY_API_KEY
   npx wrangler secret put COINGECKO_API_KEY
   npx wrangler secret put NEWSDATA_API_KEY
   npx wrangler secret put BRIEF_TOKEN
   npx wrangler secret put BRIEF_CHAT_ID
   ```
   GROQ, TAVILY, COINGECKO, NEWSDATA, BRIEF_TOKEN and BRIEF_CHAT_ID are optional. Without them, the bot skips that model, search or section, the brief's test commands, or posts the brief to your private chat. BRIEF_TOKEN is any random string, for example from `openssl rand -hex 32`. You can add BRIEF_CHAT_ID later, once /health has shown you the group's id.
4. Check and deploy. Deploy prints your Worker's address, like `https://askgem.<you>.workers.dev`:
   ```
   npm run check
   npm run deploy
   ```
5. **Stop the Render service first.** In the Render dashboard, suspend the askgem service. Every time the Python bot starts, it points Telegram back at Render, which would undo the next step.
6. Point Telegram at the Worker:
   ```
   TELEGRAM_BOT_TOKEN=... WEBHOOK_SECRET=... WORKER_URL=https://askgem.<you>.workers.dev npm run set-webhook
   ```
7. Send the bot /start in a private chat, then /health in your group.
8. Save your brief profile (see The daily brief), then try the brief with the two curl commands there.

To go back to Render, resume the Render service; it sets the webhook back to itself when it starts.

## Everyday commands

| Command | What it does |
| --- | --- |
| `npm run check` | Type check and all 94 tests |
| `npm run deploy` | Deploy to Cloudflare |
| `npx wrangler tail` | Watch the live logs |
| Edit a lane list in `wrangler.toml`, then deploy | Change the models, for example when Google retires one |

The GitHub Actions workflow in `.github/workflows/check.yml` runs `npm run check` on every push. Deploy only after it passes.

## The Python daily brief

The Worker now builds the brief itself (see The daily brief), so the Python `daily_brief.py` on the daily-brief branch isn't needed. `POST /llm/brief` is still there if you ever want another program to use the Brief lane: send `{"system": "...", "user": "..."}` with `Authorization: Bearer <BRIEF_TOKEN>` and it answers `{"text": "...", "model": "..."}`.

## Files

| File | What it holds |
| --- | --- |
| `src/index.ts` | Receives Telegram's webhook, checks the secret, serves the brief endpoints, runs the morning jobs |
| `src/bot.ts` | Commands, mention and reply handling, answering, /health, posting the daily brief |
| `src/brief.ts` | The daily brief: feeds, grouping, scoring, reading, writing and cleaning the HTML |
| `src/lanes.ts` | Which lane a question goes to, the model list per lane, and daily caps |
| `src/llm.ts` | Gemini, Groq and Workers AI calls, timeouts, retries and fallback |
| `src/search.ts` | When to search, and the Tavily call |
| `src/market.ts` | /marketsummary |
| `src/alerts.ts` | Which problems deserve a private alert, and the cooldowns |
| `src/store.ts` | History and daily usage, including calls per model, in KV |
| `src/text.ts` | Prompts, error lines, message splitting |
| `test/` | 94 tests, including whole-message tests and both morning brief runs with every outside service faked |
