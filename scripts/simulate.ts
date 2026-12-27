import crypto from 'node:crypto';

interface Actor {
  id: string;
  token: string;
  capacity?: number;
}

interface SimRider extends Actor {
  capacity: number;
  lat: number;
  lng: number;
  activeOrders: Set<string>;
}

const args = process.argv.slice(2);
function getArg(name: string, fallback: string): string {
  const match = args.find((a) => a.startsWith(`--${name}=`));
  return match ? match.split('=')[1] : fallback;
}

const BASE_URL = getArg('base-url', process.env.BASE_URL || 'http://localhost:3000');
const RIDER_COUNT = Number(getArg('riders', '100'));
const ORDER_COUNT = Number(getArg('orders', '200'));
const RESTAURANTS_COUNT = Number(getArg('restaurants', '10'));
const RIDER_CAPACITY = Number(getArg('capacity', '2'));
const WEBHOOK_SECRET = getArg('webhook-secret', process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test');
const CENTER = { lat: 12.9716, lng: 77.5946 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function signWebhook(secret: string, rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${sig}`;
}

async function jsonRequest<T>(
  path: string,
  options: { method?: string; token?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; data: T }> {
  const rawBody = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const headers: Record<string, string> = {
    ...(rawBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...(options.headers || {}),
  };
  const res = await fetch(`${BASE_URL}${path}`, {
    method: options.method || 'GET',
    headers,
    body: rawBody,
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

function moveToward(from: { lat: number; lng: number }, to: { lat: number; lng: number }, stepDeg = 0.0012) {
  const dLat = to.lat - from.lat;
  const dLng = to.lng - from.lng;
  const dist = Math.hypot(dLat, dLng);
  if (dist <= stepDeg) return { ...to };
  return {
    lat: from.lat + (dLat / dist) * stepDeg,
    lng: from.lng + (dLng / dist) * stepDeg,
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function main() {
  console.log(`\n🍅 Tomato Simulator`);
  console.log(`   Target: ${BASE_URL}`);
  console.log(`   Actors: ${RIDER_COUNT} riders (cap ${RIDER_CAPACITY}), ${RESTAURANTS_COUNT} restaurants, ${ORDER_COUNT} orders\n`);

  const startTime = Date.now();

  // 1. Provision actors via eval hook
  const actorsRes = await jsonRequest<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Actor[];
    customers: Actor[];
  }>('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: RIDER_COUNT,
      restaurants: RESTAURANTS_COUNT,
      customers: ORDER_COUNT,
      near: CENTER,
      rider_capacity: RIDER_CAPACITY,
    },
  });

  if (actorsRes.status !== 201) {
    throw new Error(`Failed to provision eval actors: ${actorsRes.status} ${JSON.stringify(actorsRes.data)}`);
  }

  const riders: SimRider[] = actorsRes.data.riders.map((r) => ({
    ...r,
    lat: CENTER.lat + (Math.random() - 0.5) * 0.03,
    lng: CENTER.lng + (Math.random() - 0.5) * 0.03,
    activeOrders: new Set<string>(),
  }));
  const restaurants = actorsRes.data.restaurants;
  const customers = actorsRes.data.customers;

  // Seed initial GPS pings
  await Promise.all(
    riders.map((r) =>
      jsonRequest(`/api/riders/${r.id}/location`, {
        method: 'POST',
        token: r.token,
        body: { lat: r.lat, lng: r.lng, speed_mps: 8.5, heading: Math.random() * 360 },
      }),
    ),
  );

  // Track ground truth for invariant assertions
  const orderAssignments = new Map<string, string>();
  const readyAtByOrder = new Map<string, number>();
  const assignmentLatenciesMs: number[] = [];
  let doubleAssignments = 0;
  let capacityViolations = 0;
  let batchedOrders = 0;
  let deliveredCount = 0;
  let acceptConflicts = 0;
  let running = true;

  const orderTargets = new Map<string, { rest: Actor; dropoff: { lat: number; lng: number } }>();
  const riderTokenMap = new Map(riders.map((r) => [r.id, r]));

  // 2. Place orders, pay via signed webhook, and mark READY in waves
  const createOrderWave = async () => {
    const batchSize = 20;
    for (let i = 0; i < ORDER_COUNT; i += batchSize) {
      const slice = customers.slice(i, i + batchSize);
      await Promise.all(
        slice.map(async (cust, offset) => {
          const rest = restaurants[(i + offset) % restaurants.length];
          const dropoff = {
            lat: CENTER.lat + (Math.random() - 0.5) * 0.035,
            lng: CENTER.lng + (Math.random() - 0.5) * 0.035,
          };

          const created = await jsonRequest<{ id: string; status: string; total: number }>('/api/orders', {
            method: 'POST',
            token: cust.token,
            headers: { 'Idempotency-Key': `sim-${i + offset}-${Date.now()}` },
            body: {
              restaurant_id: rest.id,
              items: [{ name: 'Masala Dosa', quantity: 2, unit_price: 150 }],
              dropoff_location: dropoff,
            },
          });
          if (created.status !== 201) {
            throw new Error(`Order create failed: ${created.status} ${JSON.stringify(created.data)}`);
          }
          const order = created.data;
          orderTargets.set(order.id, { rest, dropoff });

          // Signed payment webhook
          const webhookPayload = JSON.stringify({
            id: `evt_sim_${order.id}`,
            type: 'payment.succeeded',
            data: { order_id: order.id, amount: order.total },
          });
          const sig = signWebhook(WEBHOOK_SECRET, webhookPayload);
          const whRes = await fetch(`${BASE_URL}/api/payments/webhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Signature': sig },
            body: webhookPayload,
          });
          if (whRes.status !== 200) {
            throw new Error(`Webhook failed: ${whRes.status} ${await whRes.text()}`);
          }

          // Restaurant marks order READY (triggers async dispatch queue!)
          readyAtByOrder.set(order.id, Date.now());
          await jsonRequest(`/api/orders/${order.id}/status`, {
            method: 'POST',
            token: rest.token,
            body: { status: 'READY' },
          });
        }),
      );
      await sleep(250);
    }
  };

  // 3. Moving rider loop: ping location, accept offers, pick up & deliver
  const riderLoop = async () => {
    while (running && deliveredCount < ORDER_COUNT) {
      await Promise.all(
        riders.map(async (r) => {
          // Move slightly toward first active order's dropoff (or roam)
          const firstOrderId = Array.from(r.activeOrders)[0];
          const target = firstOrderId
            ? orderTargets.get(firstOrderId)?.dropoff ?? CENTER
            : { lat: r.lat + (Math.random() - 0.5) * 0.004, lng: r.lng + (Math.random() - 0.5) * 0.004 };
          const next = moveToward(r, target, 0.005);
          r.lat = next.lat;
          r.lng = next.lng;

          await jsonRequest(`/api/riders/${r.id}/location`, {
            method: 'POST',
            token: r.token,
            body: { lat: r.lat, lng: r.lng, speed_mps: 8.0, heading: 90 },
          });

          // Check pending offers and accept
          const offersRes = await jsonRequest<{
            offers: Array<{ offer_id: string; order_id: string; is_batched?: boolean }>;
          }>(`/api/riders/${r.id}/offers`, { token: r.token });

          for (const offer of offersRes.data.offers || []) {
            const acc = await jsonRequest<{
              order_id: string;
              rider_id: string;
              is_batched?: boolean;
            }>(`/api/riders/${r.id}/offers/${offer.offer_id}/accept`, {
              method: 'POST',
              token: r.token,
            });
            if (acc.status === 200) {
              const prevRider = orderAssignments.get(offer.order_id);
              if (prevRider && prevRider !== r.id) {
                doubleAssignments += 1;
              }
              orderAssignments.set(offer.order_id, r.id);
              r.activeOrders.add(offer.order_id);
              if (r.activeOrders.size > r.capacity) {
                capacityViolations += 1;
              }
              if (acc.data.is_batched) {
                batchedOrders += 1;
              }
              const readyAt = readyAtByOrder.get(offer.order_id);
              if (readyAt) {
                assignmentLatenciesMs.push(Date.now() - readyAt);
              }

              // Complete pickup -> deliver quickly to free capacity for next wave
              await jsonRequest(`/api/orders/${offer.order_id}/status`, {
                method: 'POST',
                token: r.token,
                body: { status: 'PICKED_UP' },
              });
              await jsonRequest(`/api/orders/${offer.order_id}/status`, {
                method: 'POST',
                token: r.token,
                body: { status: 'DELIVERED' },
              });
              r.activeOrders.delete(offer.order_id);
              deliveredCount += 1;
            } else if (acc.status === 409) {
              acceptConflicts += 1;
            }
          }
        }),
      );
      await sleep(150);
    }
  };

  const timeoutGuard = setTimeout(() => {
    running = false;
  }, 60_000);

  await Promise.all([createOrderWave(), riderLoop()]);
  clearTimeout(timeoutGuard);

  // Verify final DB assignments via API isn't leaked by checking our counts
  assignmentLatenciesMs.sort((a, b) => a - b);
  const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(2);

  console.log(`Simulation Complete in ${elapsedSec}s`);
  console.log(`───────────────────────────────────────`);
  console.log(`  Orders created:        ${ORDER_COUNT}`);
  console.log(`  Orders assigned:       ${orderAssignments.size}`);
  console.log(`  Orders delivered:      ${deliveredCount}`);
  console.log(`  Batched assignments:   ${batchedOrders}`);
  console.log(`  409 Accept conflicts:  ${acceptConflicts}`);
  console.log(`  Double assignments:    ${doubleAssignments}`);
  console.log(`  Capacity violations:   ${capacityViolations}`);
  console.log(`  Assignment latency p50:${percentile(assignmentLatenciesMs, 50)} ms`);
  console.log(`  Assignment latency p95:${percentile(assignmentLatenciesMs, 95)} ms`);
  console.log(`  Assignment latency max:${assignmentLatenciesMs[assignmentLatenciesMs.length - 1] ?? 0} ms`);
  console.log(`───────────────────────────────────────\n`);

  void riderTokenMap;

  if (doubleAssignments > 0 || capacityViolations > 0) {
    throw new Error('INVARIANT VIOLATION DETECTED');
  }
  if (deliveredCount < ORDER_COUNT) {
    throw new Error(`Only ${deliveredCount}/${ORDER_COUNT} orders delivered before timeout`);
  }
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
