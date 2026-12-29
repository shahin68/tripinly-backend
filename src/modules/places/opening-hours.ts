/**
 * OSM `opening_hours` for people (Shahin, 2026-12-29): a schedule, or a text when any word or time of it isn't understood.
 * All or nothing, never a guess.
 */

/** Either a schedule or a text, in the reader's language. The apps only draw it. */
export type OpeningHours = { schedule: DayHours[] } | { text: string };

/** Days in a row with the same hours, more than one with a break. */
export interface DayHours {
  days: string;
  hours: string[];
}

/** A text of `opening-hours.json`. */
type Translate = (key: string, args?: Record<string, string>) => string;

type OpeningState = 'hours' | 'allDay' | 'open' | 'closed' | 'closedSeason';

interface OpeningTime {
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
// Not "12:00-17:00+" (17:00 or later): a plain 17:00 would be wrong.
const TIME_RANGE = `${TIME}(?:\\s*-\\s*${TIME}|\\+)`;
const RULE = new RegExp(
  `^(?:(${list(MONTH_RANGE)})\\s*:?\\s*)?(?:(${list(DAY_RANGE)})\\s*:?\\s*)?(${list(TIME_RANGE)}|off|closed|open|24/7)?$`,
);
/** A comma after a rule's hours that starts a new rule, not another date, day or time of the same one. */
const NEXT_RULE = new RegExp(
  `(?<=:\\d{2}|24/7|\\+|off|closed)\\s*,\\s*(?=${DAY}|PH|${MONTHS.join('|')})`,
);

/** The hours on [date] (rules for other months are left out), or null when they can't be read for sure. */
export function openingLines(text: string, date: Date): OpeningLine[] | null {
  const rules = parse(
    text.replace(/\b(?:off|closed|open)\b/gi, (it) => it.toLowerCase()),
  );
  if (!rules) return null;
  const now = rules.filter(
    ({ months }) => !months || months.some((range) => isInSeason(range, date)),
  );
  const week = DAYS.map((_, day) =>
    hoursOf(now.filter((rule) => appliesOn(rule, day))),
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

/** [text]'s hours on [date] in [lang]; null when it says nothing (`""`). */
export function openingHours(
  text: string,
  date: Date,
  lang: string,
  t: Translate,
): OpeningHours | null {
  const lines = openingLines(text, date);
  if (lines) return { schedule: schedule(lines, lang, t) };
  const words = localized(text, lang, t);
  return words ? { text: words } : null;
}

function schedule(
  lines: OpeningLine[],
  lang: string,
  t: Translate,
): DayHours[] {
  const names = dayNames(lang);
  const days = ({ fromDay, toDay }: OpeningLine) => {
    if (fromDay === null || toDay === null) return t('publicHolidays');
    if (fromDay === 1 && toDay === 7) return t('everyDay');
    const [from, to] = [names[fromDay - 1], names[toDay - 1]];
    return capitalized(from === to ? from : `${from} – ${to}`, lang);
  };
  return lines.map((line) => ({
    days: days(line),
    hours:
      line.state === 'hours'
        ? line.times.map(({ from, to }) =>
            to === null ? t('from', { time: from }) : `${from} – ${to}`,
          )
        : [t(line.state)],
  }));
}

/** OSM's words that a text gets in the reader's language, with their key in `opening-hours.json`. */
const WORDS: Record<string, string> = {
  '24/7': 'allDay',
  PH: 'publicHolidays',
  SH: 'schoolHolidays',
  off: 'closed',
  closed: 'closed',
  open: 'open',
  sunrise: 'sunrise',
  sunset: 'sunset',
  easter: 'easter',
};
/** A word in the text; a longer one ("Monday") is one of its own. */
const WORD = /24\/7|\p{L}+/gu;
const NOTE = /("[^"]*"?)/;

/**
 * OSM's text, a line for each part between ";" (or "||"). A part is put into the reader's language when all its words are
 * known, else it stays as written, "(sunset-01:00)" too; so does a note in quotes, without them.
 */
function localized(text: string, lang: string, t: Translate): string {
  const months = new Intl.DateTimeFormat(lang, {
    // The short ones are numbers in Bulgarian and Lithuanian.
    month: 'long',
    timeZone: 'UTC',
  });
  const names = new Map([
    ...dayNames(lang).map((name, day) => [DAYS[day], name] as const),
    ...MONTHS.map(
      (month, index) => [month, months.format(Date.UTC(2024, index))] as const,
    ),
    ...Object.entries(WORDS).map(
      ([word, key]) => [word, t(`words.${key}`)] as const,
    ),
  ]);
  // "Off" is common; days and months only as OSM writes them.
  const nameOf = (word: string) =>
    names.get(word) ?? names.get(word.toLowerCase());
  const translated = (part: string) =>
    part
      .replace(/(?<=[\p{L}\d])\s*-\s*(?=[\p{L}\d])/gu, ' – ')
      .replace(/\s*,\s*/g, ', ')
      .replace(WORD, (word) => nameOf(word) ?? word);
  return (text.match(/(?:"[^"]*"?|[^;"|])+/g) ?? [])
    .map((part) => {
      const pieces = part.split(NOTE);
      const isKnown = pieces.every(
        (piece, index) =>
          index % 2 === 1 ||
          (!piece.includes('(') && (piece.match(WORD) ?? []).every(nameOf)),
      );
      return pieces
        .map((piece, index) =>
          index % 2 === 1
            ? piece.replaceAll('"', '')
            : isKnown
              ? translated(piece)
              : piece,
        )
        .join('')
        .trim();
    })
    .filter((line) => /[\p{L}\d]/u.test(line))
    .map((line) => capitalized(line, lang))
    .join('\n');
}

/** Monday first: January 2024 starts on one. */
function dayNames(lang: string): string[] {
  const format = new Intl.DateTimeFormat(lang, {
    weekday: 'short',
    timeZone: 'UTC',
  });
  return DAYS.map((_, day) => format.format(Date.UTC(2024, 0, day + 1)));
}

const capitalized = (text: string, lang: string) =>
  text.charAt(0).toLocaleUpperCase(lang) + text.slice(1);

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
 * Hours that by OSM's rules mean something else than their writer most likely meant: "Mo-Fr 08:00-12:00; 13:00-17:00" (or
 * "; Mo 13:00-17:00") is a break but replaces the morning, and in "Apr-Sep Mo-Fr 09:00-18:00, Sa 09:00-14:00" the Saturday
 * is open all year.
 */
const isUnclear = (rule: Rule, before: Rule[]) =>
  rule.opens !== null &&
  ((!rule.months && before.some(({ months }) => months || !rule.days)) ||
    before.some((earlier) =>
      rule.adds
        ? // "24/7, Mo 10:00-12:00"
          earlier.opens !== null &&
          !(Array.isArray(earlier.opens) && Array.isArray(rule.opens))
        : isLikelyBreak(earlier, rule),
    ));

/** On a day both cover in the same season, at other times. */
const isLikelyBreak = (before: Rule, after: Rule) =>
  Array.isArray(before.opens) &&
  Array.isArray(after.opens) &&
  String(before.months) === String(after.months) &&
  DAYS.some((_, day) => appliesOn(before, day) && appliesOn(after, day)) &&
  merged([...before.opens, ...after.opens]).length >=
    before.opens.length + after.opens.length;

const appliesOn = ({ days }: Rule, day: number) =>
  !days || days.some((range) => covers(range, day));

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
