import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { Auction } from '../src/auction.js';
import { createMemoryBus, type Bus, type DemoEvent } from '../src/bus.js';
import type { Recorder } from '../src/recorder.js';
import { buildServer, MAX_WS_BUFFERED, safeEqual, sendIfWritable } from '../src/server.js';

const KEY = 'secret';
const seller = { 'x-seller-key': KEY };
let apps: FastifyInstance[] = [];

function okRecorder(): Recorder {
  return { start: async () => {}, stop: async () => {} };
}
function failRecorder(): Recorder {
  return {
    start: async () => {
      throw new Error('ome down');
    },
    stop: async () => {
      throw new Error('ome down');
    },
  };
}
function setup(recorder: Recorder = okRecorder()) {
  const bus = createMemoryBus();
  const events: DemoEvent[] = [];
  bus.onEvent((e) => events.push(e));
  const clock = { t: 1_000_000 };
  const app = buildServer({ auction: new Auction(), bus, recorder, sellerKey: KEY, now: () => clock.t });
  apps.push(app);
  return { app, bus, events, clock };
}

afterEach(async () => {
  await Promise.all(apps.map((a) => a.close()));
  apps = [];
});

async function makeLotWithTimer(app: FastifyInstance) {
  const lot = await app.inject({
    method: 'POST',
    url: '/api/lots',
    headers: seller,
    payload: { title: 'Sneakers', startPrice: 10, minIncrement: 5 },
  });
  expect(lot.statusCode).toBe(200);
  const lotId = lot.json().data.id as string;
  const timer = await app.inject({
    method: 'POST',
    url: '/api/timer',
    headers: seller,
    payload: { lotId, seconds: 60 },
  });
  expect(timer.statusCode).toBe(200);
  return lotId;
}

