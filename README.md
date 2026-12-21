# Twiggy Genie

Order food from any AI assistant over MCP. Three pieces in one TypeScript service:

- **Twiggy Commerce API**: restaurants, menus, carts, orders and an order-status simulator, seeded from the organisers' dataset.
- **Twiggy MCP server**: remote Streamable HTTP at `/mcp`, bearer token per user.
- **Genie**: Twiggy's own web agent on the same MCP tools *(in progress)*.

> Work in progress for India AI Open, Round 2. The full README (live link, test logins, eval results, AI usage log) is completed before submission.

## Run locally

```bash
npm install
cp .env.example .env        # leave DATABASE_URL empty to use embedded PGlite
npm run dev                 # http://localhost:3000, MCP at http://localhost:3000/mcp
npm test                    # 30 tests: guardrails, confirmation flow, MCP over HTTP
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

## Feature status

| Item | Status |
|---|---|
| M1 Auth and profile | API done (signup/login/profile, per-user tokens); UI pending |
| M2 Commerce API | Done: filters, ETA, carts, lifecycle simulator, closed-restaurant rule |
| M3 MCP server | Done: typed schemas, bearer auth, confirmation-id flow |
| M4 Genie agent | Pending |
| M5 Guardrails in code | Done in the API/MCP layer (diet, allergens, ₹2,000 and budget re-confirmation, injection stripping) |
| M6 Evals | Pending |
