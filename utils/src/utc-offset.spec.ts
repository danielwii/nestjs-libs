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

/** The offsets a zone has had, from Temporal: the answer that does not come from the code under test. */
function offsetsSince1800(zone: string): string[] {
  const offsets = new Set<string>();
  for (let year = 1800; year <= 2100; year++) {
    for (const month of ['01', '04', '07', '10']) {
      offsets.add(Temporal.Instant.from(`${year}-${month}-15T12:00:00Z`).toZonedDateTimeISO(zone).offset);
    }
  }
  return [...offsets];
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
      expect(offsetsSince1800(zone)).toEqual(['+00:00']);
    },
  );

  it('accepts exactly the signed Etc/GMT names Temporal accepts, each with one offset', () => {
    const candidates = ['+', '-'].flatMap((sign) =>
      Array.from({ length: 100 }, (_, hours) => [`Etc/GMT${sign}${hours}`, `Etc/GMT${sign}0${hours}`]).flat(),
    );
    const valid = candidates.filter(temporalAccepts);

    // Etc/GMT+0 and -0, +1..+12, -1..-14
    expect(valid).toHaveLength(28);
    expect(candidates.filter(isFixedOffsetZone)).toEqual(valid);
    for (const zone of valid) expect(offsetsSince1800(zone)).toHaveLength(1);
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
    // names with daylight saving, or whose offset has changed
    'EST',
    'MST',
    'HST',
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
  ])('%p is not', (zone) => {
    expect(isFixedOffsetZone(zone)).toBe(false);
  });

  it.each(['MST', 'HST', 'EST'])('%s is left out because its offset has not been constant', (zone) => {
    expect(offsetsSince1800(zone).length).toBeGreaterThan(1);
  });

  it('shares only GMT+0 and GMT-0 with the spelled offsets, where both mean zero', () => {
    const names = [...ZERO_OFFSET_NAMES, ...ZERO_OFFSET_NAMES.map((name) => `Etc/${name}`), 'Etc/GMT+8'];
    const alsoSpelled = names.filter((name) => parseUtcOffsetMinutes(name) !== null);

    expect(alsoSpelled).toEqual(['GMT+0', 'GMT-0']);
    for (const name of alsoSpelled) expect(Math.abs(parseUtcOffsetMinutes(name) ?? Number.NaN)).toBe(0);
    expect(isFixedOffsetZone('UTC+8')).toBe(false);
  });
});
