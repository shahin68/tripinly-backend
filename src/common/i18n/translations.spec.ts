import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ERROR_CODES } from '../errors/error-codes';
import { I18N_PATH, SUPPORTED_LANGUAGES } from './i18n.config';

describe('error translations', () => {
  it.each(SUPPORTED_LANGUAGES)(
    '%s has a non-empty message for every error code',
    (lang) => {
      const messages = JSON.parse(
        readFileSync(join(I18N_PATH, lang, 'errors.json'), 'utf8'),
      ) as Record<string, string>;
      const missing = ERROR_CODES.filter((code) => !messages[code]?.trim());
      expect(missing).toEqual([]);
      expect(Object.keys(messages).sort()).toEqual([...ERROR_CODES].sort());
    },
  );
});

const PLURAL_FORMS = new Set(['zero', 'one', 'two', 'few', 'many', 'other']);
const FILES = readdirSync(join(I18N_PATH, 'en')).filter((f) =>
  f.endsWith('.json'),
);

/** An object of CLDR plural forms ({ one, other }), resolved by count. */
function isPlural(value: unknown): value is Record<string, string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.keys(value).length > 0 &&
    Object.keys(value).every((key) => PLURAL_FORMS.has(key))
  );
}

/** Every text in a file by key path; a plural object is one entry with its forms. */
function entries(
  value: unknown,
  prefix = '',
): [string, string | Record<string, string>][] {
  if (typeof value === 'string' || isPlural(value)) return [[prefix, value]];
  return Object.entries(value as Record<string, unknown>).flatMap(
    ([key, child]) => entries(child, prefix ? `${prefix}.${key}` : key),
  );
}

const read = (lang: string, file: string) =>
  new Map(
    entries(JSON.parse(readFileSync(join(I18N_PATH, lang, file), 'utf8'))),
  );

const placeholders = (text: string) =>
  [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

const texts = (value: string | Record<string, string>) =>
  typeof value === 'string' ? [value] : Object.values(value);

/** Typos we had before: a stray slash, double spaces, spaces at the ends, ... */
const TYPOS: [RegExp, string][] = [
  [/^\s|\s$/, 'space at the start or end'],
  [/ {2,}/, 'double space'],
  [/^\/|\/$|\S\/\s|\s\/\S|\/\//, 'stray slash'],
  [/ [,.!?:](?!\.)/, 'space before punctuation'],
  [/;/, 'semicolon'],
  [/(^|[^\p{L}])(\p{L}{2,})\s+\2(?!\p{L})/iu, 'word written twice'],
  [/\.\.(?!\.)|,,/, 'doubled punctuation'],
];

describe.each(FILES)('%s translations', (file) => {
  const english = read('en', file);

  it.each(SUPPORTED_LANGUAGES)('%s has the same texts as English', (lang) => {
    expect([...read(lang, file).keys()].sort()).toEqual(
      [...english.keys()].sort(),
    );
  });

  it.each(SUPPORTED_LANGUAGES)(
    '%s uses the same placeholders as English',
    (lang) => {
      const wrong: string[] = [];
      for (const [key, value] of read(lang, file)) {
        const source = english.get(key);
        if (source === undefined) continue;
        const wanted = [...new Set(texts(source).flatMap(placeholders))];
        if (typeof value === 'string') {
          if (
            placeholders(value).join() !== placeholders(source as string).join()
          )
            wrong.push(`${key}: ${placeholders(value).join()}`);
        } else {
          // A form like "one" may spell the number out instead of {count}.
          const extra = texts(value)
            .flatMap(placeholders)
            .filter((name) => !wanted.includes(name));
          if (extra.length) wrong.push(`${key}: ${extra.join()}`);
        }
      }
      expect(wrong).toEqual([]);
    },
  );

  it.each(SUPPORTED_LANGUAGES)(
    '%s has every plural form its language needs',
    (lang) => {
      const needed = new Intl.PluralRules(lang).resolvedOptions()
        .pluralCategories;
      const wrong = [...read(lang, file)]
        .filter(([, value]) => typeof value !== 'string')
        .filter(([, value]) =>
          needed.some((form) => !(form in (value as Record<string, string>))),
        )
        .map(([key]) => key);
      expect(wrong).toEqual([]);
    },
  );

  it.each(SUPPORTED_LANGUAGES)('%s has no typos', (lang) => {
    const found: string[] = [];
    for (const [key, value] of read(lang, file)) {
      for (const text of texts(value)) {
        if (!text.trim()) found.push(`${key}: empty`);
        for (const [pattern, label] of TYPOS) {
          if (pattern.test(text)) found.push(`${key}: ${label}: ${text}`);
        }
      }
    }
    expect(found).toEqual([]);
  });
});
