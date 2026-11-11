import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import websocket from '@fastify/websocket';
import type { WebSocket } from 'ws';
import type { Auction, BidErrorCode } from './auction.js';
import type { Bus, DemoEvent } from './bus.js';
import type { Recorder } from './recorder.js';

export type ServerDeps = {
  auction: Auction;
  bus: Bus;
  recorder: Recorder;
  sellerKey: string;
  now?: () => number;
  logger?: FastifyBaseLogger;
  /** WebSocket ping interval in ms (default 30000). */
  heartbeatMs?: number;
  /** Max concurrent WebSocket clients (default 2000); extras are closed with 1013. */
  maxSockets?: number;
};

export const WS_MAX_PAYLOAD = 1024;
export const DEFAULT_MAX_SOCKETS = 2000;

export const MAX_WS_BUFFERED = 1024 * 1024;

const digest = (v: string) => createHash('sha256').update(v).digest();
/** Constant-time string comparison (digests equalise lengths). Non-strings fail closed. */
export function safeEqual(given: unknown, expected: string): boolean {
  if (typeof given !== 'string') return false;
  return timingSafeEqual(digest(given), digest(expected));
}

type SendableSocket = { readyState: number; bufferedAmount: number; send(data: string): void };
/** Sends to an open socket unless its outbound buffer is over the cap (message dropped for that socket). */
export function sendIfWritable(
  s: SendableSocket,
  payload: string,
  log?: { debug: (obj: object, msg: string) => void },
): boolean {
  if (s.readyState !== 1) return false;
  if (s.bufferedAmount > MAX_WS_BUFFERED) {
    log?.debug({ bufferedAmount: s.bufferedAmount }, 'ws backpressure: dropping message for slow client');
    return false;
  }
  s.send(payload);
  return true;
}

const BID_STATUS: Record<BidErrorCode, number> = {
  INVALID: 400,
  NO_SUCH_LOT: 404,
  OUTBID: 409,
  DUPLICATE: 409,
  LOT_CLOSED: 409,
};

const MAX_MONEY = 1_000_000;

