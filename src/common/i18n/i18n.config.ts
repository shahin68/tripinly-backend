import { join } from 'node:path';
import { AcceptLanguageResolver, I18nModule } from 'nestjs-i18n';
import { FALLBACK_LANGUAGE } from '../errors/all-exceptions.filter';

/** The 24 official EU languages, English first (decision log, 2026-12-26). */
export const SUPPORTED_LANGUAGES = [
  'en',
  'bg',
  'cs',
  'da',
  'de',
  'el',
  'es',
  'et',
  'fi',
  'fr',
  'ga',
  'hr',
  'hu',
  'it',
  'lt',
  'lv',
  'mt',
  'nl',
  'pl',
  'pt',
  'ro',
  'sk',
  'sl',
  'sv',
] as const;

/**
 * Translations live in i18n/<lang>/*.json at the repository root, next to src/
 * and dist/, so the same relative path works from both.
 */
export const I18N_PATH = join(__dirname, '..', '..', '..', 'i18n');

export const i18nModule = I18nModule.forRoot({
  fallbackLanguage: FALLBACK_LANGUAGE,
  fallbacks: Object.fromEntries(
    SUPPORTED_LANGUAGES.map((lang) => [`${lang}-*`, lang]),
  ),
  loaderOptions: {
    path: I18N_PATH,
    watch: false,
  },
  // Stage 2 adds a resolver for the signed-in user's saved locale after this one.
  resolvers: [AcceptLanguageResolver],
});
