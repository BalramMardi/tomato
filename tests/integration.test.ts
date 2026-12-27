import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { createTomatoApp, type TomatoApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

const WEBHOOK_SECRET = "whsec_aiopen_r2_test";
const CENTER = { lat: 12.9716, lng: 77.5946 };

let tomato: TomatoApp;
let server: http.Server;
let baseUrl: string;

function signWebhook(
  rawBody: string,
  timestampSec = Math.floor(Date.now() / 1000),
  secret = WEBHOOK_SECRET,
): string {
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest("hex");
  return `t=${timestampSec},v1=${sig}`;
}

async function api<T = Record<string, unknown>>(
  path: string,
  options: {
    method?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
    rawBody?: string;
  } = {},
): Promise<{ status: number; data: T; headers: Headers }> {
  const payload =
    options.rawBody !== undefined
      ? options.rawBody
      : options.body !== undefined
        ? JSON.stringify(options.body)
        : undefined;
  const headers: Record<string, string> = {
    ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...(options.headers ?? {}),
  };
  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: payload,
  });
  const text = await res.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    // keep raw text
  }
  return { status: res.status, data: data as T, headers: res.headers };
}

async function payOrder(
  orderId: string,
  amount: number,
  eventId = `evt_${crypto.randomUUID().slice(0, 12)}`,
) {
  const rawBody = JSON.stringify({
    id: eventId,
    type: "payment.succeeded",
    data: { order_id: orderId, amount },
  });
  return api("/api/payments/webhook", {
    method: "POST",
    rawBody,
    headers: { "X-Signature": signWebhook(rawBody) },
  });
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 5000,
  intervalMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== null && val !== undefined) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

before(async () => {
  const config = loadConfig({
    sqlitePath: ":memory:",
    enableEvalHooks: true,
    paymentWebhookSecret: WEBHOOK_SECRET,
    jwtSecret: "test_jwt_secret_1234567890",
    dispatchPollIntervalMs: 30,
    locationSweepIntervalMs: 60_000,
    locationOfflineThresholdMs: 60_000,
    offerTtlSeconds: 30,
    rateLimitEnabled: false,
  });
  tomato = createTomatoApp(config);
  await tomato.init();
  tomato.dispatchWorker.start();
  server = http.createServer(tomato.app);
  tomato.realtimeGateway.attachWebSocket(server);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await tomato.close();
});

