# Architecture

One Node service does everything: the commerce API, the MCP server at `/mcp`, and the Genie web app. Genie has no private shortcut. It orders food through `/mcp` with the user's own token, like any outside assistant.

```mermaid
flowchart LR
  subgraph Clients
    Web[Genie web app<br/>React]
    Ext[Outside assistants<br/>MCP Inspector, Cursor]
  end
  subgraph Service[One Node service on Render]
    Chat[Genie agent<br/>/api/chat]
    MCP[MCP server<br/>/mcp]
    API[REST API and live events<br/>/api]
    Core[Services: catalog, cart, orders<br/>every rule is enforced here]
  end
  DB[(Postgres on Neon)]
  LLM[Gemini]
  Web -->|message| Chat
  Web -->|cart, orders, SSE| API
  Ext -->|bearer token| MCP
  Chat -->|MCP over HTTP<br/>user's token| MCP
  Chat <-->|prompt, tool calls| LLM
  MCP --> Core
  API --> Core
  Core --> DB
```

## How an order is placed

```mermaid
sequenceDiagram
  actor U as User
  participant G as Genie (code)
  participant L as Gemini
  participant M as /mcp
  U->>G: something spicy under 300
  G->>L: message + tools (no place_order)
  L->>M: search_restaurants, add_to_cart, preview_order
  M-->>L: preview + confirmation id
  L-->>U: Here is the preview. Shall I place it?
  U->>G: yes
  G->>G: Clear yes? Preview still valid? Cart unchanged?
  Note over G: Above ₹2,000 the code asks once more
  G->>L: place_order is now available, and required
  L->>M: place_order (the code fills in the id)
  M->>M: Checks id, expiry, cart version, diet and allergens again
  M-->>U: Order placed, live tracking
```

## Rules and where they are enforced

The prompt shapes tone and judgement. It is never the only thing stopping a bad order.

| Rule | Enforced in |
|---|---|
| No allergens, no broken diet | `assertOrderable`: on add to cart, on preview, and again inside the order transaction |
| No order without a preview | `place_order` needs a stored confirmation: this user's, unused, unexpired, same cart version |
| No order without a yes | `decideGate`: Genie's model does not have `place_order` until the user clearly agrees to the preview it was just shown |
| Ask again above ₹2,000 | The preview lists `HIGH_VALUE` as a required acknowledgement, and `place_order` fails without it. In Genie, code writes the second question and waits for a second yes |
| Warn when over budget | Same mechanism with `OVER_BUDGET`. In Genie, the warning is part of the preview and one yes covers it |
| Limits said in chat ("no peanuts") | Read by code and sent with every MCP call. They can only make the profile stricter |
| Price limit said in chat ("under 150") | Read by code. Genie's `preview_order` fails above it, and code asks the user, until they accept that total. Outside assistants see the total in the preview and must check it themselves |
| Text hidden in restaurant data | Instruction-like sentences are removed when the data is loaded. Even if one got through, no tool can change the address or skip the confirmation |

**Limit of the MCP layer:** with an outside assistant, the server can prove that a preview was made, but not that the person saw it. It relies on that assistant to ask. Inside Genie the server reads the user's message itself, so it can check.

### Why the confirmation id lives in code

A model can be talked into things and can invent ids. A database row cannot. The id is random, is tied to one user and one version of the cart, expires after 10 minutes and works once. It is used up in the same transaction that creates the order, so a retry or a double click cannot order twice. In Genie the model never supplies the id at all.

### How Genie decides to ask or act

- **Act** when the message has anything concrete: a dish, cuisine, diet, spice level, price or time.
- **Ask one question** when there is nothing to act on ("something nice"), or when it refers to something that does not exist ("make it two" with an empty cart).

This part is judgement, so it is in the prompt (`agent/prompt.ts`) and is measured by the evals. Whether a reply counts as "yes" is a safety decision, so that is code (`agent/consent.ts`): every word must be on a short list, so "yes but make it two" is not a yes.

## Data model

```mermaid
erDiagram
  restaurants ||--o{ dishes : serves
  users ||--o{ api_tokens : "signs in with"
  users ||--|| carts : has
  carts ||--o{ cart_items : contains
  dishes ||--o{ cart_items : "is in"
  users ||--o{ order_confirmations : previews
  order_confirmations ||--o| orders : "used once by"
  users ||--o{ orders : places
  orders ||--o{ order_events : "status history"
  users ||--o| chats : "talks in"
```

- **`carts.version`** goes up on every change. A confirmation stores the version it was made from, so any later change makes it invalid.
- **`orders`** keeps a copy of items, prices and address, so later profile or menu changes do not rewrite history.
- **`api_tokens`** stores only a SHA-256 hash of each token.
- **`chats`** lives on the server, so a browser cannot forge an earlier preview.

## Order tracking

Status is worked out from the time since the order was placed, so it is right even after the server slept. A small timer pushes changes to the browser. It stops querying when no order is on its way, because polling around the clock would use up Neon's free compute hours and take the site down.

## Trade-offs

| Choice | Why | Cost |
|---|---|---|
| One service instead of three | One deploy, no CORS, one set of rules | API, MCP and web app scale together |
| Stateless MCP, one server object per request | Survives restarts, no session store | No server-initiated messages |
| Genie calls `/mcp` over HTTP, not functions | Proves the MCP server is complete | A few extra milliseconds per tool call |
| PGlite locally, Postgres in production | No database to install | Two drivers, so CI also runs the server tests on real Postgres |
| Catalogue cached in memory | Fast search over 3,000 dishes | A data change needs a restart |
| Live events held in memory | No Redis | Works for one instance only |
| Consent by word list | Predictable and testable | An unusual yes gets asked again |
| Addresses placed at the city centre | No paid geocoding | Travel times are approximate |
| Opening hours shown; only `is_open` blocks orders | The dataset has both, and reviewers test at any hour | A restaurant can take orders outside its listed hours |
