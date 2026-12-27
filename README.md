# Tomato Delivery Backend

Food delivery backend designed for **50,000 orders/day**, with async queue-driven dispatch, high-frequency rider location ingestion, live SSE/WebSocket tracking with dynamic ETA, signed HMAC-SHA256 payment webhooks, and grounded tool-calling AI support.

## Links

- **Live API:** https://tomato-1rn0.onrender.com
- **API docs:** https://tomato-1rn0.onrender.com/docs
- **Health check:** https://tomato-1rn0.onrender.com/health
- **Source:** https://github.com/BalramMardi/tomato

The free Render instance sleeps when idle, so the first request can take about a minute.

## Tech Stack

| Technology | Why |
|------------|-----|
| Node.js 24 + TypeScript | Non-blocking I/O suits many concurrent pings and streams; types catch mistakes at build time |
| Express | Small, familiar HTTP layer |
| PostgreSQL | Transactions, row locks and constraints protect assignment |
| SQLite (local only) | Run and test with no database server |
| Redis | GEO queries for nearby riders, pub/sub for live events |
| SSE and WebSocket | Server push for tracking |
| Docker + Render | Same build locally and in deployment |

## Architecture

```mermaid
flowchart LR
    Client["Customers / Restaurants / Riders"] --> API["Express API + Auth + Rate Limiter"]
    Provider["Payment Provider"] --> Webhook["HMAC Webhook Verifier"]
    Webhook --> DB["PostgreSQL / SQLite WAL"]
    API --> DB
    API --> Geo["Redis GEO / Spatial Hash Grid"]
    API --> Queue["Persistent Job Queue (dispatch_order, offer_timeout)"]
    Queue --> Worker["Async Dispatch Worker + Offline Sweeper"]
    Worker --> Geo
    Worker --> DB
    Worker --> Bus["Redis Pub/Sub / EventBus"]
    API --> Bus
    Bus --> RT["Realtime Gateway (SSE + WebSocket)"]
    RT --> Client
```

### Dual-Mode Infrastructure (Zero-Friction Dev + Production Scale)
- **Production (`DATABASE_URL` + `REDIS_URL` set)**: PostgreSQL (`FOR UPDATE` row locks + `CHECK`/`UNIQUE` constraints) + Redis GEO (`GEOADD`/`GEOSEARCH`) + Redis Pub/Sub.
- **Standalone / Local (`npm start` / `npm test`)**: Node 24 built-in SQLite WAL (`BEGIN IMMEDIATE` serialized transactions + identical `CHECK`/`UNIQUE` constraints) + O(1) in-memory spatial hash grid + in-process EventBus.
- Run as a **single deployable** (`MODE=all`) or split horizontally into `MODE=api` and `MODE=worker` containers (see `docker-compose.yml`).

## Quick Start

```bash
cp .env.example .env
npm install
npm run build
npm start
```

Open interactive OpenAPI docs at `http://localhost:3000/docs` (spec JSON at `/openapi.json`).

### Run with Docker Compose (Postgres + Redis + API + Worker)

```bash
docker compose up --build
```

### Run Integration & Concurrency Tests (G1)

```bash
npm test
```

### Run Simulator (G2: 200 orders, 100 moving riders)

Start the server (`npm start`) in one terminal, then run:

```bash
npm run simulate
# or customize:
npm run simulate -- --base-url=http://localhost:3000 --riders=100 --orders=200 --capacity=2
```

## API Contract

