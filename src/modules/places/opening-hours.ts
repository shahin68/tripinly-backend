/**
 * OSM `opening_hours` as lines for people, Monday to Sunday, days in a row with the same hours on one line (Shahin,
 * 2026-12-29). Reads the common patterns only: null for anything else (notes, school holidays, sunrise, typos), where
 * the apps show OSM's own text. Never guesses.
 */

export const OPENING_STATES = [
  'hours',
  'allDay',
  'open',
  'closed',
  'closedSeason',
] as const;
export type OpeningState = (typeof OPENING_STATES)[number];

export interface OpeningTime {
  from: string;
  to: string | null;
}

export interface OpeningLine {
  fromDay: number | null;
  toDay: number | null;
  state: OpeningState;
  times: OpeningTime[];
}

type Hours = Pick<OpeningLine, 'state' | 'times'>;
/** Minutes since midnight, the end past 1440 when it is after midnight, null when it is open-ended. */
type Span = [from: number, to: number | null];

interface Rule {
  /** After a comma: adds to the day's hours, where a rule after ";" replaces them. */
  adds: boolean;
  months: string[] | null;
  days: string[] | null;
  /** null: closed. */
  opens: 'allDay' | 'open' | Span[] | null;
}

const DAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
const DAY_MINUTES = 24 * 60;
const WEEK_MS = 7 * DAY_MINUTES * 60 * 1000;
/** 2024's, the leap year [isUnderAWeek] counts in. */
const YEAR_MS = 366 * DAY_MINUTES * 60 * 1000;

const list = (item: string) => `${item}(?:\\s*,\\s*${item})*`;
const DAY = `(?:${DAYS.join('|')})`;
// Public holidays are no end of a range: "Mo-PH" is a typo.
const DAY_RANGE = `(?:PH(?!\\s*-)|${DAY}(?:\\s*-\\s*${DAY})?)`;
// "Mar-Nov 11:30" is no "Nov 11".
const MONTH = `(?:${MONTHS.join('|')})(?:\\s+\\d{1,2}(?![:\\d]))?`;
const MONTH_RANGE = `${MONTH}(?:\\s*-\\s*${MONTH})?`;
const TIME = '\\d{1,2}:\\d{2}';
const TIME_RANGE = `${TIME}(?:\\s*-\\s*${TIME}\\+?|\\+)`;
const RULE = new RegExp(
  `^(?:(${list(MONTH_RANGE)})\\s*:?\\s*)?(?:(${list(DAY_RANGE)})\\s*:?\\s*)?(${list(TIME_RANGE)}|off|closed|open|24/7)?$`,
);
/** A comma after a rule's hours that starts a new rule, not another date, day or time of the same one. */
const NEXT_RULE = new RegExp(
  `(?<=:\\d{2}|24/7|\\+|off|closed)\\s*,\\s*(?=${DAY}|PH|${MONTHS.join('|')})`,
);

/** The hours on [date] (rules for other months are left out), or null when they can't be read for sure. Never throws. */
export function openingLines(
  text: string | undefined,
  date: Date,
): OpeningLine[] | null {
  try {
    return text ? linesOf(text, date) : null;
  } catch {
    return null;
  }
}

function linesOf(text: string, date: Date): OpeningLine[] | null {
  const rules = parse(text);
  if (!rules) return null;
  const now = rules.filter(
    ({ months }) => !months || months.some((range) => isInSeason(range, date)),
  );
  const week = DAYS.map((_, day) =>
    hoursOf(
      now.filter(({ days }) => !days || days.some((it) => covers(it, day))),
    ),
  );

  const holidays = hoursOf(now.filter(({ days }) => days?.includes('PH')));
  if (week.every((hours) => !hours || hours.state === 'closed')) {
    const opensLater = rules.some(
      ({ opens, days }) => opens && days?.every((it) => it === 'PH') !== true,
    );
    // "PH off" or "Su off" alone doesn't say what the other days are.
    if (!opensLater && week.includes(null)) return null;
    if (holidays && holidays.state !== 'closed') return null;
    const state = opensLater ? 'closedSeason' : 'closed';
    return [{ fromDay: 1, toDay: 7, state, times: [] }];
  }

  const lines: OpeningLine[] = [];
  week.forEach((hours, index) => {
    const { state, times } = hours ?? { state: 'closed', times: [] };
    const last = lines.at(-1);
    if (last && sameHours(last, { state, times })) last.toDay = index + 1;
    else lines.push({ fromDay: index + 1, toDay: index + 1, state, times });
  });
  return holidays
    ? [...lines, { fromDay: null, toDay: null, ...holidays }]
    : lines;
}

function parse(text: string): Rule[] | null {
  const rules: Rule[] = [];
  for (const part of text.trim().split(/\s*;\s*/)) {
    if (!part) continue;
    for (const [index, piece] of part.split(NEXT_RULE).entries()) {
      const rule = parseRule(piece.trim(), index > 0);
      if (!rule || isUnclear(rule, rules)) return null;
      rules.push(rule);
    }
  }
  return rules.length > 0 ? rules : null;
}

