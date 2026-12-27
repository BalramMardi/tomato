// Usage: node full-test.mjs <base-url>
// Set ADMIN_SIGNUP_SECRET in your terminal to include the admin checks.
import crypto from 'node:crypto';
const BASE = (process.argv[2] || 'http://localhost:3000').replace(/\/$/, '');
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const ADMIN_SECRET = process.env.ADMIN_SIGNUP_SECRET;
const run = crypto.randomUUID().slice(0, 8);
const PASSWORD = crypto.randomUUID(); // random, so test accounts on a live app can't be guessed
// A random spot, so riders left over from earlier runs don't take the offers
const near = { lat: 12 + Math.random() * 10, lng: 74 + Math.random() * 10 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const failures = [];

const section = (name) => console.log(`\n== ${name}`);
function check(name, res, expected, extra = true) {
  const ok = [].concat(expected).includes(res.status) && Boolean(extra);
  if (ok) passed++;
  else failures.push(name);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} -> ${res.status}${ok ? '' : ' ' + JSON.stringify(res.data).slice(0, 300)}`);
}

async function call(method, path, token, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
    body: typeof body === 'string' ? body : body && JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

section('1. Server and docs');
check('GET /health', await call('GET', '/health'), 200);
check('GET /openapi.json', await call('GET', '/openapi.json'), 200);
check('GET /docs', await call('GET', '/docs/'), 200);
check('unknown route', await call('GET', '/nope'), 404);

section('2. Register, login, validation');
const account = (role) => ({ email: `${role}-${run}@test.com`, password: PASSWORD, name: role, role });
for (const role of ['customer', 'restaurant', 'rider']) {
  check(`register ${role}`, await call('POST', '/api/auth/register', null, account(role)), 201);
}
check('duplicate email', await call('POST', '/api/auth/register', null, account('customer')), 409);
check('invalid input', await call('POST', '/api/auth/register', null, { email: 'x', password: '1' }), 400);
const login = await call('POST', '/api/auth/login', null, { email: account('customer').email, password: PASSWORD });
check('login', login, 200, login.data.token);
check('wrong password', await call('POST', '/api/auth/login', null, { email: account('customer').email, password: 'wrong' }), 401);
check('GET /me with token', await call('GET', '/api/auth/me', login.data.token), 200);
check('GET /me without token', await call('GET', '/api/auth/me'), 401);
check('GET /me with forged token', await call('GET', '/api/auth/me', login.data.token + 'x'), 401);
check('public admin signup is blocked', await call('POST', '/api/auth/register', null, account('admin')), 403);

section('3. Test actors');
const actors = await call('POST', '/api/eval/actors', null, { riders: 2, restaurants: 2, customers: 2, near, rider_capacity: 2 });
check('POST /api/eval/actors', actors, 201);
if (actors.status !== 201) process.exit(1);
const { riders, restaurants: [rest, otherRest], customers: [cust, stranger] } = actors.data;

const orderBody = {
  restaurant_id: rest.id,
  items: [{ name: 'Dosa', quantity: 2, unit_price: 80 }],
  dropoff_location: { lat: near.lat + 0.01, lng: near.lng + 0.01 },
};
const createOrder = (key, token = cust.token, body = orderBody) =>
  call('POST', '/api/orders', token, body, { 'Idempotency-Key': `${run}-${key}` });
const setStatus = (id, token, status) => call('POST', `/api/orders/${id}/status`, token, { status });

function webhook(order, secret, age = 0) {
  const body = JSON.stringify({ id: `evt_${order.id}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const t = Math.floor(Date.now() / 1000) - age;
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return call('POST', '/api/payments/webhook', null, body, { 'X-Signature': `t=${t},v1=${sig}` });
}

async function waitForOffer(orderId) {
  for (let i = 0; i < 60; i++) {
    for (const rider of riders) {
      const res = await call('GET', `/api/riders/${rider.id}/offers`, rider.token);
      const offer = res.data.offers?.find((o) => o.order_id === orderId);
      if (offer) return { rider, offer };
    }
    await sleep(500);
  }
  return null;
}
const ping = () => Promise.all(riders.map((r) => call('POST', `/api/riders/${r.id}/location`, r.token, near)));

section('4. Orders and permissions');
const created = await createOrder('main');
check('create order', created, 201, created.data.total > 0);
const order = created.data;
const repeat = await createOrder('main');
check('same key returns same order', repeat, [200, 201], repeat.data.id === order.id);
check('order without token', await createOrder('x', null), 401);
check('rider cannot create order', await createOrder('y', riders[0].token), 403);
check('empty items rejected', await createOrder('z', cust.token, { ...orderBody, items: [] }), 400);
check('owner reads order', await call('GET', `/api/orders/${order.id}`, cust.token), 200);
check('owner lists orders', await call('GET', '/api/orders', cust.token), 200);
check('stranger cannot read order', await call('GET', `/api/orders/${order.id}`, stranger.token), 403);
check('stranger cannot cancel order', await setStatus(order.id, stranger.token, 'CANCELLED'), 403);
check('cannot accept before payment', await setStatus(order.id, rest.token, 'ACCEPTED'), 409);

