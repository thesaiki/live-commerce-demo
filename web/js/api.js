// Client for bid-api (same origin, behind Caddy).
const BACKOFF_MIN_MS = 500;
const BACKOFF_MAX_MS = 8000;

function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}

/**
 * Open /ws with reconnect (0.5 s -> 8 s). Every hello calls onState(state, serverNow);
 * other events go to onEvent(evt).
 */
export function connectEvents(onEvent, onState) {
  let ws = null;
  let closed = false;
  let delay = BACKOFF_MIN_MS;
  let timer = null;

  function open() {
    if (closed) return;
    ws = new WebSocket(wsUrl());
    ws.addEventListener('message', (m) => {
      let msg;
      try { msg = JSON.parse(m.data); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      delay = BACKOFF_MIN_MS;
      if (msg.type === 'hello') { if (onState) onState(msg.state, msg.serverNow); } else if (onEvent) onEvent(msg);
    });
    ws.addEventListener('close', () => {
      if (closed) return;
      timer = setTimeout(open, delay);
      delay = Math.min(delay * 2, BACKOFF_MAX_MS);
    });
    ws.addEventListener('error', () => { try { ws.close(); } catch { /* already closing */ } });
  }
  open();

  return {
    close() {
      closed = true;
      clearTimeout(timer);
      if (ws) ws.close();
    },
  };
}

async function post(path, body, headers = {}) {
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    let json = null;
    try { json = await res.json(); } catch { /* non-JSON body */ }
    if (res.ok && json && json.data !== undefined) return json.error ? { data: json.data, warning: json.error } : { data: json.data };
    if (json && json.error) return { error: json.error, status: res.status };
    return { error: { code: `HTTP_${res.status}`, message: `HTTP ${res.status}` }, status: res.status };
  } catch (err) {
    return { error: { code: 'NETWORK', message: String(err && err.message ? err.message : err) } };
  }
}

/**
 * Apply a `bid` event to a lot only if it raises the price (accepted bids only ever increase;
 * a same-key retry can be published after a higher bid). Returns true when the lot changed.
 */
export function applyBid(lot, evt) {
  if (!lot || !evt || typeof evt.amount !== 'number') return false;
  if (evt.amount <= (lot.highBid ?? 0)) return false;
  lot.highBid = evt.amount;
  lot.highBidder = evt.bidder;
  return true;
}

export async function fetchState() {
  try {
    const res = await fetch('/api/state');
    let json = null;
    try { json = await res.json(); } catch { /* non-JSON body */ }
    if (res.ok && json && json.data !== undefined) return { data: json.data, serverNow: json.serverNow ?? (json.data && json.data.serverNow) };
    if (json && json.error) return { error: json.error, status: res.status };
    return { error: { code: `HTTP_${res.status}`, message: `HTTP ${res.status}` }, status: res.status };
  } catch (err) {
    return { error: { code: 'NETWORK', message: String(err && err.message ? err.message : err) } };
  }
}

export async function placeBid({ lotId, amount, bidder }, idempotencyKey) {
  const key = idempotencyKey || crypto.randomUUID();
  const res = await post('/api/bids', { lotId, amount, bidder }, { 'Idempotency-Key': key });
  return { ...res, key };
}

export async function sendChat({ name, text }) {
  return post('/api/chat', { name, text });
}

export async function sellerCall(path, body, sellerKey) {
  return post(path, body || {}, { 'X-Seller-Key': sellerKey });
}
