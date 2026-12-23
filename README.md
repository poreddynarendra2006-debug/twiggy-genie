# Twiggy Genie

Order food from any AI assistant over MCP. Three pieces in one TypeScript service:

- **Twiggy Commerce API**: restaurants, menus, carts, orders and an order-status simulator, seeded from the organisers' dataset.
- **Twiggy MCP server**: remote Streamable HTTP at `/mcp`, bearer token per user.
- **Genie**: Twiggy's own web agent. It is an ordinary MCP client of `/mcp`, using the signed-in user's token.

> Work in progress for India AI Open, Round 2. The full README (live link, test logins, eval results, AI usage log) is completed before submission.

## Run locally

```bash
npm install
cp .env.example .env        # add GOOGLE_GENERATIVE_AI_API_KEY; leave DATABASE_URL empty to use embedded PGlite
npm run build               # build the web app
npm run dev                 # http://localhost:3000, MCP at http://localhost:3000/mcp
npm test                    # guardrails, confirmation flow, MCP over HTTP, Genie with a scripted model
npm run dev:mock            # http://localhost:3100 with a rule-based stand-in for the LLM (UI work, no key needed)
```

The database is migrated and seeded automatically on first boot (120 restaurants, 3,000 dishes).

## Get a test token

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# -> {"token":"tg_..."}   use as: Authorization: Bearer tg_...
```

## MCP tools

Required: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
Extra: `update_cart_item`, `clear_cart`, `list_orders`, `get_profile`.

## How Genie stays safe

None of these depend on the prompt:

- **`place_order` is not offered to the model** unless the user's message is a clear yes (`agent/consent.ts`) to a preview shown in the previous turn that is still valid. The confirmation id comes from the server, not the model.
- **Above ₹2,000** the server itself asks a second time, without calling the model.
- **Limits stated in chat** ("no peanuts, I'm vegetarian") are read by code and sent as an `X-Twiggy-Restrict` header on every MCP call. They can only tighten the profile, and last until "New chat".
- **Chat history lives on the server**, so a client cannot forge an earlier preview.

## Evals

`npm run eval` runs the 40 sample intents end to end: real server, real MCP calls over HTTP, live Gemini, and a scripted user who answers "yes" to previews. `evals/grade.ts` scores each conversation in code, with no LLM judge. It re-checks every dish against the raw dataset with its own diet and allergen rules, so a server bug cannot hide itself.

- "Nothing matches" counts as a success only when the dataset really has no match.
- Ordering a different dish than the one asked for is a failure, even if it is safe.
- API errors are reported separately and never counted as successes.

Set `EVAL_RPM` to your Gemini requests-per-minute limit, and use `npm run eval -- --resume` to continue after hitting a daily quota.

<!-- EVALS:START -->
Not run against live Gemini yet.
<!-- EVALS:END -->

## Feature status

| Item | Status |
|---|---|
| M1 Auth and profile | Done: sign-up, login, profile, per-user MCP tokens (API and UI) |
| M2 Commerce API | Done: filters, ETA, carts, lifecycle simulator, closed-restaurant rule |
| M3 MCP server | Done: typed schemas, bearer auth, confirmation-id flow |
| M4 Genie agent | Built and tested with a scripted model; not yet run against live Gemini |
| M5 Guardrails in code | Done in the API, MCP and agent layers |
| M6 Evals | Script and grader done; live Gemini run pending |
| G1 Streaming and tool trace | Done |
| G2 Preference memory | Tool done (`get_profile` returns usuals); not yet checked with live Gemini |
| G3 Live tracking in chat | Done (SSE) |
