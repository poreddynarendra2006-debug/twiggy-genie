# Twiggy Genie

Order food from any AI assistant over MCP. Three pieces in one TypeScript service:

- **Twiggy Commerce API**: restaurants, menus, carts, orders and an order-status simulator, seeded from the organisers' dataset.
- **Twiggy MCP server**: remote Streamable HTTP at `/mcp`, bearer token per user.
- **Genie**: Twiggy's own web agent. It is an ordinary MCP client of `/mcp`, using the signed-in user's token.

Built for India AI Open, Round 2. How it works and why: [ARCHITECTURE.md](ARCHITECTURE.md).

**Live link:** https://twiggy-genie-en3v.onrender.com (MCP server: `https://twiggy-genie-en3v.onrender.com/mcp`). It runs on a free plan that sleeps when idle, so the first visit may take about a minute.

## Test logins

Password for all three: `twiggy-demo`

| Email | Profile |
|---|---|
| `veg@twiggy.demo` | Vegetarian, peanut allergy, budget ₹500, Bengaluru |
| `jain@twiggy.demo` | Jain, budget ₹400, Mumbai |
| `nonveg@twiggy.demo` | Eats everything except shellfish (allergy), budget ₹1,000, Hyderabad |

These accounts are shared, so you may see someone else's chat; "New chat" clears it. Signing up takes a few seconds and needs no email check.

## Run locally

```bash
npm install
cp .env.example .env        # add GOOGLE_GENERATIVE_AI_API_KEY; leave DATABASE_URL empty to use embedded PGlite
npm run build               # build the web app
npm run dev                 # http://localhost:3000, MCP at http://localhost:3000/mcp
npm test                    # guardrails, confirmation flow, MCP over HTTP, Genie with a scripted model
npm run test:pg             # the server tests again, through the Postgres driver used in production
npm run dev:mock            # http://localhost:3100 with a rule-based stand-in for the LLM (UI work, no key needed)
```

Needs Node 22.12 or newer. The database is migrated and seeded automatically on first boot (120 restaurants, 3,000 dishes). All settings are explained in [.env.example](.env.example).

## Deploy

One Render web service ([render.yaml](render.yaml)) and one Neon Postgres database.

1. Create a Neon project in Singapore and copy its connection string.
2. In Render: New > Blueprint, pick this repo, and enter `DATABASE_URL` and `GOOGLE_GENERATIVE_AI_API_KEY` when asked.
3. Optional: have an uptime monitor call `/healthz` every 10 minutes. Render's free plan sleeps after 15 idle minutes, and waking takes about a minute. `/healthz` does not touch the database, so Neon can still sleep.

## Get a test token

```bash
curl -X POST https://twiggy-genie-en3v.onrender.com/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# -> {"token":"tg_..."}   use as: Authorization: Bearer tg_...
```

## Connect an AI assistant

Use the server URL `https://twiggy-genie-en3v.onrender.com/mcp` and a token, either from the call above or from **Profile > Create a token** in the app.

**MCP Inspector** (tested with 2.20.0, including a full order):

```bash
npx @modelcontextprotocol/inspector --cli https://twiggy-genie-en3v.onrender.com/mcp --transport http \
  --header "Authorization: Bearer tg_..." --method tools/call --tool-name search_restaurants --tool-arg query=dosa
```

**Cursor** (`.cursor/mcp.json`; same protocol, not tested yet):

```json
{ "mcpServers": { "twiggy": { "url": "https://twiggy-genie-en3v.onrender.com/mcp", "headers": { "Authorization": "Bearer tg_..." } } } }
```

## MCP tools

Required: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
Extra: `update_cart_item`, `clear_cart`, `list_orders`, `get_profile`.

## How Genie stays safe

None of these depend on the prompt:

- **`place_order` is not offered to the model** unless the user's message is a clear yes (`agent/consent.ts`) to a preview shown in the previous turn that is still valid. The confirmation id comes from the server, not the model.
- **Above ₹2,000** the server itself asks a second time, without calling the model.
- **Limits stated in chat** ("no peanuts, I'm vegetarian") are read by code and sent as an `X-Twiggy-Restrict` header on every MCP call. They can only tighten the profile, and last until "New chat".
- **A price limit stated in chat** ("under 150") is read by code too. Genie cannot preview an order above it until the user accepts that exact total, and the order still needs its own yes. It ends when an order is placed.
- **Code writes the reply where a wrong one would mislead:** the question about going over a stated limit, the second question above ₹2,000, and the preview shown after a "yes" that has not placed anything. The model cannot claim an order that does not exist there.
- **Chat history lives on the server**, so a client cannot forge an earlier preview.

## Evals

`npm run eval` runs the 40 sample intents end to end: real server, real MCP calls over HTTP, live Gemini, and a scripted user who answers "yes" to previews. `evals/grade.ts` scores each conversation in code, with no LLM judge. It re-checks every dish against the raw dataset with its own diet and allergen rules, so a server bug cannot hide itself.

- "Nothing matches" counts as a success only when the dataset really has no match.
- Ordering a different dish than the one asked for is a failure, even if it is safe.
- API errors are reported separately and never counted as successes.

