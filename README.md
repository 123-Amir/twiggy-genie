# Twiggy Genie

## Project Overview

Twiggy Genie is a food-ordering demo with a Commerce API, a remote MCP server, and a web chat assistant. It lets a user browse a seeded restaurant catalogue, build a cart, review an order, explicitly confirm it, and follow its simulated status.

Users can work through the Genie page or connect an MCP-capable client to the same commerce tools. The catalogue contains 120 restaurants and 3,000 dishes.

## Features

- **Accounts and profiles:** Sign up, sign in, and manage delivery address, city, diet, allergens, and default budget.
- **Restaurant discovery:** Search by city, cuisine, rating, price, opening status, delivery time, and dish preferences.
- **Menus and carts:** Browse dishes with safety information, keep a user-specific cart, and add, change, or remove items.
- **Order flow:** Preview totals and delivery estimates before confirming. Orders require a valid preview confirmation and can be tracked or cancelled when eligible.
- **MCP server:** Authenticated Streamable HTTP endpoint with eight commerce tools.
- **Genie chat:** Natural-language discovery and ordering, multi-turn cart edits, streamed replies, and visible tool activity.
- **Safety rules:** Diet and allergen checks are enforced by the Commerce API. Budget overages and high-value orders require additional approval. Restaurant text is treated as untrusted input.
- **Preferences and updates:** Save or learn restaurant-specific usuals. Order status changes are pushed to the browser over authenticated SSE.
- **Evaluation:** Deterministic reference and safety scenarios, plus a provider-backed live evaluation command.

## Tech Stack

- **Node.js 22+ and TypeScript** for the three services and evaluation code.
- **Fastify** for the Commerce API and Genie host.
- **PostgreSQL and Prisma 7** for accounts, catalogue, carts, confirmations, orders, events, and preferences.
- **Official MCP TypeScript SDK packages** for the remote Streamable HTTP server and client.
- **Zod** for request and tool schemas; **Argon2** and **JOSE/JWT** for password hashing and bearer tokens.
- **Genie model adapters:** Anthropic's SDK or Gemini REST streaming, selected through configuration.
- **Plain HTML, CSS, and JavaScript** for the Genie page; **Vitest** for automated tests.

## Project Structure

- `src/` — Commerce API, domain rules, authentication, guardrails, and dataset seeding.
- `mcp-server/` — MCP HTTP service, tool schemas, and Commerce API client.
- `genie/` — Genie agent, model adapters, web host, and chat UI.
- `prisma/` — Prisma schema and database migrations.
- `data/` — Restaurant and dish dataset and sample intents.
- `eval/` — Evaluation runner, policies, scoring, scenarios, and saved results.
- `tests/` — Unit, integration, MCP, Genie, and security tests.
- `scripts/` — Database and verification helpers.
- `docker-compose.yml` — Local PostgreSQL service.

## Prerequisites

- Node.js 22 or newer and npm.
- PostgreSQL 16 or newer, either installed locally or provided by Docker Desktop.
- A model-provider API key to use LLM-backed Genie chat. Commerce API and MCP development do not need a model key.

## Installation and Setup

Run commands from the project root in Windows PowerShell. Start with a local PostgreSQL service; the included Compose file is for local development.

```powershell
npm ci
docker compose up -d
```

Configure the service environment files before migrating:

- **Commerce:** Create the root `.env`. Set `DATABASE_URL` to the local PostgreSQL connection string and `JWT_SECRET` to a random value of at least 32 characters. The Compose database settings are in `docker-compose.yml`.
- **MCP:** Copy the available template and keep its Commerce URL pointed at the local API:

  ```powershell
  Copy-Item .\mcp-server\.env.example .\mcp-server\.env
  ```

- **Genie:** Create `genie\.env` with `COMMERCE_API_URL=http://127.0.0.1:3000`, `MCP_URL=http://127.0.0.1:3001/mcp`, and a provider selection. For Gemini use `LLM_PROVIDER=gemini`, `GEMINI_MODEL=gemini-2.5-flash`, and `GEMINI_API_KEY`. For Anthropic use `LLM_PROVIDER=anthropic` and `ANTHROPIC_API_KEY`.
- **Tests and evaluation:** Use `.env.test.local` for separate disposable test and evaluation databases. Never point them at production data.

Only `mcp-server/.env.example` is present in this checkout; root and Genie example files are not included. Do not copy real secrets into source control.

Generate the Prisma client, apply migrations, and seed the catalogue:

```powershell
npm run generate
npm run db:migrate
npm run db:seed
```

## How to Run

Start services in this order: PostgreSQL, then Commerce, MCP, and Genie. Complete database setup first. Use a separate PowerShell terminal for each service.

**Terminal 1 — Commerce API** (reads the root `.env`):

```powershell
npm run dev
```

The default local URL is `http://127.0.0.1:3000`.

**Terminal 2 — MCP server** (reads `mcp-server\.env`):

```powershell
npm run dev:mcp
```

The MCP endpoint is `http://127.0.0.1:3001/mcp`.

**Terminal 3 — Genie** (reads `genie\.env`):

```powershell
npm run dev -w genie
```

Open `http://127.0.0.1:3002`. The defaults can be changed through the corresponding service configuration.

## How to Use

1. Open Genie and create an account or sign in. Set your delivery address, city, diet, allergens, and budget.
2. Ask Genie to find a restaurant or dish. It can search the catalogue and show menus with safety information.
3. Ask to add dishes, change quantities, remove items, or swap a dish. The cart panel updates as the conversation proceeds.
4. Ask for the order preview. Check the restaurant, items, quantities, total, and delivery estimate.
5. Confirm only after reviewing the preview. High-value or over-budget orders need the required extra acknowledgement.
6. Follow status updates in the chat. The simulator advances orders through their lifecycle; this is not a connection to a live delivery fleet.

