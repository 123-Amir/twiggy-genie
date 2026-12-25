import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { startOrderSimulator } from './domain/order-simulator.js';
import { buildApp } from './http/app.js';

const config = loadConfig();
const db = createDb(config.DATABASE_URL);
const frozen = config.CLOCK_OVERRIDE ? new Date(config.CLOCK_OVERRIDE) : null;
const ctx = { db, config, now: () => frozen ?? new Date() };
const app = buildApp(ctx, { logger: true });
if (frozen) app.log.warn(`Clock frozen at ${frozen.toISOString()} (CLOCK_OVERRIDE)`);

await app.listen({ port: config.PORT, host: config.HOST });
const simulator = startOrderSimulator(ctx, (error) => app.log.error({ err: error }, 'Order simulator tick failed'));
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void simulator.stop().then(() => app.close()).then(() => db.$disconnect()).then(() => process.exit(0))
      .catch((error: unknown) => {
        app.log.error({ err: error }, 'Graceful shutdown failed');
        process.exit(1);
      });
  });
}
