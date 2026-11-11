// Seller auction controls, show controls and live feeds. Strings go in via textContent.
import { connectEvents, sellerCall } from './api.js';

const $ = (id) => document.getElementById(id);
const KEY_STORE = 'lc.sellerKey';
const MAX_ROWS = 100;
const sellerKeyEl = $('seller-key');
try { sellerKeyEl.value = sessionStorage.getItem(KEY_STORE) || ''; } catch { /* storage unavailable */ }
sellerKeyEl.addEventListener('input', () => {
  try { sessionStorage.setItem(KEY_STORE, sellerKeyEl.value); } catch { /* storage unavailable */ }
});

const ERR_TEXT = {
  UNAUTHORIZED: 'Wrong or missing seller key.',
  BUS_UNAVAILABLE: 'Message bus unavailable, try again.',
  INVALID: 'Invalid input.',
  NO_SUCH_LOT: 'No such lot.',
};
const errText = (res) => ERR_TEXT[res.error.code] || `Failed (${res.error.code}): ${res.error.message || ''}`;

const lots = new Map();
let currentLotId = null;
let clockOffset = 0;

function addRow(listId, parts) {
  const list = $(listId);
  const li = document.createElement('li');
  parts.forEach(([cls, text]) => {
    const span = document.createElement('span');
    if (cls) span.className = cls;
    span.textContent = text;
    li.append(span);
  });
  list.append(li);
  while (list.children.length > MAX_ROWS) list.removeChild(list.firstChild);
  list.scrollTop = list.scrollHeight;
}

function renderShow(live) {
  const el = $('show-state');
  el.textContent = live ? 'show live' : 'show off';
  el.className = `pill ${live ? 'live' : ''}`;
}

function renderLotInfo() {
  const lot = currentLotId ? lots.get(currentLotId) : null;
  $('timer-start').disabled = !lot;
  if (!lot) {
    $('lot-current').textContent = 'No current lot';
    $('lot-timer').textContent = '--';
    return;
  }
  const hi = lot.highBid === null ? 'no bids' : `$${lot.highBid} by ${lot.highBidder}`;
  $('lot-current').textContent = `${lot.title} (start $${lot.startPrice}, +$${lot.minIncrement}) - ${hi}`;
  if (lot.endsAt === null || lot.endsAt === undefined) {
    $('lot-timer').textContent = 'Not started';
  } else {
    const left = lot.endsAt - (Date.now() + clockOffset);
    $('lot-timer').textContent = left > 0 ? `${Math.ceil(left / 1000)} s` : 'Closed';
  }
}
setInterval(renderLotInfo, 250);

connectEvents((evt) => {
  if (evt.type === 'bid') {
    const lot = lots.get(evt.lotId);
    if (lot) { lot.highBid = evt.amount; lot.highBidder = evt.bidder; }
    addRow('bid-list', [['who', evt.bidder], ['', `$${evt.amount}${lot ? ` on ${lot.title}` : ''}`]]);
  } else if (evt.type === 'chat') {
    addRow('chat-list', [['who', evt.name], ['', evt.text]]);
  } else if (evt.type === 'lot') {
    lots.set(evt.lot.id, evt.lot);
    currentLotId = evt.lot.id;
  } else if (evt.type === 'timer') {
    const lot = lots.get(evt.lotId);
    if (lot) lot.endsAt = evt.endsAt;
  } else if (evt.type === 'show') {
    renderShow(evt.live);
  }
  renderLotInfo();
}, (state, serverNow) => {
  if (typeof serverNow === 'number') clockOffset = serverNow - Date.now();
  lots.clear();
  for (const lot of state.lots || []) lots.set(lot.id, lot);
  currentLotId = state.currentLotId || null;
  renderShow(!!state.live);
  renderLotInfo();
});

$('lot-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('lot-error').textContent = '';
  const res = await sellerCall('/api/lots', {
    title: $('lot-title').value.trim(),
    startPrice: Number($('lot-start').value),
    minIncrement: Number($('lot-inc').value),
  }, sellerKeyEl.value);
  if (res.error) $('lot-error').textContent = errText(res);
  else $('lot-title').value = '';
});

$('timer-start').addEventListener('click', async () => {
  $('lot-error').textContent = '';
  if (!currentLotId) return;
  const res = await sellerCall('/api/timer', { lotId: currentLotId, seconds: 30 }, sellerKeyEl.value);
  if (res.error) $('lot-error').textContent = errText(res);
});

async function showCall(path) {
  $('show-error').textContent = '';
  $('show-warn').textContent = '';
  const res = await sellerCall(path, {}, sellerKeyEl.value);
  if (res.error) {
    $('show-error').textContent = errText(res);
  } else if (res.warning) {
    $('show-warn').textContent = res.warning.code === 'RECORDER_UNAVAILABLE'
      ? 'Warning: recorder unavailable - the show state changed but is not being recorded.'
      : `Warning: ${res.warning.code}`;
  }
}
$('show-start').addEventListener('click', () => showCall('/api/show/start'));
$('show-stop').addEventListener('click', () => showCall('/api/show/stop'));
