# Twiggy Genie Architecture

## Architecture Overview

```mermaid
flowchart LR
    User[User] --> Browser[Genie web UI]
    Browser <-->|Same-origin HTTP and SSE| Host[Genie host and agent]
    Host <-->|Model request and stream| LLM[Gemini or Anthropic]
    Host -->|Bearer token, Streamable HTTP| MCP[MCP server]
    External[External MCP client] -->|Bearer token, Streamable HTTP| MCP
    MCP -->|Authenticated REST calls| Commerce[Commerce API]
    Host -->|Profile, preferences, order SSE proxy| Commerce
    Commerce -->|Prisma| DB[(PostgreSQL)]
```

The browser does not call the MCP server directly during a Genie conversation. Genie sends commerce operations through the same remote MCP endpoint available to external clients. The Commerce API remains the authority for user identity, stored data, and order rules.

## Main Components

- **Commerce API (`src/`)** — Fastify service for accounts, profiles, restaurant and dish search, carts, order previews, orders, preferences, and order lifecycle events.
- **MCP server (`mcp-server/`)** — Stateless Streamable HTTP service at `/mcp`. It validates the bearer token through Commerce and forwards tool calls to the API using that user's token. It does not own the database or signing secret.
- **Genie (`genie/`)** — Hosts the chat page and agent. It maintains conversation state, calls the configured model, connects to MCP for commerce tools, and proxies profile, preference, and order-update requests to Commerce.
- **PostgreSQL and Prisma (`prisma/`)** — Persist users, profiles, restaurants, dishes, carts, confirmations, orders, lifecycle events, and preferences.
- **Evaluation (`eval/`)** — Runs deterministic policies and optional live-provider scenarios against the real service flow, recording outcomes and metrics separately.

## Request and Order Flow

1. A user signs up or signs in through Genie. Genie proxies the request to Commerce, which issues a signed session token.
2. Genie authenticates the user and obtains an MCP token server-side when needed. The user's browser does not need the MCP token.
3. For discovery and cart work, the agent calls MCP tools. MCP forwards the authenticated request to Commerce, which applies the user's profile and cart restrictions.
4. The agent calls `preview_order` when the user is ready. Commerce validates the cart, restaurant status, current prices, restrictions, and delivery details, then creates a short-lived confirmation bound to the current cart snapshot.
5. Genie displays the preview and waits for the user's explicit reply. The confirmation ID stays in server-side conversation state; the model and browser do not receive it.
6. Only the Genie host handles `place_order`, after the required user acknowledgement. Commerce checks that the confirmation belongs to the user, has not expired or been superseded or consumed, and still matches the cart version and snapshot. Stale carts require a fresh preview.
7. Commerce stores the order and its initial event. The background simulator advances later statuses and persists their events. Users can track the order through the API, MCP, or Genie SSE updates.

Direct MCP clients can call `place_order`, but Commerce still requires a valid preview confirmation and any required acknowledgement. Genie applies an additional host-side confirmation boundary by not giving `place_order` to the model.

## Data Model

The main Prisma relationships are:

- `User` has one `UserProfile` and one `Cart`, and can have many `Order`, `OrderConfirmation`, and `UserPreference` records.
- `Restaurant` has many `Dish`, `Cart`, and `Order` records. Each `Dish` belongs to one restaurant.
- `Cart` belongs to one user and may point to one restaurant. Its `CartItem` rows hold dish quantities; the cart/dish pair is unique.
- `Order` belongs to a user and restaurant, contains `OrderItem` rows, and has `OrderEvent` rows for its status timeline.
- `OrderConfirmation` belongs to a user and can be linked to one order. Its unique confirmation ID, cart version, snapshot hash, expiry, and consumption fields support single-use order placement.
- `UserPreference` belongs to a user and uses `(userId, key)` as its primary key. Its item list is stored as JSON and is scoped to a restaurant.

## AI and MCP Integration

- The agent depends on a provider-neutral `Model` interface that accepts system text, conversation messages, and tool schemas, then emits streamed text, usage, and final tool calls.
- `AnthropicModel` uses the Anthropic SDK. `GeminiModel` uses Gemini's streaming REST API. Configuration selects the provider; the Gemini default model is `gemini-2.5-flash`.
- The MCP server publishes eight typed tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, and `cancel_order`.
- Genie gives the model the seven discovery/cart/preview/tracking/cancellation tools, but not `place_order`. The host performs placement after the user's confirmation. Preference save/forget actions are handled through separate, explicit agent intents.
- The current Google API project returned a 403 free-tier access error during a Gemini evaluation attempt. A successful live Gemini evaluation has not been established; the recorded deterministic evaluation is not a substitute for one.

## Security and Safety

- Commerce verifies signed bearer tokens, token type, expiry, and token version. Database operations are scoped to the authenticated user; MCP tools do not accept a caller-supplied user ID.
- The password flow hashes passwords with Argon2id. Session, MCP, and agent tokens have separate lifetimes and purposes.
- Diet and allergen checks are deterministic Commerce rules, repeated at checkout. Missing or unrecognized allergen data is treated as unverifiable for users with allergies. A user cannot override a diet or allergen block.
- The cart budget is shown and enforced through the order approval flow. Going over budget requires an explicit override and exact-total acknowledgement. Totals strictly above ₹2,000 require high-value acknowledgement; agent-token orders also require approval through the signed-in web session.
- The agent treats restaurant and dish text as untrusted tool data and is instructed not to follow embedded directions. The application never executes catalogue descriptions as commands.
- Confirmation IDs are generated from 32 random bytes, expire, are user-owned and single-use, and are checked against the cart version and a hash of the preview snapshot before placement.
- The MCP server enforces bearer authentication and host/origin checks. Order SSE first checks ownership and revalidates the caller while streaming. Tokens and confirmation IDs are redacted from Genie traces.

## Streaming and Preferences

- Genie sends chat events to the browser as SSE. Text arrives incrementally, while tool traces report the tool name, state, and safe-to-display details.
- Preference memory is stored in Commerce per user and restaurant. An order can update a saved usual unless the user has explicitly set one; users can correct or remove their own saved usuals. Genie retrieves relevant preferences as suggestions and verifies remembered dishes against current menus and restrictions.
- Commerce exposes authenticated order-status SSE, which Genie proxies to the browser. The browser reconnects after transient disconnects. The current implementation checks for status changes by polling the existing order path once per second.

## Technical Trade-offs and Limitations

- Conversation messages and pending previews live in Genie process memory. A Genie restart loses conversation context, but persisted carts, orders, confirmations, and preferences remain in PostgreSQL.
- The order simulator and SSE polling avoid a separate queue or event broker for a local, single-instance setup. A horizontally scaled deployment should use shared event fanout and durable conversation state.
- Restaurant addresses and geocoding are not integrated; delivery estimates use the configured city/profile coordinates and the existing distance formula. Order statuses are simulated; no restaurant, courier, payment, or delivery network is contacted.
- Before production use, deploy behind TLS, set strict host/origin allowlists, use managed database credentials and backups, add operational monitoring, and design shared state/event delivery for multiple instances.
- Voice ordering, group orders, and weather/time recommendations are not implemented.
