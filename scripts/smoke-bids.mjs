#!/usr/bin/env node
// Usage: node smoke-bids.mjs <baseUrl> <sellerKey>   (e.g. http://localhost:8089 local-seller-key)
const [base, sellerKey] = process.argv.slice(2);
if (!base || !sellerKey) {
  console.error('usage: smoke-bids.mjs <baseUrl> <sellerKey>');
  process.exit(1);
}

function assert(cond, msg) {
  if (!cond) throw new Error(`assertion failed: ${msg}`);
}

async function call(path, body, headers = {}) {
  const res = await fetch(new URL(path, base), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  let json = null;
  try { json = await res.json(); } catch { /* ignore */ }
  return { status: res.status, json };
}

function openClient(name) {
  const url = new URL('/ws', base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(url);
  const events = [];
  const waiters = [];
  ws.addEventListener('message', (m) => {
    const msg = JSON.parse(m.data);
    events.push(msg);
    for (const w of [...waiters]) w(msg);
  });
  const ready = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${name}: no hello within 5 s`)), 5000);
    ws.addEventListener('error', () => { clearTimeout(t); reject(new Error(`${name}: ws error`)); });
    waiters.push(function onHello(msg) {
      if (msg.type !== 'hello') return;
      clearTimeout(t);
      waiters.splice(waiters.indexOf(onHello), 1);
      resolve();
    });
  });
  const next = (pred, ms) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${name}: timed out waiting for event`)), ms);
    const w = (msg) => {
      if (!pred(msg)) return;
      clearTimeout(t);
      waiters.splice(waiters.indexOf(w), 1);
      resolve(msg);
    };
    waiters.push(w);
  });
  return { ws, ready, next };
}

const clients = [];
try {
  const a = openClient('A');
  const b = openClient('B');
  clients.push(a, b);
  await Promise.all([a.ready, b.ready]);

  const lotRes = await call('/api/lots', { title: `Smoke lot ${Date.now()}`, startPrice: 10, minIncrement: 5 }, { 'X-Seller-Key': sellerKey });
  assert(lotRes.status === 200, `create lot -> ${lotRes.status}`);
  const lot = lotRes.json.data;
  const timerRes = await call('/api/timer', { lotId: lot.id, seconds: 30 }, { 'X-Seller-Key': sellerKey });
  assert(timerRes.status === 200, `start timer -> ${timerRes.status}`);

  const key = crypto.randomUUID();
  const bid = { lotId: lot.id, amount: lot.startPrice, bidder: 'smoke-A' };
  const bSees = b.next((m) => m.type === 'bid' && m.lotId === lot.id && m.amount === bid.amount, 2000);
  const t0 = performance.now();
  const first = await call('/api/bids', bid, { 'Idempotency-Key': key });
  assert(first.status === 200 && first.json.data.accepted === true, `first bid -> ${first.status}`);
  await bSees;
  const ms = Math.round(performance.now() - t0);
  console.log(`fan-out to client B: ${ms} ms`);
  assert(ms < 500, `fan-out ${ms} ms >= 500 ms`);

  const dup = await call('/api/bids', bid, { 'Idempotency-Key': key });
  assert(dup.status === 409 && dup.json.error.code === 'DUPLICATE', `duplicate -> ${dup.status} ${JSON.stringify(dup.json)}`);
  console.log('duplicate key -> 409 DUPLICATE');

  const out = await call('/api/bids', bid, { 'Idempotency-Key': crypto.randomUUID() });
  assert(out.status === 409 && out.json.error.code === 'OUTBID', `same amount -> ${out.status} ${JSON.stringify(out.json)}`);
  console.log('same amount, new key -> 409 OUTBID');

  console.log('smoke-bids: OK');
  clients.forEach((c) => c.ws.close());
  process.exit(0);
} catch (err) {
  console.error(`smoke-bids: FAIL - ${err.message}`);
  clients.forEach((c) => c.ws.close());
  process.exit(1);
}