section('5. Payment webhook');
check('wrong signature', await webhook(order, 'wrong'), 401);
check('old timestamp', await webhook(order, SECRET, 3600), [400, 401]);
check('valid payment', await webhook(order, SECRET), 200);
const replay = await webhook(order, SECRET);
check('replay is ignored', replay, 200, replay.data.duplicate === true);
const paid = await call('GET', `/api/orders/${order.id}`, cust.token);
check('order is ACCEPTED after payment', paid, 200, paid.data.status === 'ACCEPTED');

section('6. State machine, location, dispatch');
check('illegal jump to DELIVERED', await setStatus(order.id, rest.token, 'DELIVERED'), [403, 409]);
check('other restaurant cannot mark ready', await setStatus(order.id, otherRest.token, 'READY'), 403);
check('rider ping', await call('POST', `/api/riders/${riders[0].id}/location`, riders[0].token, near), 200);
check('ping as another rider', await call('POST', `/api/riders/${riders[0].id}/location`, riders[1].token, near), 403);
check('invalid latitude', await call('POST', `/api/riders/${riders[0].id}/location`, riders[0].token, { lat: 200, lng: 0 }), 400);
await ping();
check('mark READY', await setStatus(order.id, rest.token, 'READY'), 200);
const found = await waitForOffer(order.id);
check('a rider gets an offer', { status: found ? 200 : 0, data: 'no offer in 30s' }, 200);
if (found) {
  const { rider, offer } = found;
  const other = riders.find((r) => r.id !== rider.id);
  const accept = (r, asId = r.id) => call('POST', `/api/riders/${asId}/offers/${offer.offer_id}/accept`, r.token);
  check('other rider cannot read offers', await call('GET', `/api/riders/${rider.id}/offers`, other.token), 403);
  check('other rider cannot take the offer', await accept(other), [403, 404]);
  check('rider accepts', await accept(rider), 200);
  check('second accept does no harm', await accept(rider), [200, 409]);

  section('7. Live tracking and AI support');
  const controller = new AbortController();
  const sse = await fetch(`${BASE}/api/orders/${order.id}/track`, { headers: { Authorization: `Bearer ${cust.token}` }, signal: controller.signal });
  const first = new TextDecoder().decode((await sse.body.getReader().read()).value);
  check('SSE sends a snapshot', { status: sse.status, data: first }, 200, first.includes('snapshot'));
  controller.abort();
  check('SSE blocked for stranger', await call('GET', `/api/orders/${order.id}/track`, stranger.token), 403);
  const wsMessage = await new Promise((resolve) => {
    const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws/orders/${order.id}/track?token=${cust.token}`);
    const timer = setTimeout(() => resolve(null), 10_000);
    ws.onmessage = (e) => { clearTimeout(timer); ws.close(); resolve(String(e.data)); };
    ws.onerror = () => { clearTimeout(timer); resolve(null); };
  });
  check('WebSocket sends a message', { status: wsMessage ? 101 : 0, data: 'no message' }, 101);
  const ask = await call('POST', '/api/support/ask', cust.token, { order_id: order.id, question: 'Where is my order?' });
  check('AI support answers', ask, 200, ask.data.answer);
  console.log(`      [${ask.data.mode}] ${ask.data.answer}`);
  check('support blocked for stranger', await call('POST', '/api/support/ask', stranger.token, { order_id: order.id, question: 'Where is it?' }), 403);

  check('rider marks PICKED_UP', await setStatus(order.id, rider.token, 'PICKED_UP'), 200);
  check('cannot cancel after pickup', await setStatus(order.id, cust.token, 'CANCELLED'), [403, 409]);
  check('rider marks DELIVERED', await setStatus(order.id, rider.token, 'DELIVERED'), 200);
  check('delivered order cannot change', await setStatus(order.id, rest.token, 'READY'), [403, 409]);
}

section('8. Cancellation');
const second = (await createOrder('cancel')).data;
check('customer cancels a new order', await setStatus(second.id, cust.token, 'CANCELLED'), 200);

section('9. Late accept (waits about 35 seconds)');
const third = (await createOrder('late')).data;
await webhook(third, SECRET);
await ping();
await setStatus(third.id, rest.token, 'READY');
const late = await waitForOffer(third.id);
check('rider gets an offer', { status: late ? 200 : 0, data: 'no offer' }, 200);
if (late) {
  await sleep(33_000);
  check('accept after 30s is rejected', await call('POST', `/api/riders/${late.rider.id}/offers/${late.offer.offer_id}/accept`, late.rider.token), [404, 409, 410]);
}
await setStatus(third.id, rest.token, 'CANCELLED');

section('10. Ops and admin');
check('customer cannot see delays', await call('GET', '/api/ops/delays', cust.token), 403);
check('customer cannot see metrics', await call('GET', '/api/ops/metrics', cust.token), 403);
if (ADMIN_SECRET) {
  const admin = await call('POST', '/api/auth/register', null, account('admin'), { 'x-admin-secret': ADMIN_SECRET });
  // The same email is free because the blocked signup above created nothing
  check('admin signup with secret', admin, 201);
  for (const path of ['delays', 'surge', 'metrics']) {
    check(`admin GET /api/ops/${path}`, await call('GET', `/api/ops/${path}`, admin.data.token), 200);
  }
} else {
  console.log('SKIP  admin checks (ADMIN_SIGNUP_SECRET is not set in this terminal)');
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) console.log('Failed: ' + failures.join(' | '));
process.exit(failures.length ? 1 : 0);
