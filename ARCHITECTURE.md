# Tomato Delivery Backend: Architecture

## 1. Overview

One Node.js + TypeScript service, split into modules. It handles orders, payments, dispatch, rider locations, live tracking and order support. It is designed for 50,000 orders a day in one city (about 0.6 a second on average; peaks are higher). This target has not been proven by a production-scale load test.

## 2. Component diagram

```mermaid
flowchart LR
    Users["Customer / Restaurant / Rider"] --> API["REST API: JWT, validation, rate limits"]
    Pay["Payment provider"] -->|signed webhook| API
    API --> DB[("PostgreSQL")]
    API --> Geo[("Redis GEO")]
    API --> Bus["Redis Pub/Sub"]
    DB --- Jobs["jobs table (queue)"]
    Worker["Dispatch worker + offline sweeper"] --> Jobs
    Worker --> DB
    Worker --> Geo
    Worker --> Bus
    Bus --> RT["SSE / WebSocket gateway"]
    RT --> Users
    API --> LLM["Gemini / OpenAI (optional)"]
```

`MODE=all` runs everything in one process. `MODE=api` and `MODE=worker` split it. Locally, SQLite and in-memory structures replace PostgreSQL and Redis.

## 3. Main flows

### Order to delivery

```mermaid
sequenceDiagram
    participant C as Customer
    participant A as API
    participant P as Payment
    participant R as Restaurant
    participant W as Worker
    participant D as Rider
    C->>A: Create order (Idempotency-Key)
    P->>A: payment.succeeded (HMAC)
    A-->>A: PLACED to ACCEPTED
    R->>A: READY
    A->>W: dispatch job
    W->>D: offer (30 s), seen by polling offers
    D->>A: accept
    A-->>C: rider assigned (SSE / WebSocket)
    D->>A: PICKED_UP, location pings, DELIVERED
    A-->>C: location, ETA, status
```

### Order states

```mermaid
stateDiagram-v2
    [*] --> PLACED
    PLACED --> ACCEPTED: payment succeeded
    ACCEPTED --> READY
    READY --> PICKED_UP
    PICKED_UP --> DELIVERED
    PLACED --> CANCELLED
    ACCEPTED --> CANCELLED
    READY --> CANCELLED
```

A customer can cancel from PLACED or ACCEPTED. The restaurant can also cancel from READY. An admin can make any transition in the diagram, but acceptance still requires payment. Nothing is cancelled after pickup.

## 4. Data model

```mermaid
erDiagram
    USERS ||--o| RESTAURANTS : "profile"
    USERS ||--o| RIDERS : "profile"
    USERS ||--o{ ORDERS : "places"
    RESTAURANTS ||--o{ ORDERS : "receives"
    RIDERS ||--o{ ORDERS : "assigned"
    ORDERS ||--o{ OFFERS : "offered as"
    RIDERS ||--o{ OFFERS : "receives"
    ORDERS ||--o| ORDER_ASSIGNMENTS : "has"
    ORDERS ||--o{ ORDER_EVENTS : "history"
```

These relationships are enforced by application code. The schema has no foreign keys.

| Table | Key columns | Important constraints |
|---|---|---|
| `users` | id, email, password_hash, role | unique email, role check |
| `restaurants` | id, lat, lng, avg_prep_seconds | id matches the user |
| `riders` | id, capacity, active_load, status, last position | `0 <= active_load <= capacity` |
| `orders` | id, customer, restaurant, rider, status, payment_status, items, totals, pickup and dropoff, timestamps | status checks |
| `offers` | id, order_id, rider_id, status, expires_at | one `PENDING` offer per order |
| `order_assignments` | order_id, rider_id, offer_id, status | `order_id` is the primary key |
| `order_events` | order_id, event_type, from and to status, actor | audit trail |
| `idempotency_keys` | user_id, key, request_hash, saved response | unique per user and key |
| `webhook_events` | event_id, payload_hash, status | `event_id` is the primary key |
| `jobs` | type, payload, run_at, status, attempts | unique active `dedupe_key` |

Live positions are kept in Redis: a GEO index, a last-seen sorted set and a hash per rider.

## 5. Key guarantees

- **No double assignment:** accept runs in one transaction with row locks and a conditional update, backed by the primary key on `order_assignments`.
- **Capacity:** the load increases only where `active_load < capacity`.
- **Late accept:** expiry is checked inside the transaction and returns `409`.
- **Ignored offers:** untried riders go first, then the one asked longest ago.
- **Safe retries:** order creation uses idempotency keys; webhooks are deduplicated by event ID.
- **Stuck jobs:** jobs locked for over 30 seconds return to the queue.

## 6. Trade-offs

| Decision | Benefit | Cost | When to change |
|---|---|---|---|
| Single deployable | Simple to run and debug | Parts scale together | Split API and worker under load |
| Queue in the database | Durable, no extra system | Polling adds database load | Dedicated queue at high volume |
| Positions in Redis | Fast, frequent writes | No location history | Add a history store if needed |
| Rider accepts an offer | Rider has a choice | Ignored offers delay assignment | Shorter timeout or auto-assign |
| SSE and WebSocket | Live updates, client choice | Two paths to maintain | Drop one if unused |
| JWT | No session lookup | No revocation before expiry | Sessions or a deny list |
| No foreign keys | Simple schema | Database allows orphan rows | Add them before production |
| Money as floating point | Simple | Rounding risk | Store integer paise |
| LLM only words the answer | Facts come from the app | Check covers only the status | Validate structured output |

## 7. Known limitations

- No menu: item prices come from the client.
- A cancelled order can still be marked paid, with no refund flag.
- Dispatch looks at the 100 nearest riders before filtering busy ones.
- Each location ping reads the rider from the database.
- Rate limits are per instance, in memory.
- The free hosting plan sleeps when idle and its database expires after 30 days.
