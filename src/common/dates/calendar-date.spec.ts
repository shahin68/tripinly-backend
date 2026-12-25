import { parseCalendarDate, tripDaysLocked } from './calendar-date';

describe('tripDaysLocked', () => {
  const day = (value: string) => parseCalendarDate(value);
  const at = (iso: string) => new Date(iso);

  it('locks from two days after the last day, as Explore counts finished trips', () => {
    const trip = { startDate: day('2026-12-20'), endDate: day('2026-12-22') };
    expect(tripDaysLocked(trip, at('2026-12-23T23:59:59Z'))).toBe(false);
    expect(tripDaysLocked(trip, at('2026-12-24T00:00:00Z'))).toBe(true);
  });

  it('uses the start date when there is no end date', () => {
    const trip = { startDate: day('2026-12-20'), endDate: null };
    expect(tripDaysLocked(trip, at('2026-12-21T12:00:00Z'))).toBe(false);
    expect(tripDaysLocked(trip, at('2026-12-22T00:00:00Z'))).toBe(true);
  });

  it('never locks a trip without dates', () => {
    expect(
      tripDaysLocked({ startDate: null, endDate: null }, at('2099-01-01')),
    ).toBe(false);
  });
});
