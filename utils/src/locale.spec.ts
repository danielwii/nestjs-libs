import {
  canonicalizeLocaleTag,
  DEFAULT_LOCALE,
  DISPLAY_LOCALES,
  formatPromptLanguageLabel,
  resolveDisplayLocale,
} from './locale';

import { describe, expect, it } from 'bun:test';

describe('canonicalizeLocaleTag', () => {
  it.each([
    ['en', 'en'],
    ['fr', 'fr'],
    ['en-US', 'en-US'],
    ['en-GB', 'en-GB'],
    ['  en-gb  ', 'en-GB'],
    ['zh-TW', 'zh-Hant-TW'],
    ['zh-HK', 'zh-Hant-HK'],
    ['zh-MO', 'zh-Hant-MO'],
    ['zh-CN', 'zh-Hans-CN'],
    ['zh-SG', 'zh-Hans-SG'],
    ['zh-Hans-TW', 'zh-Hans-TW'],
    ['zh-Hant-CN', 'zh-Hant-CN'],
    ['zh-Hans', 'zh-Hans'],
    ['zh-Hant', 'zh-Hant'],
    ['zh-Hant-TW-u-ca-roc', 'zh-Hant-TW'],
  ])('%p is %p', (raw, expected) => {
    expect(canonicalizeLocaleTag(raw)).toBe(expected);
  });

  it.each([
    ['Chinese without a script', ['zh', 'zh-US']],
    ['no real region', ['zh-ZZ', 'en-ZZ', 'en-XA', 'en-XB', 'en-QM', 'en-QZ', 'en-AA', 'en-AB']],
    ['no real script', ['en-Zzzz-US', 'en-Zyyy-US', 'en-Zinh-US', 'en-Zxxx-US', 'en-Xxxx-US', 'en-Qaaa-US']],
    ['no real language', ['xxx', 'xxx-US', 'und', 'mul', 'zxx', 'mis', 'qaa']],
    ['not BCP-47', ['en_US', 'x-foo', 'i-navajo', '', '   ', null, undefined]],
  ])('refuses %s', (_reason, tags) => {
    for (const tag of tags) expect({ tag, result: canonicalizeLocaleTag(tag) }).toEqual({ tag, result: null });
  });
});

describe('resolveDisplayLocale', () => {
  it.each([
    ['zh-Hant-TW', 'zh-Hant'],
    ['zh-Hant-HK', 'zh-Hant'],
    ['zh-Hant-MO', 'zh-Hant'],
    ['zh-Hans-CN', 'zh-Hans'],
    ['zh-Hans-SG', 'zh-Hans'],
    ['zh-Hans-TW', 'zh-Hans'],
    ['zh-Hant-CN', 'zh-Hant'],
    ['zh-TW', 'zh-Hant'],
    ['zh-HK', 'zh-Hant'],
    ['zh-MO', 'zh-Hant'],
    ['zh-CN', 'zh-Hans'],
    ['zh-SG', 'zh-Hans'],
    ['zh-Hans', 'zh-Hans'],
    ['zh-Hant', 'zh-Hant'],
    ['en', 'en'],
    ['en-GB', 'en'],
    ['  en-gb  ', 'en'],
    ['zh', undefined],
    ['zh-US', undefined],
    ['en-ZZ', undefined],
    ['fr', undefined],
  ] as const)('%p shows %p', (raw, expected) => {
    expect(resolveDisplayLocale(raw)).toBe(expected);
  });

  it('the default is one of the catalog locales, in this order', () => {
    expect(DISPLAY_LOCALES).toEqual(['en', 'zh-Hans', 'zh-Hant']);
    expect(DEFAULT_LOCALE).toBe('en');
  });
});

describe('formatPromptLanguageLabel', () => {
  it.each([
    ['en', 'English'],
    ['en-GB', 'English (en-GB)'],
    ['fr', 'French'],
    ['zh-Hans', 'Simplified Chinese'],
    ['zh-Hant', 'Traditional Chinese'],
    ['zh-TW', 'Traditional Chinese (zh-Hant-TW)'],
    ['zh-Hans-CN', 'Simplified Chinese (zh-Hans-CN)'],
    // Not tags: an older caller's own words, and stored values that do not say which Chinese
    ['中文', '中文'],
    ['English', 'English'],
    ['zh', 'zh'],
  ])('%p reads %p', (tag, expected) => {
    expect(formatPromptLanguageLabel(tag)).toBe(expected);
  });
});
