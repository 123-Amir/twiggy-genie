export const FLOW = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;
export type FlowStatus = (typeof FLOW)[number];

/**
 * Deterministic schedule in minutes after placement. Delivery lands exactly at
 * prep + travel. `speed` compresses time for demos (60 = one minute per second).
 */
export function schedule(placedAt: Date, prep: number, travel: number, speed = 1) {
  const offsets = [0, 1, 2, prep, prep + travel];
  return FLOW.map((status, i) => ({
    status,
    at: new Date(placedAt.getTime() + (offsets[i]! * 60_000) / speed),
  }));
}

export const reached = (placedAt: Date, prep: number, travel: number, now: Date, speed = 1) =>
  schedule(placedAt, prep, travel, speed).filter((s) => s.at <= now);

export const CANCELLABLE: readonly string[] = ['PLACED', 'ACCEPTED'];