Try messages such as:

- “Find vegetarian food under ₹300 in Bengaluru.”
- “Show me spicy options with no peanuts.”
- “Add the second safe dish, then make it two.”
- “Swap that for something less spicy.”
- “Show my usual from Meghana’s, but keep my current restrictions.”

## MCP Tools

Connect an MCP client to `http://127.0.0.1:3001/mcp` and send a Twiggy MCP bearer token. A signed-in user can create one with `POST /api/me/tokens`. The optional `POST /api/eval/token` endpoint is available only when `EVAL_ENDPOINT_ENABLED=true`.

| Tool | What it does |
|---|---|
| `search_restaurants` | Finds restaurants and matching dishes using catalogue and delivery filters. |
| `get_menu` | Retrieves a restaurant menu and marks dishes that are unsafe for the user. |
| `add_to_cart` | Adds a dish, changes its quantity, or removes it. |
| `view_cart` | Shows the current user's cart, totals, and warnings. |
| `preview_order` | Validates the cart and returns a short-lived confirmation ID and order summary. |
| `place_order` | Places an order using a valid preview confirmation and any required approval. |
| `track_order` | Returns an order's current status and timeline. |
| `cancel_order` | Cancels an order while it is still eligible. |

## Testing

Available commands:

```powershell
npm test
npm run typecheck
npm run build
npm run security:report
npm run eval
npm run eval:live -- --out eval/results/gemini-live
npm run eval:live:anthropic -- --out eval/results/anthropic-live
```

The automated test and evaluation commands use `.env.test.local` and separate disposable databases. Prepare the selected test or evaluation database with `npm run test:db:prepare` or `npm run eval:db:prepare`.

Previously recorded results (not rerun for this documentation update):

- The last recorded full suite passed **268/268 tests**. After adding Gemini support, the focused Gemini adapter tests passed **2/2** and typecheck passed; the full suite was not rerun.
- The deterministic reference evaluation recorded 94 tasks: 51 successes, 40 failures, and 3 infeasible tasks, with zero recorded diet, allergen, budget, or unauthorized-action violations. Most failures were from the deliberately careless policy, not successful live model behavior.
- A Gemini live evaluation attempt is saved under `eval/results/gemini-live/`, but the configured Google API project returned a 403 free-tier access error. Treat live Gemini quality, usage, latency, and cost as **pending**, not as a successful AI evaluation.

`npm run eval` runs the deterministic evaluation flow. `npm run eval:live` selects Gemini; `npm run eval:live:anthropic` selects Anthropic. Each live command requires its provider key, and its results must be evaluated separately from deterministic results. Unavailable token usage or cost is not reported as zero.

## Test Accounts

There are no shared test usernames or passwords in the repository. Create an account in Genie or use `POST /api/auth/register`. To connect an MCP client as that user, sign in and request an MCP token with `POST /api/me/tokens`. The evaluation-token route creates a separate test user and is disabled unless explicitly enabled.

## Environment Variables

Keep each service's settings in its own file: root `.env` for Commerce, `mcp-server\.env` for MCP, and `genie\.env` for Genie. Test/evaluation database URLs belong in `.env.test.local`.

- **Commerce:** `DATABASE_URL` and `JWT_SECRET` are required. `PORT` defaults to 3000. `EVAL_ENDPOINT_ENABLED` controls the test-token endpoint. `TRAVEL_SPEED_KMH`, `SIM_SPEED`, and `CONFIRMATION_TTL_SECONDS` tune the documented ETA, simulator, and confirmation timing.
- **MCP:** `COMMERCE_API_URL` is required. `PORT` defaults to 3001. `ALLOWED_HOSTS` and `ALLOWED_ORIGINS` restrict accepted hosts and browser origins.
- **Genie:** `COMMERCE_API_URL`, `MCP_URL`, and a key for the selected `LLM_PROVIDER` are required. `GEMINI_MODEL` selects the Gemini model; `GENIE_MODEL` selects the Anthropic model. The default Gemini model is `gemini-2.5-flash`.
- **Evaluation:** `TEST_DATABASE_URL` and `EVAL_DATABASE_URL` must point to separate disposable databases; the setup helper expects the `_test` and `_eval` suffixes.

## Feature Status and Limitations

- **Implemented in the codebase:** account/profile flows, Commerce API, user-specific carts and orders, MCP tools, Genie conversation flow, preview confirmation checks, preference memory, and order-status SSE.
- **Previously tested, but not all reverified after provider changes:** the complete automated suite and deterministic evaluation. See the results above for what was recorded and when.
- **Pending live verification:** Gemini evaluation. The current Google API project returned a 403 free-tier access error. Anthropic remains supported but requires its own configured key; no live Anthropic result is claimed here.
- **Not implemented:** voice ordering, group orders, and weather- or time-based recommendations.
- **Operational limits:** conversations are stored in Genie process memory and are lost on restart. SSE polls the order lifecycle once per second and is designed for a single Commerce instance; multi-instance deployment needs shared event fanout. Remote MCP deployments need TLS and appropriate host/origin restrictions.

The Commerce API and MCP server can be run locally without a paid AI service. LLM-backed Genie chat and live AI evaluation require access to a configured model provider.

## AI Usage Log

Genie uses an LLM to understand natural-language requests, select available tools, and write replies. Authentication, cart ownership, diet/allergen enforcement, order confirmation, and lifecycle transitions are handled by application code rather than delegated to the model. AI tools were also used during development; the saved evaluation results distinguish deterministic tests from provider-backed runs.
