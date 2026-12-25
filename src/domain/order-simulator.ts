import type { Ctx } from '../context.js';
import { advanceActiveOrders } from './orders.js';

export const ORDER_SIMULATOR_INTERVAL_MS = 1_000;

export function startOrderSimulator(
  ctx: Ctx,
  onError: (error: unknown) => void,
  intervalMs = ORDER_SIMULATOR_INTERVAL_MS,
) {
  let stopped = false;
  let inFlight: Promise<void> | null = null;
  const tick = () => {
    if (stopped) return Promise.resolve();
    if (inFlight) return inFlight;
    inFlight = advanceActiveOrders(ctx)
      .catch((error: unknown) => { onError(error); })
      .finally(() => { inFlight = null; });
    return inFlight;
  };
  const timer = setInterval(() => { void tick(); }, intervalMs);
  timer.unref();
  void tick();
  return {
    tick,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await inFlight;
    },
  };
}