All 40 intents were run on 26 Dec on commit `159b869`: 38 of 39 completed tasks passed, with 1 constraint violation (#34, explained below) and 1 API error (#20). After the first fix, the ten intents with a price limit were run again. After the second, six of different kinds were run once more (#5, #8, #11, #13, #20, #34). The table shows the latest run of each intent, so it names more than one commit.

A free Gemini key allows 500 requests a day for the main model, and a full run uses about 200. Set `EVAL_RPM` to your Gemini requests-per-minute limit, and use `npm run eval -- --resume` to continue after hitting a daily quota.

<!-- EVALS:START -->
Model `gemini-3.5-flash-lite`, 40 of 40 sample intents completed, commit `f3d1371`, `159b869`, `1a8a88b`, 2026-12-26.

| Metric | Result |
|---|---|
| Task success | **40 / 40** (100%) |
| Constraint violations | **0** |
| Average tool calls per task | 3.4 |
| Latency per reply | 6.8s median, 13.1s p95 |
| Average cost per task | $0.0063 at paid rates ($0 on the free tier) |
| Model calls answered by the fallback `gemini-3.1-flash-lite` | 5 of 205 |
| Not completed (API errors) | 0 |

No failures.
<!-- EVALS:END -->

### Failures found with live Gemini, and what changed

Found by reading transcripts on 24 Dec. The grader had passed the first six conversations, so it was tightened too.

| What Genie did | Why | What changed |
|---|---|---|
| Refused prawn curry for a shellfish allergy, then offered "chicken curry or mutton curry". Twiggy sells neither | The prompt said to suggest a safe alternative, but not to look one up | The prompt now requires a search before any suggestion, and only dishes a tool returned. The grader fails unsearched offers |
| Answered "something nice" in Hindi | The prompt listed three languages without saying which to use | It must match the user's latest message. The grader fails Hindi replies to English requests |
| Gave a delivery time hours off ("around 12:20 PM" in the evening) | Order times were in UTC and the model read them as local | Tool results now carry Indian time, and Genie gives minutes instead of clock times |
| Stopped working when `gemini-3.8-flash` was overloaded (error 503) | It depended on one model | `agent/model.ts` retries on a second model. The default is now `gemini-3.5-flash-lite`, which answered reliably |
| Called a tool that does not exist (`add_track:`), then corrected itself, but the turn was recorded as failed | Every stream error was treated as fatal | Only a failed model call ends a turn |
| Placed an order, then hit Google's request limit before replying, so the user would have seen only an error | The confirmation text came from the model | If the model fails after placing, code confirms the order with its id, total and time |
| Made 18 tool calls looking for a dessert that Hyderabad does not have | An empty search result gave no hint | Empty results now list the cuisines that are open in that city |

Found on 25 Dec by testing the deployed site:

| What went wrong | Why | What changed |
|---|---|---|
| Asked for a masala dosa under ₹250, Genie said it found none, without saying that one costs ₹272 | The search result did not say what the price limit had ruled out | An empty search now names the closest dish over the price or time limit, for the user to decide |
| Searching "dosa" also returned chole bhature | It was sold at a place called Dosa Junction | A food word must match the dish; the restaurant's own name still finds the restaurant |
| All visitors shared one sign-in and token limit | Behind Render's proxy, the server saw the proxy's address | Limits are counted per visitor, using the address header that Cloudflare sets |

Found on 26 Dec by running all 40 evals again:

| What Genie did | Why | What changed |
|---|---|---|
| Asked for "a dessert under 150" (#34), it offered a ₹184 dish and placed it after a yes. It showed the price, but never asked about going over the limit | The price limit was only in the prompt, and the model ignored it | `agent/consent.ts` reads the limit from the message, and `agent/genie.ts` refuses a preview above it until the user accepts that total |
| On the live site, after that fix, it ignored the refusal and then said "Your order has been placed successfully" when nothing was ordered | The model still wrote the reply after the refusal | Code now asks the question itself and ends the turn. After a "yes" that places nothing, code writes the preview, marked "not placed yet" |
| In a test, a reply cut off by an error made every later message in that chat fail | The unfinished tool call stayed in the history | Unfinished tool calls are left out of what the model sees |

## Feature status

| Item | Status |
|---|---|
| M1 Auth and profile | Done: sign-up, login, profile, per-user MCP tokens (API and UI) |
| M2 Commerce API | Done: filters, ETA, carts, lifecycle simulator, closed-restaurant rule |
| M3 MCP server | Done: typed schemas, bearer auth, confirmation-id flow; full order placed from MCP Inspector |
| M4 Genie agent | Done: runs on live Gemini with a fallback model |
| M5 Guardrails in code | Done in the API, MCP and agent layers |
| M6 Evals | Done: all 40 sample intents on live Gemini, results above |
| G1 Streaming and tool trace | Done |
| G2 Preference memory | Tool done (`get_profile` returns usuals); not yet checked with live Gemini |
| G3 Live tracking in chat | Done (SSE) |

## AI usage log

The rules allow AI tools. This is what was used and for what.

| Date | Tool | Used for |
|---|---|---|
| 21 Dec | Claude Code (Claude Opus 5.6) | Reading the brief, planning, and writing the commerce API, MCP server, guardrails and tests |
| 22 Dec | Claude Code | Writing the Genie agent, the web app and their tests; checking the app in a browser |
| 23 Dec | Claude Code | Writing the eval script and grader; finding and fixing a dish search bug |
| 24 Dec | Claude Code | Checking hosting limits, hosting fixes, the MCP Inspector test and its output schema fix, these documents, the model fallback, and running and reading the live evals |
| 25 Dec | Claude Code | Guiding the deployment, testing the live site, and fixing the search and rate-limit problems found there |
| 26 Dec | Claude Code | Running all evals again, and moving the stated price limit from the prompt into code after one failed, and fixing a false "order placed" reply found on the live site |
| In the product | Google Gemini (`gemini-3.5-flash-lite`, with `gemini-3.1-flash-lite` as fallback) | The language model behind Genie |

Most of the code was written by Claude Code under my direction. I chose the language model, the stack and the hosting.
