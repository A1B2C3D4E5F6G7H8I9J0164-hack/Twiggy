# Architecture

```
Claude / Cursor / Inspector ──Bearer──┐
                                      ▼
Browser ──cookie──► /api/chat ──► Genie ──Bearer──► /mcp ──┐
   │                  controller + planner                 ▼
   └──cookie──► /api/cart, /orders, /profile ────────► services ──► MongoDB / Postgres
                                                           ▲
                                              order simulator (timer)
```

One Node process (Express, TypeScript). Genie is a real MCP client of `/mcp` over Streamable HTTP, so it has no private path to the data for ordering. The REST API and the MCP tools call the same service functions, which is where every rule lives.

| Folder | Contents |
|---|---|
| `src/domain` | Pure rules: diet, allergens, distance, open hours |
| `src/services` | Auth, catalog, cart, checkout, orders |
| `src/mcp` | The eight tools with input and output schemas |
| `src/agent` | Controller, LLM loop, offline planner, language helpers |
| `src/api` | REST, SSE, sessions |
| `public` | Web app, plain JavaScript |

## Why the confirmation id lives in code

A prompt saying "ask before ordering" can be ignored by a model, or overridden by text it reads. A server-issued id can't be invented. `place_order` accepts it only if it is unused, unexpired, issued to this user, and the hash of restaurant, items, quantities, prices and address still matches. Placement runs in one transaction with the user row locked, so parallel calls create one order. Allergen, diet and open checks run again at that moment, because the profile may have changed since the preview.

It does not prove that a person agreed. See the limit noted in the README.

## How Genie decides to ask or act

The controller (`agent/genie.ts`) runs before any planner:

1. A newly mentioned allergy is saved first.
2. A whole-message "yes" or "no" to a pending preview or offer is handled by code. "yes but spicier" is not a yes.
3. Anything else drops the pending preview and goes to the planner.
4. If the cart changed, the controller previews it and writes the preview text itself. The total shown is never model-generated.

The planner asks when there is nothing to search on (no dish, cuisine, meal, price, taste or restaurant), or when "make it two" has nothing to refer to. It asks at most once, then acts. If a request can't be met safely, it offers a substitute and adds it only after a yes.

## Untrusted data

Some restaurant descriptions try to instruct the assistant. They are stored but never selected by any query that feeds a tool. Names are reduced to a safe character set. Even a fully hijacked model can only search and edit the cart: it has no ordering tool, no address tool, and cannot add unsafe dishes. `test/genie.test.ts` checks this with a scripted hostile model.

## Data model

`users` (with profile), `tokens` (SHA-256 only), `restaurants`, `dishes`, `cart_items` (keyed by user and dish), `confirmations`, `orders` (items copied in, so history survives menu changes), `chat_sessions`. Passwords use scrypt.

## Order simulator

Status is computed from the order's age and only moves forward, so restarts lose nothing. A timer and every read apply it.
