const maximumPurchase = 999999999999;
const maximumQuantity = 100000;

export function saleAmounts(unitPrice: number | undefined, quantityInput: string, discountInput: string, payment: string, receivedInput: string) {
  const integer = (value: string) => /^(0|[1-9][0-9]{0,11})$/.test(value) ? Number(value) : -1;
  const quantity = integer(quantityInput);
  const discount = integer(discountInput);
  const validQuantity = quantity > 0 && quantity <= maximumQuantity;
  const knownPrice = unitPrice != null && Number.isSafeInteger(unitPrice) && unitPrice >= 0 && unitPrice <= maximumPurchase;
  const exactSubtotal = knownPrice && validQuantity ? BigInt(unitPrice) * BigInt(quantity) : 0n;
  const exceedsMaximum = exactSubtotal > BigInt(maximumPurchase);
  const subtotal = exceedsMaximum ? 0 : Number(exactSubtotal);
  const total = Math.max(subtotal - Math.max(discount,0),0);
  const amount = payment === 'paid' ? total : payment === 'partial' ? Math.max(integer(receivedInput),0) : 0;
  const valid = knownPrice && validQuantity && !exceedsMaximum && discount >= 0 && discount <= subtotal &&
    (payment !== 'partial' || (amount > 0 && amount < total));
  return { subtotal, total, amount, balance: total-amount, exceedsMaximum, valid };
}

export function localTime(value?: string | null) {
  if (!value) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(value));
  const fields = Object.fromEntries(parts.map(({ type, value: part }) => [type, part]));
  return `${fields.year}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}`;
}

export const bogotaTimestamp = (value: string) => value ? `${value}:00-05:00` : null;

const minute = 60_000;

export function eventScheduleDefaults(start: string, end: string, now: number) {
  const startTime = Date.parse(bogotaTimestamp(start) ?? '');
  return {
    sales_from: Number.isFinite(startTime) ? localTime(new Date(Math.min(now, startTime - 60 * minute)).toISOString()) : '',
    sales_until: end,
    access_from: Number.isFinite(startTime) ? localTime(new Date(startTime - 30 * minute).toISOString()) : '',
    access_until: end,
  };
}

export function reservationEnd(start: string, eventEnd?: string) {
  const startsAt = Date.parse(bogotaTimestamp(start) ?? '');
  if (!Number.isFinite(startsAt)) return '';
  const endsAt = eventEnd ? Date.parse(eventEnd) : Infinity;
  return localTime(new Date(Math.min(startsAt + 120 * minute, endsAt > startsAt ? endsAt : Infinity)).toISOString());
}
