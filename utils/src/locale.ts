/** The locales closed catalogs are written in. */
export const DISPLAY_LOCALES = ['en', 'zh-Hans', 'zh-Hant'] as const;
export type DisplayLocale = (typeof DISPLAY_LOCALES)[number];
export const DEFAULT_LOCALE: DisplayLocale = 'en';

const languageNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
const scriptNames = new Intl.DisplayNames(['en'], { type: 'script', fallback: 'none' });
const regionNames = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });

// Codes that parse, and that Intl.DisplayNames may even name ("Unknown Region"), but identify no language, script or place
const NOT_A_LANGUAGE = /^(und|mul|zxx|mis|q[a-t][a-z])$/;
const NOT_A_SCRIPT = /^(Zzzz|Zyyy|Zinh|Zxxx)$/;
const NOT_A_REGION = /^(AA|Q[M-Z]|X[A-Z]|ZZ)$/;

const CHINESE_SCRIPT_BY_REGION: Readonly<Record<string, string>> = {
  TW: 'Hant',
  HK: 'Hant',
  MO: 'Hant',
  CN: 'Hans',
  SG: 'Hans',
};

/**
 * The canonical BCP-47 form of a language tag, keeping script and region, or `null` when it names no real language.
 * Chinese must say which script: `zh-TW` becomes `zh-Hant-TW`, while bare `zh` and `zh-US` are `null`, not a guess.
 */
export function canonicalizeLocaleTag(raw: string | null | undefined): string | null {
  const locale = parseLocale(raw);
  if (!locale) return null;
  const { language, script, region } = locale;
  if (NOT_A_LANGUAGE.test(language) || !languageNames.of(language)) return null;
  if (script && (NOT_A_SCRIPT.test(script) || !scriptNames.of(script))) return null;
  if (region && (NOT_A_REGION.test(region) || !regionNames.of(region))) return null;
  if (language !== 'zh' || script) return locale.toString();

  const impliedScript = region && CHINESE_SCRIPT_BY_REGION[region];
  return impliedScript ? `zh-${impliedScript}-${region}` : null;
}

/** `Intl.Locale` accepts neither `x-foo` nor an empty string; `_` is refused here because some engines take it. */
function parseLocale(raw: string | null | undefined): Intl.Locale | null {
  if (typeof raw !== 'string' || raw.includes('_')) return null;
  try {
    return new Intl.Locale(raw.trim());
  } catch {
    return null;
  }
}

/** The closed-catalog locale to show for a tag. Script decides, never region: `zh-Hans-TW` reads Simplified. */
export function resolveDisplayLocale(raw: string | null | undefined): DisplayLocale | undefined {
  const tag = canonicalizeLocaleTag(raw);
  if (!tag) return undefined;
  const { language, script } = new Intl.Locale(tag);
  return DISPLAY_LOCALES.find((locale) => locale === (language === 'zh' ? `zh-${script}` : language));
}

const CHINESE_NAMES: Readonly<Record<string, string | undefined>> = {
  'zh-Hans': 'Simplified Chinese',
  'zh-Hant': 'Traditional Chinese',
};

/**
 * How a prompt names a language: `Traditional Chinese (zh-Hant-TW)`, `English (en-GB)`, `French`. Anything that is not a
 * valid tag, such as `中文` from an older caller, is returned as it is.
 *
 * Only the base name comes from `Intl.DisplayNames`. Its names for scripts and regions depend on the machine (macOS says
 * "Chinese, Simplified (China mainland)"), and a prompt must not.
 */
export function formatPromptLanguageLabel(tag: string): string {
  const canonical = canonicalizeLocaleTag(tag);
  if (!canonical) return tag;
  const { language, script } = new Intl.Locale(canonical);
  const chinese = CHINESE_NAMES[`${language}-${script}`];
  const name = chinese ?? languageNames.of(language) ?? language;
  return canonical === (chinese ? `${language}-${script}` : language) ? name : `${name} (${canonical})`;
}
