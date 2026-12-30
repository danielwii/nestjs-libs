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

/** The whole contract, written out from the IANA names; each one is checked against Temporal below. */
const FIXED_OFFSET_NAMES = [
  ...ZERO_OFFSET_NAMES,
  ...ZERO_OFFSET_NAMES.map((name) => `Etc/${name}`),
  ...Array.from({ length: 12 }, (_, index) => `Etc/GMT+${index + 1}`),
  ...Array.from({ length: 14 }, (_, index) => `Etc/GMT-${index + 1}`),
];

/** Whether Temporal reports an offset transition in 1800–2100: the answer that does not come from the code under test. */
function changesOffset(zone: string): boolean {
  const next = Temporal.Instant.from('1800-01-01T00:00:00Z').toZonedDateTimeISO(zone).getTimeZoneTransition('next');
  return next !== null && next.year <= 2100;
}

describe('isFixedOffsetZone', () => {
  // `changesOffset` throws on a name Temporal does not know, so this also proves every listed name is real.
  it.each(FIXED_OFFSET_NAMES)('%s is a fixed-offset zone', (zone) => {
    expect(isFixedOffsetZone(zone)).toBe(true);
    expect(changesOffset(zone)).toBe(false);
  });

  it.each([...ZERO_OFFSET_NAMES, ...ZERO_OFFSET_NAMES.map((name) => `Etc/${name}`)])('%s has a zero offset', (zone) => {
    expect(Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO(zone).offset).toBe('+00:00');
  });

  it('lists 44 different names', () => {
    expect(new Set(FIXED_OFFSET_NAMES.map((name) => name.toLowerCase())).size).toBe(44);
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
    'Etc/GMT+13',
    'Etc/GMT+123',
    'Etc/GMT-15',
    'Etc/GMT+08',
    'Etc/GMT+8:00',
    'GMT+0:00',
    'Etc/UTC+8',
    'GMT+',
    'Etc/Etc/UTC',
    'Etc/EST',
    'Etc/GMT00',
    'GMT+00',
    'xUTC',
    'UTCx',
    'Etc/GMT+1x',
    'xEtc/GMT+1',
    'Etc/',
    'GMT-',
    'Etc/GMT+',
    'Etc/GMT-',
    'Etc/GMT1',
    'Etc/GMT14',
    'EtcUTC',
    'EtcGMT',
    'Etc/GMT-01',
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