### Required Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/api/auth/register` | Public | Register `customer`, `restaurant`, `rider`; `admin` needs `x-admin-secret` in production |
| `GET` | `/api/auth/me` | Authenticated | Current user |
| `GET` | `/api/orders` | Authenticated | List your orders |
| `GET` | `/health` | Public | Health check |
| `POST` | `/api/auth/login` | Public | Login and obtain HS256 JWT |
| `POST` | `/api/orders` | `customer`/`admin` | Create order (requires `Idempotency-Key` header). Returns `id`, `status`, `total`, etc. |
| `GET` | `/api/orders/:id` | Owner/Assigned/Admin | Fetch order details, live rider location, ETA, and event timeline |
| `POST` | `/api/orders/:id/status` | Role-checked | State transition (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, `CANCELLED`) |
| `GET` | `/api/orders/:id/track` | Owner/Assigned/Admin | **SSE** stream (`event: snapshot`, `status`, `rider_assigned`, `location`, `eta`, `offer`, `payment`) |
| `WS` | `/ws/orders/:id/track` | Bearer or `?token=` | **WebSocket** stream emitting identical JSON event envelopes |
| `POST` | `/api/riders/:id/location` | `rider`/`admin` | High-frequency GPS ping (`lat`, `lng`, `heading?`, `speed_mps?`, `timestamp?`) |
| `GET` | `/api/riders/:id/offers` | `rider`/`admin` | List pending offers: `{"offers": [{"offer_id", "order_id", ...}]}` |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | `rider`/`admin` | Atomically accept offer before 30s TTL expires |
| `POST` | `/api/payments/webhook` | `X-Signature` HMAC | Verify raw-body HMAC-SHA256 & replay tolerance; process idempotently |
| `POST` | `/api/support/ask` | Authenticated | Grounded AI support answering status/delay questions via real DB tool calls |
| `GET` | `/api/ops/delays` | `admin` | Delay classification report for ops |
| `GET` | `/api/ops/surge` | Authenticated | Current zone demand/supply surge multiplier |
| `GET` | `/api/ops/metrics` | `admin` | Runtime queue, dispatch, location, and realtime metrics |
| `POST` | `/api/eval/actors` | `ENABLE_EVAL_HOOKS=true` | Provision seeded riders, restaurants, and customers |

### WebSocket Tracking Protocol

Connect to:
```
ws://localhost:3000/ws/orders/<order_id>/track?token=<jwt>
```
(or pass `Authorization: Bearer <jwt>` header).

Each frame is JSON:
```json
{
  "event": "location",
  "order_id": "ord_...",
  "data": {
    "rider_id": "rider_...",
    "status": "PICKED_UP",
    "lat": 12.9752,
    "lng": 77.5981,
    "distance_remaining_km": 1.14,
    "eta_seconds": 220,
    "eta_text": "4 mins"
  },
  "ts": "2026-12-26T16:00:00.000Z"
}
```

### Consistent Error Format

All errors return:
```json
{
  "error": {
    "code": "INVALID_TRANSITION",
    "message": "Cannot transition order from PLACED to DELIVERED",
    "details": {},
    "request_id": "req_0123456789ab"
  }
}
```

### Test Hooks