describe("Tomato Backend Integration & Concurrency Suite", () => {
  it("serves health check and OpenAPI docs at /docs and /openapi.json", async () => {
    const health = await api<{ status: string }>("/health");
    assert.equal(health.status, 200);
    assert.equal(health.data.status, "ok");

    const spec = await api<{ openapi: string; paths: Record<string, unknown> }>(
      "/openapi.json",
    );
    assert.equal(spec.status, 200);
    assert.ok(spec.data.paths["/api/orders"]);
    assert.ok(spec.data.paths["/api/payments/webhook"]);

    const docs = await fetch(`${baseUrl}/docs/`);
    assert.equal(docs.status, 200);
  });

  it("M1: enforces auth, roles, validation, and consistent error format", async () => {
    const unauth = await api<{
      error: { code: string; message: string; request_id: string };
    }>("/api/orders");
    assert.equal(unauth.status, 401);
    assert.equal(unauth.data.error.code, "UNAUTHORIZED");
    assert.ok(unauth.data.error.request_id);

    const actors = await api<{
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>("/api/eval/actors", {
      method: "POST",
      body: {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: CENTER,
        rider_capacity: 2,
      },
    });
    assert.equal(actors.status, 201);
    assert.equal(actors.data.riders.length, 1);

    // Rider cannot create an order
    const forbidden = await api<{ error: { code: string } }>("/api/orders", {
      method: "POST",
      token: actors.data.riders[0].token,
      headers: { "Idempotency-Key": "k-forbid" },
      body: {
        restaurant_id: actors.data.restaurants[0].id,
        items: [{ name: "Idli", quantity: 1, unit_price: 80 }],
        dropoff_location: CENTER,
      },
    });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.data.error.code, "FORBIDDEN");

    // Invalid coordinates rejected cleanly
    const badLoc = await api<{ error: { code: string } }>(
      `/api/riders/${actors.data.riders[0].id}/location`,
      {
        method: "POST",
        token: actors.data.riders[0].token,
        body: { lat: 999, lng: 77.5 },
      },
    );
    assert.equal(badLoc.status, 400);
    assert.equal(badLoc.data.error.code, "VALIDATION_ERROR");
  });

  it("M2 & M6: enforces idempotent order creation, payment signature/replay checks, and strict state machine", async () => {
    const actors = await api<{
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>("/api/eval/actors", {
      method: "POST",
      body: { riders: 1, restaurants: 1, customers: 1, near: CENTER },
    });
    const cust = actors.data.customers[0];
    const rest = actors.data.restaurants[0];

    const payload = {
      restaurant_id: rest.id,
      items: [{ name: "Biryani", quantity: 2, unit_price: 250 }],
      dropoff_location: { lat: 12.98, lng: 77.6 },
    };

    // Missing Idempotency-Key rejected
    const noKey = await api("/api/orders", {
      method: "POST",
      token: cust.token,
      body: payload,
    });
    assert.equal(noKey.status, 400);

    // Concurrent duplicate requests with same Idempotency-Key create only ONE order
    const [r1, r2] = await Promise.all([
      api<{ id: string; status: string; total: number }>("/api/orders", {
        method: "POST",
        token: cust.token,
        headers: { "Idempotency-Key": "idem-race-1" },
        body: payload,
      }),
      api<{ id: string; status: string; total: number }>("/api/orders", {
        method: "POST",
        token: cust.token,
        headers: { "Idempotency-Key": "idem-race-1" },
        body: payload,
      }),
    ]);
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    assert.equal(r1.data.id, r2.data.id);
    assert.equal(r1.data.status, "PLACED");
    assert.ok(r1.data.total > 500);

    // Same key with DIFFERENT payload -> 409 conflict
    const conflict = await api<{ error: { code: string } }>("/api/orders", {
      method: "POST",
      token: cust.token,
      headers: { "Idempotency-Key": "idem-race-1" },
      body: {
        ...payload,
        items: [{ name: "Pizza", quantity: 1, unit_price: 499 }],
      },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.error.code, "IDEMPOTENCY_CONFLICT");

    const orderId = r1.data.id;
    const total = r1.data.total;

    // Cannot ACCEPT unpaid order
    const acceptUnpaid = await api<{ error: { code: string } }>(
      `/api/orders/${orderId}/status`,
      {
        method: "POST",
        token: rest.token,
        body: { status: "ACCEPTED" },
      },
    );
    assert.equal(acceptUnpaid.status, 409);
    assert.equal(acceptUnpaid.data.error.code, "PAYMENT_REQUIRED");

    // Forged webhook signature rejected
    const whBody = JSON.stringify({
      id: "evt_test_valid_1",
      type: "payment.succeeded",
      data: { order_id: orderId, amount: total },
    });
    const forged = await api("/api/payments/webhook", {
      method: "POST",
      rawBody: whBody,
      headers: {
        "X-Signature": signWebhook(
          whBody,
          Math.floor(Date.now() / 1000),
          "wrong_secret",
        ),
      },
    });
    assert.equal(forged.status, 401);

    // Replayed old timestamp rejected
    const staleTs = Math.floor(Date.now() / 1000) - 600;
    const replayedTs = await api("/api/payments/webhook", {
      method: "POST",
      rawBody: whBody,
      headers: { "X-Signature": signWebhook(whBody, staleTs) },
    });
    assert.equal(replayedTs.status, 401);

    // Valid webhook succeeds and transitions PLACED -> ACCEPTED
    const validWh = await api<{
      ok: boolean;
      duplicate: boolean;
      order_status: string;
    }>("/api/payments/webhook", {
      method: "POST",
      rawBody: whBody,
      headers: { "X-Signature": signWebhook(whBody) },
    });
    assert.equal(validWh.status, 200);
    assert.equal(validWh.data.duplicate, false);
    assert.equal(validWh.data.order_status, "ACCEPTED");

    // Duplicate event ID processed idempotently
    const dupWh = await api<{ ok: boolean; duplicate: boolean }>(
      "/api/payments/webhook",
      {
        method: "POST",
        rawBody: whBody,
        headers: { "X-Signature": signWebhook(whBody) },
      },
    );
    assert.equal(dupWh.status, 200);
    assert.equal(dupWh.data.duplicate, true);

    // Illegal jump ACCEPTED -> DELIVERED rejected
    const badJump = await api<{ error: { code: string } }>(
      `/api/orders/${orderId}/status`,
      {
        method: "POST",
        token: rest.token,
        body: { status: "DELIVERED" },
      },
    );
    assert.equal(badJump.status, 409);
    assert.equal(badJump.data.error.code, "INVALID_TRANSITION");
  });

  it("M3: detects offline riders after 60s silence and rejects out-of-order pings", async () => {
    const actors = await api<{ riders: Array<{ id: string; token: string }> }>(
      "/api/eval/actors",
      {
        method: "POST",
        body: { riders: 1, restaurants: 0, customers: 0, near: CENTER },
      },
    );
    const rider = actors.data.riders[0];
    const now = Date.now();

    const fresh = await tomato.locationStore.updateLocation({
      rider_id: rider.id,
      lat: 12.9716,
      lng: 77.5946,
      timestamp_ms: now,
      now_ms: now,
    });
    assert.equal(fresh.accepted, true);

    const stale = await tomato.locationStore.updateLocation({
      rider_id: rider.id,
      lat: 12.9999,
      lng: 77.9999,
      timestamp_ms: now - 10_000,
      now_ms: now,
    });
    assert.equal(stale.accepted, false);

    // Advance 61 seconds: rider goes offline and is excluded from nearest queries
    assert.equal(
      await tomato.locationStore.isRiderOnline(rider.id, now + 61_000),
      false,
    );
    const removed = await tomato.dispatchWorker.sweepOfflineRiders(
      now + 61_000,
    );
    assert.ok(removed.includes(rider.id));
  });

  it("M4 & G1: prevents double assignment under parallel accept race and enforces rider capacity", async () => {
    const actors = await api<{
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>("/api/eval/actors", {
      method: "POST",
      body: {
        riders: 10,
        restaurants: 1,
        customers: 1,
        near: CENTER,
        rider_capacity: 2,
      },
    });
    const rest = actors.data.restaurants[0];
    const cust = actors.data.customers[0];

    // Create, pay, and mark order READY
    const ord = await api<{ id: string; total: number }>("/api/orders", {
      method: "POST",
      token: cust.token,
      headers: { "Idempotency-Key": "race-order-1" },
      body: {
        restaurant_id: rest.id,
        items: [{ name: "Paneer Tikka", quantity: 1, unit_price: 300 }],
        dropoff_location: { lat: 12.98, lng: 77.6 },
      },
    });
    await payOrder(ord.data.id, ord.data.total);
    await api(`/api/orders/${ord.data.id}/status`, {
      method: "POST",
      token: rest.token,
      body: { status: "READY" },
    });

    // Wait for async dispatch worker to issue an offer
    const offer = await waitFor(async () => {
      for (const r of actors.data.riders) {
        const res = await api<{
          offers: Array<{ offer_id: string; order_id: string }>;
        }>(`/api/riders/${r.id}/offers`, { token: r.token });
        const match = res.data.offers.find((o) => o.order_id === ord.data.id);
        if (match) return { rider: r, offer_id: match.offer_id };
      }
      return null;
    });

    // Fire 10 simultaneous accept calls for the same offer -> EXACTLY 1 succeeds!
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        api(`/api/riders/${offer.rider.id}/offers/${offer.offer_id}/accept`, {
          method: "POST",
          token: offer.rider.token,
        }),
      ),
    );
    const successes = results.filter((r) => r.status === 200);
    const conflicts = results.filter((r) => r.status === 409);
    assert.equal(successes.length, 1);
    assert.equal(conflicts.length, 9);

    // Verify capacity race: rider with capacity=2 receiving 5 direct concurrent accepts -> EXACTLY 2 win
    const capRider = (
      await api<{ riders: Array<{ id: string; token: string }> }>(
        "/api/eval/actors",
        {
          method: "POST",
          body: {
            riders: 1,
            restaurants: 0,
            customers: 0,
            near: { lat: 13.5, lng: 78.5 },
            rider_capacity: 2,
          },
        },
      )
    ).data.riders[0];

    const now = Date.now();
    const offerIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const o = await api<{ id: string; total: number }>("/api/orders", {
        method: "POST",
        token: cust.token,
        headers: { "Idempotency-Key": `cap-order-${i}` },
        body: {
          restaurant_id: rest.id,
          items: [{ name: "Roll", quantity: 1, unit_price: 120 }],
          dropoff_location: { lat: 12.985, lng: 77.605 },
        },
      });
      await payOrder(o.data.id, o.data.total);
      await tomato.db.run(
        `UPDATE orders SET status = 'READY', ready_at = ? WHERE id = ?`,
        [now, o.data.id],
      );
      const oid = `off_cap_${i}_${crypto.randomUUID().slice(0, 6)}`;
      await tomato.db.run(
        `INSERT INTO offers (id, order_id, rider_id, status, expires_at, created_at)
         VALUES (?, ?, ?, 'PENDING', ?, ?)`,
        [oid, o.data.id, capRider.id, now + 30_000, now],
      );
      offerIds.push(oid);
    }

    const capResults = await Promise.all(
      offerIds.map((oid) =>
        api(`/api/riders/${capRider.id}/offers/${oid}/accept`, {
          method: "POST",
          token: capRider.token,
        }),
      ),
    );
    assert.equal(capResults.filter((r) => r.status === 200).length, 2);
    assert.equal(capResults.filter((r) => r.status === 409).length, 3);

    const dbRider = await tomato.db.get<{
      active_load: number;
      capacity: number;
    }>(`SELECT active_load, capacity FROM riders WHERE id = ?`, [capRider.id]);
    assert.equal(dbRider?.active_load, 2);
  });

  it("M4 timeout: rejects accept after TTL expiry and redispatches to the next nearest rider", async () => {
    const farSpot = { lat: 12.7, lng: 77.4 };
    const actors = await api<{
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>("/api/eval/actors", {
      method: "POST",
      body: {
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: farSpot,
        rider_capacity: 1,
      },
    });
    const rest = actors.data.restaurants[0];
    const cust = actors.data.customers[0];

    const ord = await api<{ id: string; total: number }>("/api/orders", {
      method: "POST",
      token: cust.token,
      headers: { "Idempotency-Key": "timeout-order-1" },
      body: {
        restaurant_id: rest.id,
        items: [{ name: "Chole Bhature", quantity: 1, unit_price: 180 }],
        dropoff_location: { lat: farSpot.lat + 0.01, lng: farSpot.lng + 0.01 },
      },
    });
    await payOrder(ord.data.id, ord.data.total);
    await api(`/api/orders/${ord.data.id}/status`, {
      method: "POST",
      token: rest.token,
      body: { status: "READY" },
    });

    const firstOffer = await waitFor(async () => {
      for (const r of actors.data.riders) {
        const res = await api<{
          offers: Array<{ offer_id: string; order_id: string }>;
        }>(`/api/riders/${r.id}/offers`, { token: r.token });
        const match = res.data.offers.find((o) => o.order_id === ord.data.id);
        if (match) return { rider: r, offer_id: match.offer_id };
      }
      return null;
    });

    // Simulate TTL expiry right before the rider tries to accept
    await tomato.db.run(`UPDATE offers SET expires_at = ? WHERE id = ?`, [
      Date.now() - 100,
      firstOffer.offer_id,
    ]);

    const lateAccept = await api<{ error: { code: string } }>(
      `/api/riders/${firstOffer.rider.id}/offers/${firstOffer.offer_id}/accept`,
      { method: "POST", token: firstOffer.rider.token },
    );
    assert.equal(lateAccept.status, 409);
    assert.equal(lateAccept.data.error.code, "OFFER_EXPIRED");

    // Verify order moved on to the OTHER rider automatically
    const otherRider = actors.data.riders.find(
      (r) => r.id !== firstOffer.rider.id,
    )!;
    const secondOffer = await waitFor(async () => {
      const res = await api<{
        offers: Array<{ offer_id: string; order_id: string }>;
      }>(`/api/riders/${otherRider.id}/offers`, { token: otherRider.token });
      return res.data.offers.find((o) => o.order_id === ord.data.id) ?? null;
    });
    assert.ok(secondOffer.offer_id !== firstOffer.offer_id);
  });

  it("M5 & M7: streams live SSE location/ETA events and answers AI support strictly from real data", async () => {
    const spot = { lat: 12.85, lng: 77.66 };
    const actors = await api<{
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>("/api/eval/actors", {
      method: "POST",
      body: {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: spot,
        rider_capacity: 2,
      },
    });
    const rider = actors.data.riders[0];
    const rest = actors.data.restaurants[0];
    const cust = actors.data.customers[0];

    const ord = await api<{ id: string; total: number }>("/api/orders", {
      method: "POST",
      token: cust.token,
      headers: { "Idempotency-Key": "track-order-1" },
      body: {
        restaurant_id: rest.id,
        items: [{ name: "Thali", quantity: 1, unit_price: 220 }],
        dropoff_location: { lat: spot.lat + 0.02, lng: spot.lng + 0.02 },
      },
    });
    await payOrder(ord.data.id, ord.data.total);
    await api(`/api/orders/${ord.data.id}/status`, {
      method: "POST",
      token: rest.token,
      body: { status: "READY" },
    });

    const offer = await waitFor(async () => {
      const res = await api<{
        offers: Array<{ offer_id: string; order_id: string }>;
      }>(`/api/riders/${rider.id}/offers`, { token: rider.token });
      return res.data.offers.find((o) => o.order_id === ord.data.id) ?? null;
    });
    await api(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
      method: "POST",
      token: rider.token,
    });

    // Open SSE tracking stream
    const ac = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/orders/${ord.data.id}/track`, {
      headers: { Authorization: `Bearer ${cust.token}` },
      signal: ac.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.ok(
      sseRes.headers.get("content-type")?.includes("text/event-stream"),
    );

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    // Send a live location ping after opening the stream
    setTimeout(() => {
      void api(`/api/riders/${rider.id}/location`, {
        method: "POST",
        token: rider.token,
        body: { lat: spot.lat + 0.005, lng: spot.lng + 0.005, speed_mps: 8.0 },
      });
    }, 80);

    const deadline = Date.now() + 3000;
    while (
      Date.now() < deadline &&
      (!buffer.includes("event: snapshot") ||
        !buffer.includes("event: location"))
    ) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
    ac.abort();

    assert.ok(
      buffer.includes("event: snapshot"),
      "Expected SSE snapshot event",
    );
    assert.ok(
      buffer.includes("event: location"),
      "Expected SSE location event",
    );
    assert.ok(buffer.includes("eta_seconds"), "Expected ETA in SSE stream");

    // Ask AI support "Where is my order and why is it late?"
    const support = await api<{
      grounded_status: string;
      delay_reason: string;
      answer: string;
      tool_calls: Array<{ tool: string }>;
    }>("/api/support/ask", {
      method: "POST",
      token: cust.token,
      body: {
        order_id: ord.data.id,
        question: "Where is my order and why is it late?",
      },
    });
    assert.equal(support.status, 200);
    assert.equal(support.data.grounded_status, "READY");
    assert.ok(support.data.answer.includes("READY"));
    assert.ok(
      support.data.tool_calls.some((t) => t.tool === "get_order_status"),
    );
    assert.ok(
      support.data.tool_calls.some((t) => t.tool === "classify_delay_reason"),
    );
  });

  it("G1 Stress: handles 100 riders and 300 concurrent orders with zero double assignments or capacity violations", async () => {
    const city = { lat: 13.05, lng: 77.55 };
    const actors = await api<{
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>("/api/eval/actors", {
      method: "POST",
      body: {
        riders: 100,
        restaurants: 10,
        customers: 100,
        near: city,
        rider_capacity: 2,
      },
    });

    const assignedMap = new Map<string, string>();
    const activeByRider = new Map<string, number>();
    let doubleAssignCount = 0;
    let capacityViolationCount = 0;

    // Place 300 orders in 3 waves of 100
    for (let wave = 0; wave < 3; wave++) {
      await Promise.all(
        actors.data.customers.map(async (cust, idx) => {
          const rest =
            actors.data.restaurants[idx % actors.data.restaurants.length];
          const ord = await api<{ id: string; total: number }>("/api/orders", {
            method: "POST",
            token: cust.token,
            headers: { "Idempotency-Key": `stress-w${wave}-c${idx}` },
            body: {
              restaurant_id: rest.id,
              items: [{ name: "Combo", quantity: 1, unit_price: 200 }],
              dropoff_location: {
                lat: city.lat + (Math.random() - 0.5) * 0.02,
                lng: city.lng + (Math.random() - 0.5) * 0.02,
              },
            },
          });
          assert.equal(ord.status, 201);
          await payOrder(
            ord.data.id,
            ord.data.total,
            `evt_stress_${ord.data.id}`,
          );
          await api(`/api/orders/${ord.data.id}/status`, {
            method: "POST",
            token: rest.token,
            body: { status: "READY" },
          });
        }),
      );

      // Drain offers & complete deliveries so capacity turns over cleanly across waves
      let settled = 0;
      const deadline = Date.now() + 15_000;
      while (settled < 100 && Date.now() < deadline) {
        const progressed = await Promise.all(
          actors.data.riders.map(async (r) => {
            const offers = await api<{
              offers: Array<{ offer_id: string; order_id: string }>;
            }>(`/api/riders/${r.id}/offers`, { token: r.token });
            let done = 0;
            for (const o of offers.data.offers) {
              const acc = await api(
                `/api/riders/${r.id}/offers/${o.offer_id}/accept`,
                {
                  method: "POST",
                  token: r.token,
                },
              );
              if (acc.status === 200) {
                if (assignedMap.has(o.order_id)) doubleAssignCount += 1;
                assignedMap.set(o.order_id, r.id);
                const curLoad = (activeByRider.get(r.id) ?? 0) + 1;
                activeByRider.set(r.id, curLoad);
                if (curLoad > 2) capacityViolationCount += 1;

                await api(`/api/orders/${o.order_id}/status`, {
                  method: "POST",
                  token: r.token,
                  body: { status: "PICKED_UP" },
                });
                await api(`/api/orders/${o.order_id}/status`, {
                  method: "POST",
                  token: r.token,
                  body: { status: "DELIVERED" },
                });
                activeByRider.set(r.id, (activeByRider.get(r.id) ?? 1) - 1);
                done += 1;
              }
            }
            return done;
          }),
        );
        settled += progressed.reduce((a, b) => a + b, 0);
        if (settled < 100) await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(
        settled,
        100,
        `Wave ${wave} expected 100 settled orders, got ${settled}`,
      );
    }

    assert.equal(assignedMap.size, 300);
    assert.equal(doubleAssignCount, 0);
    assert.equal(capacityViolationCount, 0);

    // Double-check database hard invariants directly
    const badRiders = await tomato.db.all(
      `SELECT id, active_load, capacity FROM riders WHERE active_load < 0 OR active_load > capacity`,
    );
    assert.equal(badRiders.length, 0);

    const dupAssignments = await tomato.db.all(
      `SELECT order_id, COUNT(*) as c FROM order_assignments GROUP BY order_id HAVING COUNT(*) > 1`,
    );
    assert.equal(dupAssignments.length, 0);
  });

  it("Bonus: supports route batching (2 orders on 1 route), surge pricing, and WebSocket tracking", async () => {
    const batchSpot = { lat: 12.6, lng: 77.3 };
    const actors = await api<{
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>("/api/eval/actors", {
      method: "POST",
      body: {
        riders: 1,
        restaurants: 1,
        customers: 2,
        near: batchSpot,
        rider_capacity: 2,
      },
    });
    const rider = actors.data.riders[0];
    const rest = actors.data.restaurants[0];

    // Check surge endpoint returns valid zone multiplier
    const surge = await api<{ surge_multiplier: number; level: string }>(
      `/api/ops/surge?lat=${batchSpot.lat}&lng=${batchSpot.lng}`,
      { token: actors.data.customers[0].token },
    );
    assert.equal(surge.status, 200);
    assert.ok(surge.data.surge_multiplier >= 1.0);

    // Place 2 orders along the same route (same restaurant, aligned dropoffs)
    const ordA = await api<{ id: string; total: number }>("/api/orders", {
      method: "POST",
      token: actors.data.customers[0].token,
      headers: { "Idempotency-Key": "batch-a" },
      body: {
        restaurant_id: rest.id,
        items: [{ name: "Idli", quantity: 1, unit_price: 100 }],
        dropoff_location: {
          lat: batchSpot.lat + 0.015,
          lng: batchSpot.lng + 0.015,
        },
      },
    });
    const ordB = await api<{ id: string; total: number }>("/api/orders", {
      method: "POST",
      token: actors.data.customers[1].token,
      headers: { "Idempotency-Key": "batch-b" },
      body: {
        restaurant_id: rest.id,
        items: [{ name: "Vada", quantity: 1, unit_price: 80 }],
        dropoff_location: {
          lat: batchSpot.lat + 0.018,
          lng: batchSpot.lng + 0.017,
        },
      },
    });

    await payOrder(ordA.data.id, ordA.data.total);
    await payOrder(ordB.data.id, ordB.data.total);
    await api(`/api/orders/${ordA.data.id}/status`, {
      method: "POST",
      token: rest.token,
      body: { status: "READY" },
    });

    // Rider accepts Order A
    const offerA = await waitFor(async () => {
      const res = await api<{
        offers: Array<{ offer_id: string; order_id: string }>;
      }>(`/api/riders/${rider.id}/offers`, { token: rider.token });
      return res.data.offers.find((o) => o.order_id === ordA.data.id) ?? null;
    });
    const accA = await api(
      `/api/riders/${rider.id}/offers/${offerA.offer_id}/accept`,
      {
        method: "POST",
        token: rider.token,
      },
    );
    assert.equal(accA.status, 200);

    // Order B becomes READY -> offered as a BATCHED second order to the same rider
    await api(`/api/orders/${ordB.data.id}/status`, {
      method: "POST",
      token: rest.token,
      body: { status: "READY" },
    });
    const offerB = await waitFor(async () => {
      const res = await api<{
        offers: Array<{
          offer_id: string;
          order_id: string;
          is_batched: boolean;
          batch_with_order_id: string | null;
        }>;
      }>(`/api/riders/${rider.id}/offers`, { token: rider.token });
      return res.data.offers.find((o) => o.order_id === ordB.data.id) ?? null;
    });
    assert.equal(offerB.is_batched, true);
    assert.equal(offerB.batch_with_order_id, ordA.data.id);

    const accB = await api<{ is_batched: boolean }>(
      `/api/riders/${rider.id}/offers/${offerB.offer_id}/accept`,
      {
        method: "POST",
        token: rider.token,
      },
    );
    assert.equal(accB.status, 200);
    assert.equal(accB.data.is_batched, true);

    // Verify rider active_load is exactly 2
    const dbRider = await tomato.db.get<{ active_load: number }>(
      `SELECT active_load FROM riders WHERE id = ?`,
      [rider.id],
    );
    assert.equal(dbRider?.active_load, 2);

    // Verify WebSocket tracking channel receives snapshot + live location update
    const { WebSocket } = await import("ws");
    const wsUrl = `${baseUrl.replace("http://", "ws://")}/ws/orders/${ordB.data.id}/track?token=${actors.data.customers[1].token}`;
    const receivedEvents: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(
          new Error(`WS timeout; got events: ${receivedEvents.join(",")}`),
        );
      }, 3000);
      ws.on("message", (msg) => {
        const parsed = JSON.parse(msg.toString()) as { event: string };
        receivedEvents.push(parsed.event);
        if (parsed.event === "snapshot") {
          void api(`/api/riders/${rider.id}/location`, {
            method: "POST",
            token: rider.token,
            body: {
              lat: batchSpot.lat + 0.004,
              lng: batchSpot.lng + 0.004,
              speed_mps: 7.5,
            },
          });
        }
        if (
          receivedEvents.includes("snapshot") &&
          receivedEvents.includes("location")
        ) {
          clearTimeout(timer);
          ws.close();
          resolve();
        }
      });
      ws.on("error", reject);
    });
    assert.ok(receivedEvents.includes("snapshot"));
    assert.ok(receivedEvents.includes("location"));
  });

  it("Regression: re-offers expired order to the only available rider instead of getting stuck", async () => {
    const soloConfig = loadConfig({
      sqlitePath: ":memory:",
      enableEvalHooks: true,
      paymentWebhookSecret: WEBHOOK_SECRET,
      jwtSecret: "solo_jwt_secret_1234567890",
      dispatchPollIntervalMs: 30,
      locationSweepIntervalMs: 60_000,
      offerTtlSeconds: 1,
      rateLimitEnabled: false,
    });
    const soloApp = createTomatoApp(soloConfig);
    await soloApp.init();
    soloApp.dispatchWorker.start();
    const soloServer = http.createServer(soloApp.app);
    await new Promise<void>((resolve) =>
      soloServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const soloPort = (soloServer.address() as { port: number }).port;
    const soloUrl = `http://127.0.0.1:${soloPort}`;

    try {
      const actorsRes = await fetch(`${soloUrl}/api/eval/actors`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          riders: 1,
          restaurants: 1,
          customers: 1,
          near: CENTER,
          rider_capacity: 1,
        }),
      });
      const actors = (await actorsRes.json()) as {
        riders: Array<{ id: string; token: string }>;
        restaurants: Array<{ id: string; token: string }>;
        customers: Array<{ id: string; token: string }>;
      };
      const rider = actors.riders[0];
      const rest = actors.restaurants[0];
      const cust = actors.customers[0];

      const ordRes = await fetch(`${soloUrl}/api/orders`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cust.token}`,
          "Idempotency-Key": "solo-retry-1",
        },
        body: JSON.stringify({
          restaurant_id: rest.id,
          items: [{ name: "Idli", quantity: 1, unit_price: 60 }],
          dropoff_location: { lat: CENTER.lat + 0.01, lng: CENTER.lng + 0.01 },
        }),
      });
      const ord = (await ordRes.json()) as { id: string; total: number };

      const whBody = JSON.stringify({
        id: `evt_solo_${ord.id}`,
        type: "payment.succeeded",
        data: { order_id: ord.id, amount: ord.total },
      });
      await fetch(`${soloUrl}/api/payments/webhook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Signature": signWebhook(whBody),
        },
        body: whBody,
      });

      await fetch(`${soloUrl}/api/orders/${ord.id}/status`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rest.token}`,
        },
        body: JSON.stringify({ status: "READY" }),
      });

      // Let 1s offers expire without accepting; the single rider should be re-offered at least 3 times
      const deadline = Date.now() + 8_000;
      let offerCount = 0;
      while (Date.now() < deadline) {
        const row = await soloApp.db.get<{ cnt: number | string }>(
          `SELECT COUNT(*) as cnt FROM offers WHERE order_id = ? AND rider_id = ?`,
          [ord.id, rider.id],
        );
        offerCount = Number(row?.cnt ?? 0);
        if (offerCount >= 3) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(
        offerCount >= 3,
        `Expected >= 3 offers to solo rider after expiry, got ${offerCount}`,
      );
    } finally {
      await new Promise<void>((resolve) => soloServer.close(() => resolve()));
      await soloApp.close();
    }
  });

  it("Regression: handles burst of 350 order creates from one IP without returning 429", async () => {
    const rlConfig = loadConfig({
      sqlitePath: ":memory:",
      enableEvalHooks: true,
      paymentWebhookSecret: WEBHOOK_SECRET,
      jwtSecret: "rl_jwt_secret_1234567890",
      rateLimitEnabled: true, // use default RATE_LIMIT_DEFAULT_MAX (5000) & per-user key
    });
    const rlApp = createTomatoApp(rlConfig);
    await rlApp.init();
    const rlServer = http.createServer(rlApp.app);
    await new Promise<void>((resolve) =>
      rlServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const rlPort = (rlServer.address() as { port: number }).port;
    const rlUrl = `http://127.0.0.1:${rlPort}`;

    try {
      const actorsRes = await fetch(`${rlUrl}/api/eval/actors`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          riders: 0,
          restaurants: 1,
          customers: 1,
          near: CENTER,
        }),
      });
      const actors = (await actorsRes.json()) as {
        restaurants: Array<{ id: string; token: string }>;
        customers: Array<{ id: string; token: string }>;
      };
      const cust = actors.customers[0];
      const rest = actors.restaurants[0];

      // 350 creates from the SAME user AND SAME IP in one rapid burst
      let rateLimitedCount = 0;
      for (let i = 0; i < 350; i += 50) {
        const statuses = await Promise.all(
          Array.from({ length: 50 }, (_, j) =>
            fetch(`${rlUrl}/api/orders`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${cust.token}`,
                "Idempotency-Key": `burst-${i + j}`,
              },
              body: JSON.stringify({
                restaurant_id: rest.id,
                items: [{ name: "Dosa", quantity: 1, unit_price: 100 }],
                dropoff_location: {
                  lat: CENTER.lat + 0.01,
                  lng: CENTER.lng + 0.01,
                },
              }),
            }).then((r) => r.status),
          ),
        );
        rateLimitedCount += statuses.filter((s) => s === 429).length;
      }
      assert.equal(
        rateLimitedCount,
        0,
        `Expected 0 rate-limited responses in 350-order burst, got ${rateLimitedCount}`,
      );
    } finally {
      await new Promise<void>((resolve) => rlServer.close(() => resolve()));
      await rlApp.close();
    }
  });

  it("Regression: rotates offers fairly between two riders who both ignore (A B A B A B)", async () => {
    const rotConfig = loadConfig({
      sqlitePath: ":memory:",
      enableEvalHooks: true,
      paymentWebhookSecret: WEBHOOK_SECRET,
      jwtSecret: "rot_jwt_secret_1234567890",
      dispatchPollIntervalMs: 30,
      locationSweepIntervalMs: 60_000,
      offerTtlSeconds: 1,
      rateLimitEnabled: false,
    });
    const rotApp = createTomatoApp(rotConfig);
    await rotApp.init();
    rotApp.dispatchWorker.start();
    const rotServer = http.createServer(rotApp.app);
    await new Promise<void>((resolve) =>
      rotServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const rotUrl = `http://127.0.0.1:${(rotServer.address() as { port: number }).port}`;

    try {
      const actorsRes = await fetch(`${rotUrl}/api/eval/actors`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          riders: 2,
          restaurants: 1,
          customers: 1,
          near: CENTER,
          rider_capacity: 1,
        }),
      });
      const actors = (await actorsRes.json()) as {
        riders: Array<{ id: string; token: string }>;
        restaurants: Array<{ id: string; token: string }>;
        customers: Array<{ id: string; token: string }>;
      };
      const [riderA, riderB] = actors.riders;
      const rest = actors.restaurants[0];
      const cust = actors.customers[0];

      const restRow = await rotApp.db.get<{ lat: number; lng: number }>(
        `SELECT lat, lng FROM restaurants WHERE id = ?`,
        [rest.id],
      );
      assert.ok(restRow);

      // Position A strictly closer (~0.1km) and B strictly farther (~1.1km)
      await fetch(`${rotUrl}/api/riders/${riderA.id}/location`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${riderA.token}`,
        },
        body: JSON.stringify({ lat: restRow.lat + 0.001, lng: restRow.lng }),
      });
      await fetch(`${rotUrl}/api/riders/${riderB.id}/location`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${riderB.token}`,
        },
        body: JSON.stringify({ lat: restRow.lat + 0.01, lng: restRow.lng }),
      });

      const ordRes = await fetch(`${rotUrl}/api/orders`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cust.token}`,
          "Idempotency-Key": "rot-two-riders-1",
        },
        body: JSON.stringify({
          restaurant_id: rest.id,
          items: [{ name: "Biryani", quantity: 1, unit_price: 200 }],
          dropoff_location: {
            lat: restRow.lat + 0.02,
            lng: restRow.lng + 0.02,
          },
        }),
      });
      const ord = (await ordRes.json()) as { id: string; total: number };
      const whBody = JSON.stringify({
        id: `evt_rot_${ord.id}`,
        type: "payment.succeeded",
        data: { order_id: ord.id, amount: ord.total },
      });
      await fetch(`${rotUrl}/api/payments/webhook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Signature": signWebhook(whBody),
        },
        body: whBody,
      });
      await fetch(`${rotUrl}/api/orders/${ord.id}/status`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rest.token}`,
        },
        body: JSON.stringify({ status: "READY" }),
      });

      // Wait until at least 6 offers are created (all ignored)
      const deadline = Date.now() + 12_000;
      let rows: Array<{ rider_id: string; status: string }> = [];
      while (Date.now() < deadline) {
        rows = await rotApp.db.all<{ rider_id: string; status: string }>(
          `SELECT rider_id, status FROM offers WHERE order_id = ? ORDER BY created_at ASC, rowid ASC`,
          [ord.id],
        );
        const pendingCount = rows.filter((r) => r.status === "PENDING").length;
        assert.ok(
          pendingCount <= 1,
          `Expected at most 1 pending offer, found ${pendingCount}`,
        );
        if (rows.length >= 6) break;
        await new Promise((r) => setTimeout(r, 100));
      }

      assert.ok(rows.length >= 6, `Expected >= 6 offers, got ${rows.length}`);
      const firstSix = rows
        .slice(0, 6)
        .map((r) =>
          r.rider_id === riderA.id ? "A" : r.rider_id === riderB.id ? "B" : "?",
        );
      assert.deepEqual(firstSix, ["A", "B", "A", "B", "A", "B"]);
    } finally {
      await new Promise<void>((resolve) => rotServer.close(() => resolve()));
      await rotApp.close();
    }
  });

  it("Regression: farther rider accepts on second offer while nearer rider ignores every offer", async () => {
    const rotConfig = loadConfig({
      sqlitePath: ":memory:",
      enableEvalHooks: true,
      paymentWebhookSecret: WEBHOOK_SECRET,
      jwtSecret: "rot2_jwt_secret_1234567890",
      dispatchPollIntervalMs: 30,
      locationSweepIntervalMs: 60_000,
      offerTtlSeconds: 1,
      rateLimitEnabled: false,
    });
    const rotApp = createTomatoApp(rotConfig);
    await rotApp.init();
    rotApp.dispatchWorker.start();
    const rotServer = http.createServer(rotApp.app);
    await new Promise<void>((resolve) =>
      rotServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const rotUrl = `http://127.0.0.1:${(rotServer.address() as { port: number }).port}`;

    try {
      const actorsRes = await fetch(`${rotUrl}/api/eval/actors`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          riders: 2,
          restaurants: 1,
          customers: 1,
          near: CENTER,
          rider_capacity: 1,
        }),
      });
      const actors = (await actorsRes.json()) as {
        riders: Array<{ id: string; token: string }>;
        restaurants: Array<{ id: string; token: string }>;
        customers: Array<{ id: string; token: string }>;
      };
      const [riderA, riderB] = actors.riders;
      const rest = actors.restaurants[0];
      const cust = actors.customers[0];

      const restRow = await rotApp.db.get<{ lat: number; lng: number }>(
        `SELECT lat, lng FROM restaurants WHERE id = ?`,
        [rest.id],
      );
      assert.ok(restRow);

      // Position A strictly closer (~0.1km) and B strictly farther (~1.1km)
      await fetch(`${rotUrl}/api/riders/${riderA.id}/location`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${riderA.token}`,
        },
        body: JSON.stringify({ lat: restRow.lat + 0.001, lng: restRow.lng }),
      });
      await fetch(`${rotUrl}/api/riders/${riderB.id}/location`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${riderB.token}`,
        },
        body: JSON.stringify({ lat: restRow.lat + 0.01, lng: restRow.lng }),
      });

      const ordRes = await fetch(`${rotUrl}/api/orders`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cust.token}`,
          "Idempotency-Key": "rot-far-accepts-2nd",
        },
        body: JSON.stringify({
          restaurant_id: rest.id,
          items: [{ name: "Pulao", quantity: 1, unit_price: 180 }],
          dropoff_location: {
            lat: restRow.lat + 0.02,
            lng: restRow.lng + 0.02,
          },
        }),
      });
      const ord = (await ordRes.json()) as { id: string; total: number };
      const whBody = JSON.stringify({
        id: `evt_rot2_${ord.id}`,
        type: "payment.succeeded",
        data: { order_id: ord.id, amount: ord.total },
      });
      await fetch(`${rotUrl}/api/payments/webhook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Signature": signWebhook(whBody),
        },
        body: whBody,
      });
      await fetch(`${rotUrl}/api/orders/${ord.id}/status`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rest.token}`,
        },
        body: JSON.stringify({ status: "READY" }),
      });

      // Ignore all offers to A; ignore B's first offer and accept B's second offer
      const seenBOfferIds = new Set<string>();
      let accepted = false;
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && !accepted) {
        const res = await fetch(`${rotUrl}/api/riders/${riderB.id}/offers`, {
          headers: { Authorization: `Bearer ${riderB.token}` },
        });
        const data = (await res.json()) as {
          offers: Array<{ offer_id: string; order_id: string }>;
        };
        const offer = data.offers.find((o) => o.order_id === ord.id);
        if (offer) {
          seenBOfferIds.add(offer.offer_id);
          if (seenBOfferIds.size === 2) {
            const acc = await fetch(
              `${rotUrl}/api/riders/${riderB.id}/offers/${offer.offer_id}/accept`,
              {
                method: "POST",
                headers: { Authorization: `Bearer ${riderB.token}` },
              },
            );
            assert.equal(acc.status, 200);
            accepted = true;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 100));
      }

      assert.equal(
        accepted,
        true,
        "Expected farther rider B to receive and accept a second offer",
      );

      const offerRows = await rotApp.db.all<{
        rider_id: string;
        status: string;
      }>(
        `SELECT rider_id, status FROM offers WHERE order_id = ? ORDER BY created_at ASC, rowid ASC`,
        [ord.id],
      );
      assert.deepEqual(
        offerRows.map((r) => ({
          rider: r.rider_id === riderA.id ? "A" : "B",
          status: r.status,
        })),
        [
          { rider: "A", status: "EXPIRED" },
          { rider: "B", status: "EXPIRED" },
          { rider: "A", status: "EXPIRED" },
          { rider: "B", status: "ACCEPTED" },
        ],
      );

      const finalOrder = await rotApp.db.get<{ assigned_rider_id: string }>(
        `SELECT assigned_rider_id FROM orders WHERE id = ?`,
        [ord.id],
      );
      assert.equal(finalOrder?.assigned_rider_id, riderB.id);
    } finally {
      await new Promise<void>((resolve) => rotServer.close(() => resolve()));
      await rotApp.close();
    }
  });

  it("AI support LLM providers: OpenAI, Gemini, none, fallback, unset default, and invalid provider", async () => {
    const { AiSupportService } = await import("../src/services/ai-support.js");
    const { OrderService } = await import("../src/services/orders.js");
    const { SurgeService } = await import("../src/services/surge.js");
    const { TrackingService } = await import("../src/services/tracking.js");

    // Create an order via existing test app so real DB/location tool calls run
    const actors = await api<{
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>("/api/eval/actors", {
      method: "POST",
      body: { riders: 0, restaurants: 1, customers: 1, near: CENTER },
    });
    const cust = actors.data.customers[0];
    const rest = actors.data.restaurants[0];
    const ord = await api<{ id: string; total: number }>("/api/orders", {
      method: "POST",
      token: cust.token,
      headers: { "Idempotency-Key": "llm-provider-test-1" },
      body: {
        restaurant_id: rest.id,
        items: [{ name: "Idli", quantity: 1, unit_price: 90 }],
        dropoff_location: { lat: CENTER.lat + 0.01, lng: CENTER.lng + 0.01 },
      },
    });
    await payOrder(ord.data.id, ord.data.total);
    const user = { sub: cust.id, role: "customer" as const };

    // Unknown LLM_PROVIDER fails startup with a clear error
    assert.throws(
      () => loadConfig({ llmProvider: "anthropic" as "none" }),
      /Invalid LLM_PROVIDER/i,
    );

    const prevEnvProvider = process.env.LLM_PROVIDER;
    const prevEnvOpenAi = process.env.OPENAI_API_KEY;
    const prevEnvGemini = process.env.GEMINI_API_KEY;
    const realFetch = globalThis.fetch;

    const makeSupport = (cfg: ReturnType<typeof loadConfig>) => {
      const surge = new SurgeService(tomato.db, tomato.locationStore);
      const tracking = new TrackingService(
        tomato.db,
        tomato.locationStore,
        tomato.eventBus,
      );
      const orders = new OrderService(
        cfg,
        tomato.db,
        tomato.locationStore,
        tomato.eventBus,
        tomato.jobQueue,
        surge,
        tracking,
      );
      return new AiSupportService(cfg, tomato.db, tomato.locationStore, orders);
    };

    try {
      delete process.env.LLM_PROVIDER;
      delete process.env.OPENAI_API_KEY;
      delete process.env.GEMINI_API_KEY;
      delete process.env.GEMINI_MODEL;
      delete process.env.OPENAI_MODEL;

      const calls: Array<{
        url: string;
        auth: string | null;
        body: {
          model: string;
          messages: Array<{ role: string; content: string }>;
        };
      }> = [];
      let mockBehavior: "ok" | "http_error" | "bad_grounding" | "throw" = "ok";

      globalThis.fetch = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const headers = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          model: string;
          messages: Array<{ role: string; content: string }>;
        };
        calls.push({ url, auth: headers.get("authorization"), body });

        if (mockBehavior === "throw") throw new Error("network timeout");
        if (mockBehavior === "http_error") {
          return new Response(JSON.stringify({ error: "upstream failure" }), {
            status: 500,
          });
        }
        const content =
          mockBehavior === "bad_grounding"
            ? "Your food is on the way!"
            : "Order is currently ACCEPTED and being prepared.";
        return new Response(
          JSON.stringify({ choices: [{ message: { content } }] }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }) as typeof fetch;

      // 1. Gemini provider uses Gemini URL, key, and default gemini-3.8-flash model
      calls.length = 0;
      const geminiRes = await makeSupport(
        loadConfig({
          llmProvider: "gemini",
          geminiApiKey: "test-gemini-key",
          openAiApiKey: "test-openai-key",
        }),
      ).ask({ user, orderId: ord.data.id, question: "Where is my order?" });
      assert.equal(geminiRes.mode, "gemini_tools");
      assert.equal(calls.length, 1);
      assert.equal(
        calls[0].url,
        "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      );
      assert.equal(calls[0].auth, "Bearer test-gemini-key");
      assert.equal(calls[0].body.model, "gemini-3.8-flash");

      // 2. OpenAI provider uses OpenAI URL, key, and default gpt-4o-mini model
      calls.length = 0;
      const openaiRes = await makeSupport(
        loadConfig({
          llmProvider: "openai",
          openAiApiKey: "test-openai-key",
          geminiApiKey: "test-gemini-key",
        }),
      ).ask({ user, orderId: ord.data.id, question: "Where is my order?" });
      assert.equal(openaiRes.mode, "openai_tools");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "https://api.openai.com/v1/chat/completions");
      assert.equal(calls[0].auth, "Bearer test-openai-key");
      assert.equal(calls[0].body.model, "gpt-4o-mini");

      // 3. LLM_PROVIDER=none makes NO fetch call even when keys exist
      calls.length = 0;
      const noneRes = await makeSupport(
        loadConfig({
          llmProvider: "none",
          openAiApiKey: "test-openai-key",
          geminiApiKey: "test-gemini-key",
        }),
      ).ask({ user, orderId: ord.data.id, question: "Where is my order?" });
      assert.equal(noneRes.mode, "grounded_tools");
      assert.equal(calls.length, 0);

      // 4. Missing Gemini key never falls back to OpenAI key/provider
      calls.length = 0;
      const missingKeyRes = await makeSupport(
        loadConfig({
          llmProvider: "gemini",
          geminiApiKey: undefined,
          openAiApiKey: "test-openai-key",
        }),
      ).ask({ user, orderId: ord.data.id, question: "Where is my order?" });
      assert.equal(missingKeyRes.mode, "grounded_tools");
      assert.equal(calls.length, 0);

      // 5. Failed HTTP call, thrown error, and ungrounded reply all fall back to grounded_tools
      for (const behavior of [
        "http_error",
        "throw",
        "bad_grounding",
      ] as const) {
        calls.length = 0;
        mockBehavior = behavior;
        const fallbackRes = await makeSupport(
          loadConfig({
            llmProvider: "gemini",
            geminiApiKey: "test-gemini-key",
          }),
        ).ask({ user, orderId: ord.data.id, question: "Where is my order?" });
        assert.equal(fallbackRes.mode, "grounded_tools");
        assert.equal(fallbackRes.grounded_status, "ACCEPTED");
        assert.ok(fallbackRes.answer.includes("ACCEPTED"));
        assert.equal(calls.length, 1);
      }

      // 6. Unset LLM_PROVIDER with OPENAI_API_KEY still uses OpenAI
      mockBehavior = "ok";
      calls.length = 0;
      const legacyRes = await makeSupport(
        loadConfig({ openAiApiKey: "legacy-openai-key" }),
      ).ask({ user, orderId: ord.data.id, question: "Where is my order?" });
      assert.equal(legacyRes.mode, "openai_tools");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "https://api.openai.com/v1/chat/completions");
      assert.equal(calls[0].auth, "Bearer legacy-openai-key");
    } finally {
      globalThis.fetch = realFetch;
      if (prevEnvProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevEnvProvider;
      if (prevEnvOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevEnvOpenAi;
      if (prevEnvGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevEnvGemini;
    }
  });
});
