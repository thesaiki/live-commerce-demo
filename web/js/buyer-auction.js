// Buyer lot card, bidding and chat. Every server/user string is written with textContent.
import { applyBid, connectEvents, fetchState, placeBid, sendChat } from './api.js';

const $ = (id) => document.getElementById(id);
const NAME_KEY = 'lc.displayName';
const MAX_CHAT_ROWS = 100;
const lots = new Map();
let currentLotId = null;
let clockOffset = 0;
let bidding = false;
let pendingBid = null; // {key, lotId, amount} kept after a retryable failure

function loadName() {
  try { return localStorage.getItem(NAME_KEY) || ''; } catch { return ''; }
}
function saveName(name) {
  try { localStorage.setItem(NAME_KEY, name); } catch { /* storage unavailable: keep in memory */ }
}
let displayName = loadName();

function renderName() {
  $('chat-as').textContent = displayName ? `as ${displayName}` : '';
  $('name-form').hidden = !!displayName;
}
$('name-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('name-input').value.trim().slice(0, 24);
  if (!name) return;
  displayName = name;
  saveName(name);
  renderName();
});
renderName();

const fmt = (n) => (n === null || n === undefined ? '--' : `$${n}`);
const nowServer = () => Date.now() + clockOffset;

function currentLot() { return currentLotId ? lots.get(currentLotId) || null : null; }

function nextBidAmount(lot) {
  return lot.highBid === null ? lot.startPrice : lot.highBid + lot.minIncrement;
}

function renderTimer() {
  const lot = currentLot();
  if (!lot) return;
  const timerEl = $('lot-timer');
  let open = true;
  if (lot.endsAt === null || lot.endsAt === undefined) {
    timerEl.textContent = 'Not started';
  } else {
    const left = lot.endsAt - nowServer();
    if (left <= 0) {
      timerEl.textContent = 'Closed';
      open = false;
    } else {
      timerEl.textContent = `${Math.ceil(left / 1000)} s`;
    }
  }
  $('bid').disabled = !open || bidding;
}

function renderLot() {
  const lot = currentLot();
  const bidBtn = $('bid');
  if (!lot) {
    $('lot-title').textContent = 'No lot yet';
    $('lot-bid').textContent = '--';
    $('lot-bidder').textContent = '--';
    $('lot-timer').textContent = '--';
    bidBtn.textContent = 'Bid';
    bidBtn.disabled = true;
    return;
  }
  $('lot-title').textContent = lot.title;
  $('lot-bid').textContent = fmt(lot.highBid);
  $('lot-bidder').textContent = lot.highBidder || '--';
  bidBtn.textContent = `Bid ${fmt(nextBidAmount(lot))}`;
  renderTimer();
}
setInterval(renderTimer, 250);

function applyState(state, serverNow) {
  if (typeof serverNow === 'number') clockOffset = serverNow - Date.now();
  lots.clear();
  for (const lot of state.lots || []) lots.set(lot.id, lot);
  const nextId = state.currentLotId || null;
  if (nextId !== currentLotId) pendingBid = null;
  currentLotId = nextId;
  renderLot();
}

function addChat(name, text) {
  const list = $('chat-list');
  const li = document.createElement('li');
  const who = document.createElement('span');
  who.className = 'who';
  who.textContent = name;
  const body = document.createElement('span');
  body.textContent = text;
  li.append(who, body);
  list.append(li);
  while (list.children.length > MAX_CHAT_ROWS) list.removeChild(list.firstChild);
  list.scrollTop = list.scrollHeight;
}

function onEvent(evt) {
  if (evt.type === 'bid') {
    const lot = lots.get(evt.lotId);
    if (applyBid(lot, evt) && evt.lotId === currentLotId) renderLot();
  } else if (evt.type === 'lot') {
    lots.set(evt.lot.id, evt.lot);
    currentLotId = evt.lot.id;
    pendingBid = null;
    $('bid-error').textContent = '';
    renderLot();
  } else if (evt.type === 'timer') {
    const lot = lots.get(evt.lotId);
    if (lot) { lot.endsAt = evt.endsAt; renderLot(); }
  } else if (evt.type === 'chat') {
    addChat(evt.name, evt.text);
  }
}

connectEvents(onEvent, applyState);

const BID_ERRORS = {
  OUTBID: 'You were outbid. The price has moved - try again.',
  LOT_CLOSED: 'Bidding on this lot has closed.',
  DUPLICATE: 'That bid was already received.',
  BUS_UNAVAILABLE: 'Bidding is temporarily unavailable, try again',
  NO_SUCH_LOT: 'This lot no longer exists.',
};

$('bid').addEventListener('click', async () => {
  const lot = currentLot();
  if (!lot) return;
  if (!displayName) {
    $('bid-error').textContent = 'Pick a display name in the chat box first.';
    $('name-input').focus();
    return;
  }
  bidding = true;
  $('bid').disabled = true;
  $('bid-error').textContent = '';
  const amount = nextBidAmount(lot);
  const reuse = pendingBid && pendingBid.lotId === lot.id && pendingBid.amount === amount ? pendingBid.key : undefined;
  const res = await placeBid({ lotId: lot.id, amount, bidder: displayName }, reuse);
  bidding = false;
  const retryable = res.error && (res.error.code === 'BUS_UNAVAILABLE' || res.error.code === 'NETWORK');
  pendingBid = retryable ? { key: res.key, lotId: lot.id, amount } : null;
  if (res.error) {
    $('bid-error').textContent = BID_ERRORS[res.error.code] || `Bid failed (${res.error.code})`;
  }
  renderLot();
  const code = res.error && res.error.code;
  if (code === 'OUTBID' || code === 'DUPLICATE' || code === 'LOT_CLOSED') {
    const st = await fetchState();
    if (st.data) applyState(st.data, st.serverNow);
  }
});

$('chat-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('chat-input');
  const text = input.value.trim();
  if (!text) return;
  if (!displayName) {
    $('chat-error').textContent = 'Pick a display name first.';
    $('name-input').focus();
    return;
  }
  $('chat-error').textContent = '';
  const res = await sendChat({ name: displayName, text });
  if (res.error) $('chat-error').textContent = `Could not send (${res.error.code})`;
  else input.value = '';
});
