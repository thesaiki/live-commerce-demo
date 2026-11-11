import { pino } from 'pino';
import { Auction } from './auction.js';
import { createMemoryBus, createNatsBus, type Bus } from './bus.js';
import { createNoopRecorder, createOmeRecorder } from './recorder.js';
import { buildServer } from './server.js';

const logger = pino({ level: process.env.LOG_LEVEL ?? 'info' });

async function main(): Promise<void> {
  const sellerKey = process.env.SELLER_KEY;
  if (!sellerKey) {
    logger.fatal('SELLER_KEY is required');
    process.exit(1);
  }
  const port = Number(process.env.PORT ?? 8080);
  const natsUrl = process.env.NATS_URL;
  const omeUrl = process.env.OME_API_URL;

  let bus: Bus;
  if (natsUrl) {
    bus = await createNatsBus(natsUrl);
  } else if (process.env.ALLOW_MEMORY_BUS === '1') {
    logger.warn('NATS_URL unset and ALLOW_MEMORY_BUS=1: using in-memory bus (single process, no persistence)');
    bus = createMemoryBus();
  } else {
    logger.fatal('NATS_URL is required (set ALLOW_MEMORY_BUS=1 to use the in-memory bus for local dev)');
    process.exit(1);
  }
  const recorder = omeUrl
    ? createOmeRecorder({ baseUrl: omeUrl, accessToken: process.env.OME_ACCESS_TOKEN ?? '' })
    : createNoopRecorder();

  const app = buildServer({ auction: new Auction(), bus, recorder, sellerKey, logger });
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const timer = setTimeout(() => {
      logger.error('shutdown timed out after 5s');
      process.exit(1);
    }, 5000);
    timer.unref();
    try {
      await app.close();
      await bus.close();
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'shutdown failed');
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
  await app.listen({ port, host: '0.0.0.0' });
}

main().catch((err: unknown) => {
  logger.fatal({ err }, 'startup failed');
  process.exit(1);
});
