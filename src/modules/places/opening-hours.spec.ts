import { type OpeningLine, openingLines } from './opening-hours';

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** The lines in short: "Mon-Fri 09:00-18:00". */
function show(text: string, date = '2026-12-29'): string[] | null {
  const day = (line: OpeningLine) =>
    line.fromDay === null || line.toDay === null
      ? 'PH'
      : line.fromDay === line.toDay
        ? DAYS[line.fromDay - 1]
        : `${DAYS[line.fromDay - 1]}-${DAYS[line.toDay - 1]}`;
  return (
    openingLines(text, new Date(date))?.map((line) =>
      [
        day(line),
        line.state === 'hours'
          ? line.times
              .map(({ from, to }) => (to ? `${from}-${to}` : `${from}+`))
              .join(',')
          : line.state,
      ].join(' '),
    ) ?? null
  );
}

describe('openingLines', () => {
  it.each([
    [
      'Mo-Fr 05:00-14:00; Sa 05:00-12:00; PH off',
      ['Mon-Fri 05:00-14:00', 'Sat 05:00-12:00', 'Sun closed', 'PH closed'],
    ],
    [
      'Fr 08:30-15:30; Mo-We 12:00-15:30; Th 08:30-15:30',
      ['Mon-Wed 12:00-15:30', 'Thu-Fri 08:30-15:30', 'Sat-Sun closed'],
    ],
    ['24/7', ['Mon-Sun allDay']],
    ['00:00-24:00; Su off', ['Mon-Sat allDay', 'Sun closed']],
    ['Mo-Su 00:00-00:00', ['Mon-Sun allDay']],
    ['9:00-18:00', ['Mon-Sun 09:00-18:00']],
    ['Mo-Fr', ['Mon-Fri open', 'Sat-Sun closed']],
    ['closed', ['Mon-Sun closed']],
    ['Mo-Su off', ['Mon-Sun closed']],
    // The week's end wraps, and a later rule replaces the day.
    [
      'Fr-Mo 09:00-12:00; Fr 15:00-17:00',
      [
        'Mon 09:00-12:00',
        'Tue-Thu closed',
        'Fri 15:00-17:00',
        'Sat-Sun 09:00-12:00',
      ],
    ],
    // A comma adds to the day.
    [
      'Mo-Tu 12:00-13:45, Tu 19:00-21:00',
      ['Mon 12:00-13:45', 'Tue 12:00-13:45,19:00-21:00', 'Wed-Sun closed'],
    ],
    [
      'Mo-Fr 05:30-23:00, Fr,Sa 05:30-23:30',
      ['Mon-Thu 05:30-23:00', 'Fri-Sat 05:30-23:30', 'Sun closed'],
    ],
    [
      'Mo-Fr 07:15-13:30,15:30-20:00; PH,Sa,Su off',
      ['Mon-Fri 07:15-13:30,15:30-20:00', 'Sat-Sun closed', 'PH closed'],
    ],
    ['Fr-Su 09:00+', ['Mon-Thu closed', 'Fri-Sun 09:00+']],
    ['Mo-Su 12:00-17:00+', ['Mon-Sun 12:00-17:00']],
    ['Mo-Su 17:00-02:00', ['Mon-Sun 17:00-02:00']],
  ])('reads %s', (text, lines) => {
    expect(show(text)).toEqual(lines);
  });

  it('shows only the hours of the day asked for', () => {
    const seasons = 'Apr-Oct: Mo-Su 10:00-19:00; Nov-Mar Mo-Su 10:00-16:00';
    expect(show(seasons, '2027-07-14')).toEqual(['Mon-Sun 10:00-19:00']);
    expect(show(seasons, '2027-02-01')).toEqual(['Mon-Sun 10:00-16:00']);
    // "Nov 11" is no date here.
    expect(show('Mar-Nov 11:30-24:00', '2027-11-20')).toEqual([
      'Mon-Sun 11:30-00:00',
    ]);
    expect(
      show('Jan 01-Mar 31,Nov 01-Dec 31 Mo-Su 10:00-16:00', '2027-02-01'),
    ).toEqual(['Mon-Sun 10:00-16:00']);
    expect(show('Apr 15-Oct 10 08:00-20:00', '2027-10-10')).toEqual([
      'Mon-Sun 08:00-20:00',
    ]);
  });

  it('says closed for the season outside it', () => {
    const summer = 'Apr 15-Oct 10 08:00-20:00';
    expect(show(summer, '2027-10-11')).toEqual(['Mon-Sun closedSeason']);
    expect(
      show('Mo-Su 10:00-18:00; Jan 1-Feb 28, Nov 1-Dec 31 off', '2027-01-15'),
    ).toEqual(['Mon-Sun closedSeason']);
    expect(show('Mo-Fr 09:00-17:00; Dec 20-Jan 06 off')).toEqual([
      'Mon-Sun closedSeason',
    ]);
  });

  it.each([
    '',
    '""',
    '0/7',
    'sunrise-sunset',
    'Mo-Fr 06:00-23:30; Su 08:00-20:00 "niedziele handlowe"',
    'SH Mo-Fr 09:00-12:00',
    'Mo-Fr 25:00-26:00',
    'Mo-Fr 08:60-12:00',
    'Fr 08:00-08:00',
    // Most likely a lunch break, but by OSM's rules it replaces the morning.
    'Mo-Fr 08:00-12:00; 13:30-17:00',
    '08:00-12:00; 13:30-17:00',
    'Apr-Oct 08:00-12:00; 13:30-17:00',
    // By OSM's rules this Saturday is open all year.
    'Apr-Sep Mo-Fr 09:00-18:00, Sa 09:00-14:00',
    'Apr-Sep Mo-Fr 09:00-18:00; Sa 09:00-14:00; Oct-Mar Mo-Fr 09:00-17:00',
    'Mo-PH 09:00-18:00',
    'Mo-Sa 08:00-20:00; PH-Su 10:00-14:00',
    'Apr 1-Oct 31, Mo-Fr 10:00-18:00',
    'Mo-Su off; PH 10:00-12:00',
    // The other days are unknown.
    'PH off',
    'Su off',
    'PH 10:00-12:00',
    // A few days can't be said in weekdays.
    'Mo-Fr 09:00-17:00; Dec 24 off',
    'Mo-Fr 09:00-17:00; Dec 28-Jan 01 off',
  ])("leaves %j to OSM's text", (text) => {
    expect(show(text)).toBeNull();
  });

  it('has none without a text', () => {
    expect(openingLines(undefined, new Date())).toBeNull();
  });
});
