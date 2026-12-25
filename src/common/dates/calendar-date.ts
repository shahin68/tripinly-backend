/** Calendar dates (`YYYY-MM-DD`) are handled as UTC midnight `Date`s. */

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Parses a strict YYYY-MM-DD calendar date as UTC midnight, or null. */
export function parseCalendarDate(value: string): Date | null {
  const match = DATE_PATTERN.exec(value);
  if (!match) return null;
  const [, y, m, d] = match.map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d
    ? date
    : null;
}

export function toCalendarDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

/** Whole days from `from` to `to` (both calendar dates). */
export function daysBetween(from: Date, to: Date): number {
  return Math.round((to.getTime() - from.getTime()) / DAY_MS);
}

/**
 * A trip's days are locked once it has ended, the same day Explore counts it
 * as finished: from two days after its last day (UTC), so no time zone still
 * has it running. Then its dates can't change and days can't be added or
 * deleted (Shahin, 2026-12-25). A trip without dates never locks.
 */
export function tripDaysLocked(
  trip: { startDate: Date | null; endDate: Date | null },
  now: Date = new Date(),
): boolean {
  const end = trip.endDate ?? trip.startDate;
  return end !== null && toCalendarDate(addDays(end, 1)) < toCalendarDate(now);
}