describe('bid-api server', () => {
  it('GET /api/health returns ok', async () => {
    const { app } = setup();
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: { ok: true } });
  });

  it('GET /api/state returns {data}', async () => {
    const { app } = setup();
    const res = await app.inject({ method: 'GET', url: '/api/state' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data).toEqual({ live: false, currentLotId: null, lots: [] });
    expect(body.serverNow).toBe(1_000_000);
  });

  it('unknown route gives {error} 404', async () => {
    const { app } = setup();
    const res = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });

  it.each([
    ['/api/lots', { title: 't', startPrice: 1, minIncrement: 1 }],
    ['/api/timer', { lotId: 'lot-1', seconds: 10 }],
    ['/api/show/start', undefined],
    ['/api/show/stop', undefined],
  ])('POST %s without X-Seller-Key -> 401 UNAUTHORIZED', async (url, payload) => {
    const { app } = setup();
    const res = await app.inject({ method: 'POST', url, payload });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('UNAUTHORIZED');
    const wrong = await app.inject({ method: 'POST', url, payload, headers: { 'x-seller-key': 'nope' } });
    expect(wrong.statusCode).toBe(401);
  });

  it('seller key: right -> 200, wrong/different-length/repeated header -> 401', async () => {
    const { app } = setup();
    const post = (headers: Record<string, string | string[]>) =>
      app.inject({ method: 'POST', url: '/api/lots', payload: { title: 't', startPrice: 1, minIncrement: 1 }, headers });
    expect((await post(seller)).statusCode).toBe(200);
    expect((await post({ 'x-seller-key': 'secre' })).statusCode).toBe(401);
    expect((await post({ 'x-seller-key': 'secret-and-more' })).statusCode).toBe(401);
    expect((await post({ 'x-seller-key': [KEY, KEY] })).statusCode).toBe(401);
  });

  it('safeEqual fails closed for arrays/undefined', () => {
    expect(safeEqual([KEY], KEY)).toBe(false);
    expect(safeEqual(undefined, KEY)).toBe(false);
    expect(safeEqual(KEY, KEY)).toBe(true);
  });

  it('sendIfWritable drops for slow sockets and closed sockets', () => {
    const send = vi.fn();
    const debug = vi.fn();
    expect(sendIfWritable({ readyState: 1, bufferedAmount: 0, send }, 'x', { debug })).toBe(true);
    expect(sendIfWritable({ readyState: 1, bufferedAmount: MAX_WS_BUFFERED + 1, send }, 'y', { debug })).toBe(false);
    expect(sendIfWritable({ readyState: 3, bufferedAmount: 0, send }, 'z', { debug })).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(debug).toHaveBeenCalledOnce();
  });

  it('heartbeat terminates a client that never pongs, keeps a responsive one', async () => {
    const bus = createMemoryBus();
    const app = buildServer({ auction: new Auction(), bus, recorder: okRecorder(), sellerKey: KEY, heartbeatMs: 40 });
    apps.push(app);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const url = `ws://127.0.0.1:${port}/ws`;
    const good = new WebSocket(url);
    const dead = new WebSocket(url, { autoPong: false });
    const closed = { good: false, dead: false };
    good.on('close', () => (closed.good = true));
    dead.on('close', () => (closed.dead = true));
    await Promise.all([good, dead].map((w) => new Promise((r) => w.on('open', r))));
    await new Promise((r) => setTimeout(r, 300));
    expect(closed.dead).toBe(true);
    expect(closed.good).toBe(false);
    good.close();
  });

  it('validates lot and timer input', async () => {
    const { app } = setup();
    const bad = [
      { title: '   ', startPrice: 1, minIncrement: 1 },
      { title: 'x'.repeat(81), startPrice: 1, minIncrement: 1 },
      { title: 'ok', startPrice: 0, minIncrement: 1 },
      { title: 'ok', startPrice: 1, minIncrement: 1.5 },
      { title: 'ok', startPrice: 1_000_001, minIncrement: 1 },
    ];
    for (const payload of bad) {
      const res = await app.inject({ method: 'POST', url: '/api/lots', headers: seller, payload });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('INVALID');
    }
    const lotId = await makeLotWithTimer(app);
    for (const seconds of [4, 601, 10.5, '10']) {
      const res = await app.inject({ method: 'POST', url: '/api/timer', headers: seller, payload: { lotId, seconds } });
      expect(res.statusCode).toBe(400);
    }
    const missing = await app.inject({
      method: 'POST',
      url: '/api/timer',
      headers: seller,
      payload: { lotId: 'lot-99', seconds: 10 },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('NO_SUCH_LOT');
  });

  it('full bid flow, then duplicate key -> 409 DUPLICATE', async () => {
    const { app, events } = setup();
    const lotId = await makeLotWithTimer(app);
    const headers = { 'idempotency-key': 'k1' };
    const res = await app.inject({
      method: 'POST',
      url: '/api/bids',
      headers,
      payload: { lotId, amount: 10, bidder: 'ann' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: { accepted: true, highBid: 10 } });
    expect(events.some((e) => e.type === 'bid' && e.amount === 10 && e.bidder === 'ann')).toBe(true);

    const dup = await app.inject({
      method: 'POST',
      url: '/api/bids',
      headers,
      payload: { lotId, amount: 20, bidder: 'ann' },
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe('DUPLICATE');

    const low = await app.inject({
      method: 'POST',
      url: '/api/bids',
      headers: { 'idempotency-key': 'k2' },
      payload: { lotId, amount: 11, bidder: 'bob' },
    });
    expect(low.statusCode).toBe(409);
    expect(low.json().error.code).toBe('OUTBID');

    const nolot = await app.inject({
      method: 'POST',
      url: '/api/bids',
      headers: { 'idempotency-key': 'k3' },
      payload: { lotId: 'lot-99', amount: 50, bidder: 'bob' },
    });
    expect(nolot.statusCode).toBe(404);
  });

  it('closed lot -> 409 LOT_CLOSED', async () => {
    const { app, clock } = setup();
    const lotId = await makeLotWithTimer(app);
    clock.t += 61_000;
    const res = await app.inject({
      method: 'POST',
      url: '/api/bids',
      headers: { 'idempotency-key': 'k1' },
      payload: { lotId, amount: 10, bidder: 'ann' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('LOT_CLOSED');
  });

  it('bid amount "abc" -> 400 INVALID', async () => {
    const { app } = setup();
    const lotId = await makeLotWithTimer(app);
    const res = await app.inject({
      method: 'POST',
      url: '/api/bids',
      headers: { 'idempotency-key': 'k1' },
      payload: { lotId, amount: 'abc', bidder: 'ann' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('INVALID');
  });

  it('missing Idempotency-Key -> 400 INVALID', async () => {
    const { app } = setup();
    const lotId = await makeLotWithTimer(app);
    const res = await app.inject({ method: 'POST', url: '/api/bids', payload: { lotId, amount: 10, bidder: 'ann' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('INVALID');
  });

  it('chat trims and truncates', async () => {
    const { app, events } = setup();
    const res = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { name: `  ${'n'.repeat(40)}  `, text: 't'.repeat(300) },
    });
    expect(res.statusCode).toBe(200);
    const chat = events.find((e) => e.type === 'chat');
    expect(chat && chat.type === 'chat' && chat.name.length).toBe(24);
    expect(chat && chat.type === 'chat' && chat.text.length).toBe(280);
    const empty = await app.inject({ method: 'POST', url: '/api/chat', payload: { name: 'a', text: '   ' } });
    expect(empty.statusCode).toBe(400);
    const noName = await app.inject({ method: 'POST', url: '/api/chat', payload: { name: ' ', text: 'hi' } });
    expect(noName.statusCode).toBe(400);
  });

  it('show/start and stop publish show.state and set live', async () => {
    const { app, events } = setup();
    const start = await app.inject({ method: 'POST', url: '/api/show/start', headers: seller });
    expect(start.json()).toEqual({ data: { live: true } });
    expect((await app.inject({ method: 'GET', url: '/api/state' })).json().data.live).toBe(true);
    const stop = await app.inject({ method: 'POST', url: '/api/show/stop', headers: seller });
    expect(stop.json()).toEqual({ data: { live: false } });
    expect(events.filter((e) => e.type === 'show').map((e) => e.type === 'show' && e.live)).toEqual([true, false]);
  });

  it('show/start with failing recorder -> live true + RECORDER_UNAVAILABLE', async () => {
    const { app, events } = setup(failRecorder());
    const res = await app.inject({ method: 'POST', url: '/api/show/start', headers: seller });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      data: { live: true },
      error: { code: 'RECORDER_UNAVAILABLE', message: expect.any(String) },
    });
    expect(events.some((e) => e.type === 'show' && e.live)).toBe(true);
    const stop = await app.inject({ method: 'POST', url: '/api/show/stop', headers: seller });
    expect(stop.json().data).toEqual({ live: false });
    expect(stop.json().error.code).toBe('RECORDER_UNAVAILABLE');
  });

  it('malformed JSON -> 400 {error}', async () => {
    const { app } = setup();
    const res = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { 'content-type': 'application/json' },
      payload: '{bad',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('INVALID');
  });

  it('ws fan-out: hello, then bid to both clients', async () => {
    const { app } = setup();
    const lotId = await makeLotWithTimer(app);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const open = (): Promise<{ ws: WebSocket; msgs: Array<Record<string, unknown>> }> =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
        const msgs: Array<Record<string, unknown>> = [];
        ws.on('message', (m) => msgs.push(JSON.parse(m.toString()) as Record<string, unknown>));
        ws.on('error', reject);
        ws.on('open', () => resolve({ ws, msgs }));
      });
    const waitFor = async (fn: () => boolean, ms = 500) => {
      const end = Date.now() + ms;
      while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
      expect(fn()).toBe(true);
    };

    const a = await open();
    const b = await open();
    await waitFor(() => a.msgs.length >= 1 && b.msgs.length >= 1);
    expect(a.msgs[0]?.type).toBe('hello');
    expect(b.msgs[0]?.type).toBe('hello');
    expect(typeof a.msgs[0]?.serverNow).toBe('number');
    a.ws.send('ignored');

    const res = await fetch(`http://127.0.0.1:${port}/api/bids`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'ws1' },
      body: JSON.stringify({ lotId, amount: 25, bidder: 'ann' }),
    });
    expect(res.status).toBe(200);
    const gotBid = (c: typeof a) => c.msgs.some((m) => m.type === 'bid' && m.amount === 25);
    await waitFor(() => gotBid(a) && gotBid(b));
    a.ws.close();
    b.ws.close();
  });

  describe('bus failures', () => {
    function flaky() {
      const inner = createMemoryBus();
      const state = { fail: false, published: [] as Array<{ subject: string; msgId?: string }> };
      const bus: Bus = {
        publish: async (subject, event, msgId) => {
          if (state.fail) throw new Error('nats down');
          state.published.push({ subject, msgId });
          await inner.publish(subject, event, msgId);
        },
        onEvent: (h) => inner.onEvent(h),
        close: () => inner.close(),
      };
      const app = buildServer({ auction: new Auction(), bus, recorder: okRecorder(), sellerKey: KEY, now: () => 1_000_000 });
      apps.push(app);
      return { app, state };
    }
    const bid = (app: FastifyInstance, key = 'k1', amount = 10) =>
      app.inject({
        method: 'POST',
        url: '/api/bids',
        headers: { 'idempotency-key': key },
        payload: { lotId: 'lot-1', amount, bidder: 'ann' },
      });

    it('publish failure -> 503 BUS_UNAVAILABLE, state keeps the bid', async () => {
      const { app, state } = flaky();
      await makeLotWithTimer(app);
      state.fail = true;
      const res = await bid(app);
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('BUS_UNAVAILABLE');
      expect((await app.inject({ method: 'GET', url: '/api/state' })).json().data.lots[0].highBid).toBe(10);
    });

    it('retry after recovery -> 200 and ws client hears the bid exactly once', async () => {
      const { app, state } = flaky();
      await makeLotWithTimer(app);
      await app.listen({ port: 0, host: '127.0.0.1' });
      const addr = app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const msgs: Array<Record<string, unknown>> = [];
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.on('message', (m) => msgs.push(JSON.parse(m.toString()) as Record<string, unknown>));
      await new Promise((r) => ws.on('open', r));
      state.fail = true;
      expect((await bid(app)).statusCode).toBe(503);
      state.fail = false;
      const retry = await bid(app);
      expect(retry.statusCode).toBe(200);
      expect(retry.json()).toEqual({ data: { accepted: true, highBid: 10 } });
      await new Promise((r) => setTimeout(r, 100));
      expect(msgs.filter((m) => m.type === 'bid')).toHaveLength(1);
      expect(state.published.filter((p) => p.subject === 'bids.lot-1')[0]?.msgId).toBe('k1');
      // now published successfully: further repeat is a plain DUPLICATE
      expect((await bid(app)).statusCode).toBe(409);
      ws.close();
    });

    it('retry while still failing -> 503', async () => {
      const { app, state } = flaky();
      await makeLotWithTimer(app);
      state.fail = true;
      expect((await bid(app)).statusCode).toBe(503);
      const again = await bid(app);
      expect(again.statusCode).toBe(503);
      expect(again.json().error.code).toBe('BUS_UNAVAILABLE');
    });

    it('lots, timer, chat and show publish failures -> 503', async () => {
      const { app, state } = flaky();
      const lotId = await makeLotWithTimer(app);
      state.fail = true;
      const calls = [
        app.inject({ method: 'POST', url: '/api/lots', headers: seller, payload: { title: 'x', startPrice: 1, minIncrement: 1 } }),
        app.inject({ method: 'POST', url: '/api/timer', headers: seller, payload: { lotId, seconds: 10 } }),
        app.inject({ method: 'POST', url: '/api/chat', payload: { name: 'a', text: 'b' } }),
        app.inject({ method: 'POST', url: '/api/show/start', headers: seller }),
      ];
      for (const r of await Promise.all(calls)) {
        expect(r.statusCode).toBe(503);
        expect(r.json().error.code).toBe('BUS_UNAVAILABLE');
      }
    });
  });
});
