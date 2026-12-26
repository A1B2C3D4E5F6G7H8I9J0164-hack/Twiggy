# Twiggy Genie

Order food from any AI assistant over MCP, or from Twiggy's own chat. One service holds the commerce API, the MCP server at `/mcp` and the Genie web app.

## Run it

Needs Node 22 or later. No database or API key is required to try it.

```bash
npm ci
npm start            # http://localhost:3000, sign up and chat
npm test
npm run eval
```

To use a real model, copy `.env.example` to `.env` and set `LLM_PROVIDER` and `LLM_API_KEY`. Without them Genie uses a rule-based offline planner. It covers common ordering phrases in English and Hinglish, and is not a general language model.

## Get a test token

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"tg_..."}
```

Each call creates a fresh user. Signed-in users can also create a token in the web app under "Connect another assistant".

Supported diets: `veg`, `jain`, `eggetarian`, `nonveg`. Allergens: `dairy`, `egg`, `gluten`, `peanut`, `shellfish`, `soy`, `tree_nut`. An unknown allergen is rejected, not ignored.

## Connect an MCP client

MCP Inspector:

```bash
npx @modelcontextprotocol/inspector --cli http://localhost:3000/mcp --transport http \
  --header "Authorization: Bearer $TOKEN" --method tools/list
```

Cursor (`~/.cursor/mcp.json`):

```json
{ "mcpServers": { "twiggy": { "url": "https://YOUR-HOST/mcp", "headers": { "Authorization": "Bearer tg_..." } } } }
```

Claude Desktop (`claude_desktop_config.json`), through the `mcp-remote` bridge:

```json
{ "mcpServers": { "twiggy": { "command": "npx",
  "args": ["-y", "mcp-remote", "https://YOUR-HOST/mcp", "--header", "Authorization:${AUTH}"],
  "env": { "AUTH": "Bearer tg_..." } } } }
```

Inspector has been tested against this server. The Cursor and Claude Desktop configs have not.

Tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.

## Guardrails

| Rule | Where it is enforced |
|---|---|
| No allergen or diet-breaking dish | Search and menu hide them; add, preview and place refuse them |
| No order without a preview | `place_order` needs an unexpired, single-use id bound to that user, cart and address |
| Ask again above ₹2,000 | No id is issued until `preview_order` receives the exact total; Genie needs two separate yeses |
| Injected restaurant text | Descriptions are never sent to a model or MCP client; no tool can change the address |
| Genie waits for "yes" | The model is not given `place_order`; code calls it when a whole message is a yes |

**Limit:** an MCP server cannot prove a human said yes. An external assistant could call `preview_order` and `place_order` back to back. The id guarantees a preview of that exact cart happened; showing it to the user is the client's job. Genie enforces the human step itself.

## Eval results

`npm run eval` creates a user per intent through `/api/eval/token`, chats with Genie, says "yes" where an order is expected, and checks cart and order contents against the raw dataset.

**These numbers are for the offline planner, not an LLM.** No model key was available when they were produced. Latency is local, in-process, with embedded Postgres.

| Metric | Value |
|---|---|
| Intent file | data/intents.json (40 intents) |
| Planner | rules (offline, no model) |
| Task success | 40/40 (100%) |
| Constraint violations | 0 |
| Avg tool calls per intent | 2.9 |
| Latency per intent, all turns (avg / p95) | 51 ms / 99 ms |
| Tokens (in / out) | 0 / 0 |
| Model cost, total | $0 (no model) |

The planner was tuned against these 40 intents, so 100% mostly shows that nothing has regressed. The 40 are also repetitive: a few request types across six cities.

**Held-out check.** `evals/heldout.json` has 10 paraphrases written before the agent code. The first run scored 9/10 ([transcript metrics](evals/heldout-first-run.md)). After the fixes below it scores 10/10 ([after](evals/heldout-after-fixes.md)), which is no longer a held-out number.

Run with a model: set the variables above, then `npm run eval -- --out evals/results-llm.md`. Against a deployment: `npm run eval -- --url https://YOUR-HOST`.

### Failures found and what changed

1. **A pass that was wrong.** "something spicy under 300, no peanuts" searched *for* peanut, because Peanut Chikki is a dish. It then offered a substitute, so the scorer passed it. Found by using the web app. Ruled-out ingredients are now removed before looking for dish words, the scorer fails a satisfiable request that isn't filled, and there is a test.
2. **"order whatever Dosa Junction recommends"** read "Dosa" in the restaurant name as the dish. It passed only because nothing was added. Restaurant names are now stripped first.
3. **"sweet craving under 200"** in a city with no dessert places gave up. It now offers the closest safe dish in another cuisine and waits for a yes.
4. **Scorer error.** "a dessert under 150" was marked failed in a city where nothing safe costs that little. Declining is correct, and the scorer now checks the dataset for that.

## Design choices worth knowing

- Totals are dish prices only: no delivery fee or tax.
- ETA is the longest prep time plus straight-line distance at 20 km/h.
- "Closed" means `is_open: false`. Set `ENFORCE_OPEN_HOURS=true` to also apply `open_hours` (IST).
- A new account's delivery pin is the centre of its city's restaurants; change it in the profile or with `PUT /api/profile`.
- An allergy mentioned in chat is saved to the profile. Removing it is a deliberate profile edit.
- A budget stated in chat ("under 300") is a hard cap for that order. The profile budget only warns.

## Features

Streaming chat with a tool-call trace, live cart, order updates pushed over SSE, "my usual" from past orders, Hinglish phrases, voice input and spoken replies (browser Web Speech API; needs a supporting browser and was not tested with a real microphone), time-of-day suggestions. Group ordering is not built.

With a real model, replies stream token by token. The offline planner sends each sentence whole.

## Deploy

`Dockerfile` and `render.yaml` are included (not yet deployed). Set `DATABASE_URL` in production (MongoDB `mongodb+srv://...` / `mongodb://...` or Postgres `postgres://...`; optional `MONGODB_DB` selects the MongoDB database name, defaulting to `twiggy_genie`): the embedded database lives on the container's disk and is lost on redeploy. Run a single instance, as the one-turn-at-a-time chat lock and rate limits are in memory. `/api/eval/token` is public by contract; set `EVAL_TOKEN_ENABLED=false` once grading is over.

See [ARCHITECTURE.md](ARCHITECTURE.md).