- `POST /api/eval/actors` — enabled via `ENABLE_EVAL_HOOKS=true`.
- `GET /api/riders/:id/offers` — returns `{"offers": [{"offer_id", "order_id", ...}]}`.
- `POST /api/payments/webhook` — set `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`. Header format: `X-Signature: t=<unix_seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
  - `payment.succeeded` marks `payment_status = SUCCEEDED` and transitions `PLACED → ACCEPTED`.
  - Calling `POST /api/orders/:id/status` with `ACCEPTED` before payment returns `409 PAYMENT_REQUIRED`.

## Walkthrough Deep Dive

### 1. How do we prevent double assignment and capacity overflow?
Three independent layers enforce invariants:
1. **Queue & Offer uniqueness**: Partial unique index `idx_offers_one_pending_per_order` on `offers(order_id) WHERE status = 'PENDING'` prevents concurrent dispatch workers from creating two live offers for one order.
2. **Atomic conditional transaction on accept**: Inside a single DB transaction (`FOR UPDATE` in Postgres / serialized `BEGIN IMMEDIATE` in SQLite), we lock in deterministic order (`offer → order → rider`), execute:
   - `UPDATE riders SET active_load = active_load + 1 WHERE id = ? AND active_load < capacity`
   - `INSERT INTO order_assignments (order_id, rider_id, offer_id, ...) VALUES (...)`
   - `UPDATE orders SET assigned_rider_id = ? WHERE id = ? AND status = 'READY' AND assigned_rider_id IS NULL`
   Any failure rolls back the entire transaction cleanly and returns `409`.
3. **Database-level hard constraints**: `order_assignments.order_id` is `PRIMARY KEY` (physically impossible to assign an order twice), and `riders` has `CHECK (active_load >= 0 AND active_load <= capacity)`.

### 2. What happens when a rider accepts after the 30-second timeout?
We do **not** rely solely on the background timeout timer having already updated the row:
- Inside `acceptOffer`'s transaction, we check `offer.expires_at <= now`.
- If expired (even by 1 ms before the worker fires), we atomically flip `offer.status = 'EXPIRED'`, enqueue a fresh `dispatch_order` job for the next nearest rider, commit, and return `409 OFFER_EXPIRED`.
- If the timeout worker ran first and offered the order to Rider B, Rider A's late accept hits `offer.status === 'EXPIRED'` and is rejected immediately without affecting Rider B.

### 3. How do rider location writes scale?
- Example load: 10,000 riders pinging every 5s is **2,000 pings/sec**. This is a design estimate, not a load test result.
- Positions go to Redis GEO (`GEOADD`, last-seen `ZADD`, metadata `HSET`), or an in-memory grid locally.
- Each ping still **reads** the rider from the relational DB. The rider row is **written** only when a rider comes online or is swept offline after 60s of silence.
- Next step for scale: cache the rider check and batch the Redis calls.
- Out-of-order stale pings (`timestamp < latest_timestamp`) are rejected cleanly.
- Live ETA recomputation & SSE/WebSocket fan-out run only for riders currently assigned to active `READY` or `PICKED_UP` orders.

### 4. What if a rider ignores an offer?
The offer expires after 30 seconds and the order goes to the next rider. Riders not yet asked go first (nearest first); after that, offers rotate to whoever was asked longest ago.

## Deployment

| Variable | Notes |
|----------|-------|
| `DATABASE_URL` | PostgreSQL connection string |
| `REDIS_URL` | Optional; without it, locations and events stay in memory |
| `JWT_SECRET` | Long random string; always set it |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` for evaluation |
| `ENABLE_EVAL_HOOKS` | `true` during evaluation only |
| `ADMIN_SIGNUP_SECRET` | Required to register an admin in production |

## Known Limitations

- No menu: item prices come from the client.
- A cancelled order can still be marked paid; no refund is flagged.
- Dispatch considers the 100 nearest riders before filtering busy ones.
- Rate limits are kept in memory, per instance.
- The AI check confirms the order status appears in the reply, not every other detail.

## AI Support LLM Configuration

`POST /api/support/ask` always executes real database/location tool calls and enforces an exact status grounding check. Optionally configure an LLM to phrase the answer using the same tool outputs:

| Variable | Default | Description |
|----------|---------|-------------|
| `LLM_PROVIDER` | _(unset)_ | `none`, `openai`, or `gemini`. If unset, uses OpenAI when `OPENAI_API_KEY` is set, otherwise `none`. Unknown values fail startup. |
| `OPENAI_API_KEY` | — | API key for `openai` (used only with OpenAI endpoint) |
| `OPENAI_MODEL` | `gpt-4o-mini` | Model ID for OpenAI chat completions |
| `GEMINI_API_KEY` | — | API key for `gemini` (used only with Gemini OpenAI-compatible endpoint) |
| `GEMINI_MODEL` | `gemini-3.8-flash` | Model ID for `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions` |

The response `mode` field reports `openai_tools`, `gemini_tools`, or `grounded_tools`. If the chosen provider has no API key, times out, returns an error, or omits the real order status verbatim, the service logs a warning (without printing keys) and falls back to `grounded_tools` without switching providers.

## Bonus Features Implemented

- **Route Batching (2 orders on 1 route)**: Riders with `capacity >= 2` and `active_load === 1` are eligible for a second nearby `READY` order when pickup distance ≤ `1.5 km` and detour ratio ≤ `1.35` (or dropoff bearing alignment ≤ `60°`).
- **Surge-Aware Assignment & Pricing**: Dynamic zone `surge_multiplier` (`1.0x` to `1.8x`) computed from local demand/supply ratio (`GET /api/ops/surge`).
- **Rate Limiting**: Sliding-window middleware with separate high-throughput buckets for rider GPS pings and eval hooks (`429 RATE_LIMITED` + `X-RateLimit-*` + `Retry-After` headers).