function isInt(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}
function asObject(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}
const MAX_PENDING = 1000;

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.status(status).send({ error: { code, message } });
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const { auction, bus, recorder, sellerKey } = deps;
  const now = deps.now ?? Date.now;
  const app: FastifyInstance = Fastify(deps.logger ? { loggerInstance: deps.logger } : { logger: false });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (status >= 500) {
      req.log.error({ err }, 'unhandled error');
      return fail(reply, 500, 'INTERNAL', 'Internal error');
    }
    return fail(reply, status, 'INVALID', 'Malformed request');
  });
  app.setNotFoundHandler((_req, reply) => fail(reply, 404, 'NOT_FOUND', 'Not found'));

  // Publish helper: false means the bus is down (caller answers 503).
  const publish = async (
    log: FastifyRequest['log'],
    subject: string,
    event: DemoEvent,
    msgId?: string,
  ): Promise<{ duplicate: boolean } | null> => {
    try {
      return await bus.publish(subject, event, msgId);
    } catch (err) {
      log.error({ err, subject }, 'bus publish failed');
      return null;
    }
  };
  const busDown = (reply: FastifyReply) => fail(reply, 503, 'BUS_UNAVAILABLE', 'Event bus unavailable, retry');

  // Accepted bids whose publish failed, keyed by Idempotency-Key, so a retry can re-publish.
  const unpublished = new Map<string, { subject: string; event: Extract<DemoEvent, { type: 'bid' }> }>();

  const sellerOnly = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!safeEqual(req.headers['x-seller-key'], sellerKey)) {
      return fail(reply, 401, 'UNAUTHORIZED', 'Seller key required');
    }
  };

  // --- WebSocket fan-out: only bus events reach clients ---
  const sockets = new Set<WebSocket>();
  bus.onEvent((event: DemoEvent) => {
    const payload = JSON.stringify(event);
    for (const s of sockets) sendIfWritable(s, payload, app.log);
  });

  // Heartbeat: ping each socket; one that has not ponged since the previous tick is terminated.
  const alive = new WeakMap<WebSocket, boolean>();
  const heartbeat = setInterval(() => {
    for (const s of sockets) {
      if (alive.get(s) === false) {
        s.terminate();
        sockets.delete(s);
        continue;
      }
      alive.set(s, false);
      try {
        s.ping();
      } catch {
        s.terminate();
        sockets.delete(s);
      }
    }
  }, deps.heartbeatMs ?? 30_000);
  heartbeat.unref();
  app.addHook('onClose', async () => {
    clearInterval(heartbeat);
  });

  const maxSockets = deps.maxSockets ?? DEFAULT_MAX_SOCKETS;
  void app.register(websocket, { options: { maxPayload: WS_MAX_PAYLOAD } });
  void app.register(async (inst) => {
    inst.get('/ws', { websocket: true }, (socket: WebSocket) => {
      if (sockets.size >= maxSockets) {
        socket.close(1013, 'try again later');
        return;
      }
      sockets.add(socket);
      alive.set(socket, true);
      socket.on('pong', () => alive.set(socket, true));
      const drop = () => sockets.delete(socket);
      socket.on('close', drop);
      socket.on('error', drop);
      socket.on('message', () => {});
      socket.send(JSON.stringify({ type: 'hello', state: auction.state(), serverNow: now() }));
    });
  });

  app.get('/api/health', async () => ({ data: { ok: true } }));
  app.get('/api/state', async () => ({ data: auction.state(), serverNow: now() }));

  app.post('/api/bids', async (req, reply) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.trim() === '' || key.length > 128) {
      return fail(reply, 400, 'INVALID', 'Idempotency-Key header required');
    }
    const b = asObject(req.body);
    const bidder = typeof b.bidder === 'string' ? b.bidder.trim() : '';
    if (typeof b.lotId !== 'string' || bidder === '' || bidder.length > 24) {
      return fail(reply, 400, 'INVALID', 'lotId and bidder required');
    }
    const at = now();
    const result = auction.placeBid({ lotId: b.lotId, amount: b.amount, bidder, idempotencyKey: key, now: at });
    if (!result.ok) {
      const pending = result.code === 'DUPLICATE' ? unpublished.get(key) : undefined;
      if (pending) {
        if (!(await publish(req.log, pending.subject, pending.event, key))) return busDown(reply);
        unpublished.delete(key);
        return { data: { accepted: true, highBid: pending.event.amount } };
      }
      return fail(reply, BID_STATUS[result.code], result.code, `Bid rejected: ${result.code}`);
    }
    const highBid = result.lot.highBid as number;
    const subject = `bids.${result.lot.id}`;
    const event = { type: 'bid', lotId: result.lot.id, amount: highBid, bidder, at } as const;
    const ack = await publish(req.log, subject, event, key);
    if (ack?.duplicate) {
      // A fresh bid whose key the broker already saw (key reuse across a restart within the dedupe
      // window): the publish was dropped and nobody was told. 503 would loop (retry -> DUPLICATE ->
      // same dropped republish), so re-publish once without a msgId so clients still hear the bid.
      req.log.warn({ key, subject }, 'bid publish deduplicated by broker; re-publishing without msgId');
      if (!(await publish(req.log, subject, event))) {
        unpublished.set(key, { subject, event });
        return busDown(reply);
      }
    } else if (!ack) {
      unpublished.set(key, { subject, event });
      if (unpublished.size > MAX_PENDING) {
        const oldest = unpublished.keys().next();
        if (!oldest.done) unpublished.delete(oldest.value);
      }
      return busDown(reply);
    }
    return { data: { accepted: true, highBid } };
  });

  app.post('/api/chat', async (req, reply) => {
    const b = asObject(req.body);
    const name = typeof b.name === 'string' ? b.name.trim().slice(0, 24).trim() : '';
    const text = typeof b.text === 'string' ? b.text.trim().slice(0, 280).trim() : '';
    if (name === '' || text === '') return fail(reply, 400, 'INVALID', 'name and text required');
    if (!(await publish(req.log, 'chat.main', { type: 'chat', name, text, at: now() }))) return busDown(reply);
    return { data: { sent: true } };
  });

  app.post('/api/lots', { preHandler: sellerOnly }, async (req, reply) => {
    const b = asObject(req.body);
    const title = typeof b.title === 'string' ? b.title.trim() : '';
    if (title === '' || title.length > 80) return fail(reply, 400, 'INVALID', 'title must be 1-80 chars');
    if (!isInt(b.startPrice, 1, MAX_MONEY) || !isInt(b.minIncrement, 1, MAX_MONEY)) {
      return fail(reply, 400, 'INVALID', 'startPrice and minIncrement must be integers 1-1000000');
    }
    const lot = auction.addLot({ title, startPrice: b.startPrice, minIncrement: b.minIncrement });
    if (!(await publish(req.log, 'lineup.current', { type: 'lot', lot }))) return busDown(reply);
    return { data: lot };
  });

  app.post('/api/timer', { preHandler: sellerOnly }, async (req, reply) => {
    const b = asObject(req.body);
    if (typeof b.lotId !== 'string' || !isInt(b.seconds, 5, 600)) {
      return fail(reply, 400, 'INVALID', 'lotId and integer seconds 5-600 required');
    }
    const lot = auction.startTimer(b.lotId, b.seconds, now());
    if (!lot || lot.endsAt === null) return fail(reply, 404, 'NO_SUCH_LOT', 'No such lot');
    if (!(await publish(req.log, `timer.${lot.id}`, { type: 'timer', lotId: lot.id, endsAt: lot.endsAt }))) {
      return busDown(reply);
    }
    return { data: lot };
  });

  async function setShow(live: boolean, reply: FastifyReply, log: FastifyRequest['log']) {
    auction.setLive(live);
    let recorderError = false;
    try {
      await (live ? recorder.start() : recorder.stop());
    } catch (err) {
      recorderError = true;
      log.warn({ err }, 'recorder unavailable');
    }
    if (!(await publish(log, 'show.state', { type: 'show', live }))) return busDown(reply);
    if (recorderError) {
      return reply.send({ data: { live }, error: { code: 'RECORDER_UNAVAILABLE', message: 'Recorder unavailable' } });
    }
    return reply.send({ data: { live } });
  }
  app.post('/api/show/start', { preHandler: sellerOnly }, (req, reply) => setShow(true, reply, req.log));
  app.post('/api/show/stop', { preHandler: sellerOnly }, (req, reply) => setShow(false, reply, req.log));

  return app;
}