/**
 * Hours that by OSM's rules mean something else than their writer most likely meant: "Mo-Fr 08:00-12:00; 13:00-17:00" is a
 * break but replaces the morning, and in "Apr-Sep Mo-Fr 09:00-18:00, Sa 09:00-14:00" the Saturday is open all year.
 */
const isUnclear = (rule: Rule, before: Rule[]) =>
  rule.opens !== null &&
  !rule.months &&
  before.some(({ months }) => months || !rule.days);

function parseRule(text: string, adds: boolean): Rule | null {
  const match = text ? RULE.exec(text) : null;
  if (!match) return null;
  const [, months, days, hours] = match;
  const opens = parseHours(hours);
  const seasons = months?.split(/\s*,\s*/) ?? null;
  if (opens === undefined || seasons?.some(isUnderAWeek)) return null;
  return { adds, months: seasons, days: days?.split(/\s*,\s*/) ?? null, opens };
}

/** undefined: times that can't be right. */
function parseHours(hours: string | undefined): Rule['opens'] | undefined {
  if (hours === 'off' || hours === 'closed') return null;
  if (hours === '24/7') return 'allDay';
  if (!hours || hours === 'open') return 'open';
  const spans: Span[] = [];
  for (const range of hours.split(/\s*,\s*/)) {
    const [from, to] = range
      .replace('+', '')
      .split(/\s*-\s*/)
      .map(minutes);
    if (from >= DAY_MINUTES || Number.isNaN(from) || Number.isNaN(to))
      return undefined;
    if (to === undefined) spans.push([from, null]);
    else if (to > from) spans.push([from, to]);
    // "00:00-00:00" is the whole day, "08:00-08:00" a typo.
    else if (to < from || from === 0) spans.push([from, to + DAY_MINUTES]);
    else return undefined;
  }
  return spans;
}

function minutes(time: string): number {
  const [hour, minute] = time.split(':').map(Number);
  return hour <= 30 && minute < 60 ? hour * 60 + minute : NaN;
}

/** What the rules that apply to one day say together, or null when none does. */
function hoursOf(rules: Rule[]): Hours | null {
  let opens: Rule['opens'] | undefined;
  for (const rule of rules) {
    opens =
      rule.adds && Array.isArray(opens) && Array.isArray(rule.opens)
        ? [...opens, ...rule.opens]
        : rule.opens;
  }
  if (opens === undefined) return null;
  if (opens === null) return { state: 'closed', times: [] };
  if (!Array.isArray(opens)) return { state: opens, times: [] };
  const spans = merged(opens);
  if (spans.some(([from, to]) => from === 0 && (to ?? 0) >= DAY_MINUTES))
    return { state: 'allDay', times: [] };
  return {
    state: 'hours',
    times: spans.map(([from, to]) => ({
      from: clock(from),
      to: to === null ? null : clock(to),
    })),
  };
}

/** In order, overlapping ones as one. */
function merged(spans: Span[]): Span[] {
  const result: Span[] = [];
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = result.at(-1);
    if (last && (last[1] === null || from <= last[1])) {
      last[1] = last[1] === null || to === null ? null : Math.max(last[1], to);
    } else result.push([from, to]);
  }
  return result;
}

const clock = (time: number) =>
  `${pad(Math.floor(time / 60) % 24)}:${pad(time % 60)}`;
const pad = (value: number) => String(value).padStart(2, '0');

const sameHours = (a: Hours, b: Hours) =>
  a.state === b.state && JSON.stringify(a.times) === JSON.stringify(b.times);

/** Whether "Mo", "Mo-Fr" or "Fr-Mo" covers the day (0 is Monday). */
function covers(range: string, day: number): boolean {
  const [from, to = from] = range
    .split(/\s*-\s*/)
    .map((it) => DAYS.indexOf(it));
  if (from < 0 || to < 0) return false;
  return from <= to ? day >= from && day <= to : day >= from || day <= to;
}

/** "Apr-Oct", "Apr 01-Dec 20", "Nov-Mar" or "May" as the first and last day, month * 100 + day. */
function season(range: string): [from: number, to: number] {
  const [from, to = from] = range.split(/\s*-\s*/);
  const at = (point: string, fallback: number) =>
    (MONTHS.indexOf(point.slice(0, 3)) + 1) * 100 +
    (Number(point.slice(3)) || fallback);
  return [at(from, 1), at(to, 31)];
}

function isInSeason(range: string, date: Date): boolean {
  const [from, to] = season(range);
  const day = (date.getUTCMonth() + 1) * 100 + date.getUTCDate();
  return from <= to ? day >= from && day <= to : day >= from || day <= to;
}

/** A few days ("Dec 24 off") change one week only, which lines of weekdays can't say. */
function isUnderAWeek(range: string): boolean {
  const [from, to] = season(range).map((it) =>
    Date.UTC(2024, Math.floor(it / 100) - 1, it % 100),
  );
  return (to - from + YEAR_MS) % YEAR_MS < WEEK_MS;
}
