const IST_OFFSET_MINUTES = 330; // all six dataset cities are in India (no DST)

function parse(hours: string): [number, number] {
  const m = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(hours);
  if (!m) throw new Error(`Invalid open_hours: ${hours}`);
  return [Number(m[1]) * 60 + Number(m[2]), Number(m[3]) * 60 + Number(m[4])];
}

/** Opening time is inclusive, closing time exclusive. Handles windows past midnight. */
export function withinHours(hours: string, now: Date): boolean {
  const [open, close] = parse(hours);
  const t = (now.getUTCHours() * 60 + now.getUTCMinutes() + IST_OFFSET_MINUTES) % 1440;
  return open < close ? t >= open && t < close : t >= open || t < close;
}

export const isAcceptingOrders = (r: { isOpen: boolean; openHours: string }, now: Date): boolean =>
  r.isOpen && withinHours(r.openHours, now);
