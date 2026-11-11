import { connect, nanos, type NatsConnection } from '@nats-io/transport-node';
import { jetstream, jetstreamManager, type JetStreamManager, DeliverPolicy, JetStreamApiCodes, JetStreamApiError, RetentionPolicy, StorageType } from '@nats-io/jetstream';
import type { Lot } from './auction.js';

export type DemoEvent =
  | { type: 'bid'; lotId: string; amount: number; bidder: string; at: number }
  | { type: 'chat'; name: string; text: string; at: number }
  | { type: 'lot'; lot: Lot }
  | { type: 'timer'; lotId: string; endsAt: number }
  | { type: 'show'; live: boolean };

export interface Bus {
  /** Resolves with the broker's duplicate flag (true: dropped by msgId dedupe, nobody was notified). */
  publish(subject: string, event: DemoEvent, msgId?: string): Promise<{ duplicate: boolean }>;
  onEvent(handler: (event: DemoEvent) => void): void;
  close(): Promise<void>;
}

export const STREAM_NAME = 'DEMO';
export const STREAM_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const STREAM_MAX_BYTES = 512 * 1024 * 1024;
export const STREAM_SUBJECTS = ['bids.>', 'chat.>', 'lineup.>', 'timer.>', 'show.>'];

/** In-process bus for tests: delivers synchronously, no dedupe. */
export function createMemoryBus(): Bus {
  const handlers: Array<(event: DemoEvent) => void> = [];
  return {
    async publish(_subject, event) {
      for (const h of handlers) h(event);
      return { duplicate: false };
    },
    onEvent(handler) {
      handlers.push(handler);
    },
    async close() {
      handlers.length = 0;
    },
  };
}

export function streamConfig() {
  return {
    name: STREAM_NAME,
    subjects: STREAM_SUBJECTS,
    retention: RetentionPolicy.Limits,
    storage: StorageType.File,
    duplicate_window: nanos(2 * 60 * 1000),
    max_age: nanos(STREAM_MAX_AGE_MS),
    max_bytes: STREAM_MAX_BYTES,
  };
}

export function isStreamNotFound(err: unknown): boolean {
  return err instanceof JetStreamApiError && (err.code === JetStreamApiCodes.StreamNotFound || err.status === 404);
}

type StreamCfg = Parameters<JetStreamManager['streams']['add']>[0];
/** Update the stream, creating it only when it does not exist; any other error propagates. */
export async function ensureStream(
  jsm: { streams: { update: (name: string, cfg: StreamCfg) => Promise<unknown>; add: (cfg: StreamCfg) => Promise<unknown> } },
  cfg: StreamCfg,
): Promise<void> {
  try {
    await jsm.streams.update(cfg.name as string, cfg);
  } catch (err) {
    if (!isStreamNotFound(err)) throw err;
    await jsm.streams.add(cfg);
  }
}

export async function createNatsBus(url: string): Promise<Bus> {
  const nc: NatsConnection = await connect({ servers: url, maxReconnectAttempts: -1 });
  const jsm = await jetstreamManager(nc);
  await ensureStream(jsm, streamConfig());
  const js = jetstream(nc);
  const handlers: Array<(event: DemoEvent) => void> = [];

  const consumer = await js.consumers.get(STREAM_NAME, { deliver_policy: DeliverPolicy.New });
  const messages = await consumer.consume();
  const pump = (async () => {
    for await (const m of messages) {
      let event: DemoEvent;
      try {
        event = m.json<DemoEvent>();
      } catch {
        continue;
      }
      for (const h of handlers) {
        try {
          h(event);
        } catch {
          // a failing handler must not stop the consumer
        }
      }
    }
  })();
  // Surface unexpected consumer termination instead of swallowing it.
  pump.catch((err: unknown) => {
    process.stderr.write(`nats consumer stopped: ${String(err)}\n`);
  });

  return {
    async publish(subject, event, msgId) {
      const ack = await js.publish(subject, JSON.stringify(event), msgId ? { msgID: msgId } : undefined);
      return { duplicate: ack.duplicate === true };
    },
    onEvent(handler) {
      handlers.push(handler);
    },
    async close() {
      await messages.close();
      await nc.drain();
    },
  };
}
