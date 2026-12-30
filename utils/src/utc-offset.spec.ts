import { isFixedOffsetZone, parseUtcOffsetMinutes } from './utc-offset';

import { describe, expect, it } from 'bun:test';

describe('parseUtcOffsetMinutes', () => {
  it.each([
    ['UTC+8', 480],
    ['UTC-5', -300],
    ['GMT+08:00', 480],
    ['GMT-05:30', -330],
    ['utc+05:45', 345],
    ['UTC+0530', 330],
    ['UTC+14', 840],
    ['+08:00', 480],
    ['-03:30', -210],
    [' UTC+9 ', 540],
  ])('%s -> %i minutes', (text, minutes) => {
    expect(parseUtcOffsetMinutes(text)).toBe(minutes);
  });

  it.each([
    undefined,
    null,
    '',
    ' ',
    'UTC',
    'GMT',
    'Asia/Tokyo',
    'Etc/GMT+8',
    'UTC+15',
    'UTC+8:60',
    'UTC+',
    '8',
    'UTC+8:5',
  ])('%p is not a spelled offset', (text) => {
    expect(parseUtcOffsetMinutes(text)).toBeNull();
  });
});

const ZERO_OFFSET_NAMES = ['UTC', 'GMT', 'GMT0', 'GMT+0', 'GMT-0', 'UCT', 'Universal', 'Zulu', 'Greenwich'];

/** The whole contract, written out from the IANA names rather than from the pattern. */
const FIXED_OFFSET_NAMES = [
  ...ZERO_OFFSET_NAMES,
  ...ZERO_OFFSET_NAMES.map((name) => `Etc/${name}`),
  ...Array.from({ length: 12 }, (_, index) => `Etc/GMT+${index + 1}`),
  ...Array.from({ length: 14 }, (_, index) => `Etc/GMT-${index + 1}`),
];

/** Strings next to a name, where a loosened pattern lets something in: one character off, or a part repeated. */
function nearMisses(name: string): string[] {
  const alphabet = [...new Set(`${FIXED_OFFSET_NAMES.join('')}0123456789x. `)];
  const oneCharacterOff = Array.from({ length: name.length + 1 }, (_, at) => [
    name.slice(0, at) + name.slice(at + 1),
    ...alphabet.flatMap((char) => [
      name.slice(0, at) + char + name.slice(at),
      name.slice(0, at) + char + name.slice(at + 1),
    ]),
  ]).flat();
  return [...oneCharacterOff, name + name, name + name.slice(-2), `Etc/${name}`];
}

/** Every prefix × base name × sign × number, the abbreviations that must not pass included. */
function combinations(): string[] {
  const bases = ['UTC', 'GMT', 'UCT', 'Universal', 'Zulu', 'Greenwich', 'EST', 'MST', 'HST'];
  const numbers = ['0', '00', '1', '01', '5', '8', '12', '13', '14', '15', '99'];
  const suffixes = ['', ...['', '+', '-'].flatMap((sign) => numbers.map((number) => `${sign}${number}`))];
  return ['', 'Etc/'].flatMap((prefix) =>
    bases.flatMap((base) => suffixes.map((suffix) => `${prefix}${base}${suffix}`)),
  );
}

/** Every signed `Etc/GMT` hour from 0 to 99, with and without a leading zero. */
const SIGNED_HOURS = ['+', '-'].flatMap((sign) =>
  Array.from({ length: 100 }, (_, hours) => [`Etc/GMT${sign}${hours}`, `Etc/GMT${sign}0${hours}`]).flat(),
);

/** Whether Temporal reports an offset transition in 1800–2100: the answer that does not come from the code under test. */
function changesOffset(zone: string): boolean {
  const next = Temporal.Instant.from('1800-01-01T00:00:00Z').toZonedDateTimeISO(zone).getTimeZoneTransition('next');
  return next !== null && next.year <= 2100;
}

function temporalAccepts(zone: string): boolean {
  try {
    Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO(zone);
    return true;
  } catch {
    return false;
  }
}

describe('isFixedOffsetZone', () => {
  it.each([...ZERO_OFFSET_NAMES, ...ZERO_OFFSET_NAMES.map((name) => `Etc/${name}`)])(
    '%s is a zero-offset zone',
    (zone) => {
      expect(isFixedOffsetZone(zone)).toBe(true);
      expect(Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO(zone).offset).toBe('+00:00');
      expect(changesOffset(zone)).toBe(false);
    },
  );

  it('accepts exactly what Temporal accepts with an offset that never changes', () => {
    const texts = [...combinations(), ...SIGNED_HOURS, ...FIXED_OFFSET_NAMES.flatMap(nearMisses)];
    const candidates = [...new Set(texts.map((text) => text.trim()))];
    const fixed = candidates.filter((text) => temporalAccepts(text) && !changesOffset(text));

    expect(candidates.filter(isFixedOffsetZone)).toEqual(fixed);
    // the 44 names, so the candidates really contain every one of them
    expect(new Set(fixed.map((name) => name.toLowerCase()))).toEqual(
      new Set(FIXED_OFFSET_NAMES.map((name) => name.toLowerCase())),
    );
    expect(FIXED_OFFSET_NAMES).toHaveLength(44);
  });

  it.each(['etc/gmt+0', 'etc/gmt-14', 'zulu', 'ETC/UNIVERSAL', ' UTC ', '\tEtc/GMT+8\n'])(
    '%p is matched ignoring case and surrounding blanks',
    (zone) => {
      expect(isFixedOffsetZone(zone)).toBe(true);
    },
  );

  it.each([
    undefined,
    null,
    '',
    ' ',
    // names with daylight saving
    'EST5EDT',
    'CST6CDT',
    'MST7MDT',
    'PST8PDT',
    'CET',
    'EET',
    'MET',
    'WET',
    // places, with or without a slash
    'Asia/Tokyo',
    'America/Los_Angeles',
    'Pacific/Honolulu',
    'America/Phoenix',
    'America/Panama',
    'Europe/London',
    'Japan',
    'GB',
    'Singapore',
    // spelled offsets
    'UTC+8',
    'UTC+0',
    'GMT+1',
    'GMT-05:30',
    '+08:00',
    '-05:00',
    // not IANA names
    'Etc/GMT+123',
    'Etc/GMT00',
    'GMT+00',
    'Etc/EST',
    'xUTC',
    'UTCx',
    'Etc/GMT+1x',
    'xEtc/GMT+1',
    'Etc/',
    // incomplete or repeated parts
    'GMT+',
    'GMT-',
    'Etc/GMT+',
    'Etc/GMT-',
    'Etc/GMT1',
    'Etc/GMT14',
    'EtcUTC',
    'EtcGMT',
    'Etc/Etc/UTC',
  ])('%p is not', (zone) => {
    expect(isFixedOffsetZone(zone)).toBe(false);
  });

  it.each(['EST', 'MST', 'HST'])('%s is not a fixed-offset zone: its offset has changed', (zone) => {
    expect(isFixedOffsetZone(zone)).toBe(false);
    expect(changesOffset(zone)).toBe(true);
  });

  it('shares only GMT+0 and GMT-0 with the spelled offsets, where both mean zero', () => {
    const alsoSpelled = FIXED_OFFSET_NAMES.filter((name) => parseUtcOffsetMinutes(name) !== null);

    expect(alsoSpelled).toEqual(['GMT+0', 'GMT-0']);
    for (const name of alsoSpelled) expect(Math.abs(parseUtcOffsetMinutes(name) ?? Number.NaN)).toBe(0);
  });
});
