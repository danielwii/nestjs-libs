/**
 * UTC offsets spelled as text, and zone names that denote a constant offset.
 *
 * Goal: one place that answers "is this string a fixed UTC offset?" and "how many minutes?", so callers stop
 *   keeping their own regular expressions for `UTC+8`, `GMT-05:30` and `Etc/GMT+8`.
 * Design:
 *   - An offset is not a zone. Attribution is always an IANA place name (`assertZone` in `./anchored` rejects offsets);
 *     these helpers exist for text that carries an offset as a *fact to apply* (structured page data, a stated clock),
 *     where the offset is used arithmetically and never stored as the zone.
 *   - `parseUtcOffsetMinutes` reads the spelled form; `isFixedOffsetZone` recognises the IANA zone *names* whose offset
 *     never changes: the zero-offset names (`UTC`, `GMT`, `UCT`, `Universal`, `Zulu`, `Greenwich`, `GMT0`, `GMT+0`,
 *     `GMT-0`, each also under `Etc/`) and `Etc/GMT+1`..`Etc/GMT+12`, `Etc/GMT-1`..`Etc/GMT-14`. They answer different
 *     questions: `Etc/GMT+8` is a zone name (and means UTC−8, the POSIX sign), `UTC+8` is a spelled offset. The only
 *     texts both accept are the zone names `GMT+0` and `GMT-0`, and both readings mean a zero offset.
 *   - `EST`, `MST` and `HST` are not in the list. Since tzdata 2024b they are links to `America/Panama`,
 *     `America/Phoenix` and `Pacific/Honolulu`, whose offsets have changed.
 * Guarantees: both are pure and total (undefined / blank / malformed → null / false, never a throw); `parseUtcOffsetMinutes`
 *   accepts hours 0–14 and minutes 0–59 only.
 * Not covered: validating that a string is a usable zone (`assertZone`); mapping an offset onto a zone (impossible in general).
 * Exit: none.
 */

const SPELLED_OFFSET = /^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?$/i;

const ZERO_OFFSET_NAMES = ['utc', 'gmt', 'gmt0', 'gmt+0', 'gmt-0', 'uct', 'universal', 'zulu', 'greenwich'];

/** Every IANA zone name with a constant offset, lower-cased. A closed list, so there is no pattern to loosen. */
const FIXED_OFFSET_ZONES: ReadonlySet<string> = new Set([
  ...ZERO_OFFSET_NAMES.flatMap((name) => [name, `etc/${name}`]),
  ...Array.from({ length: 12 }, (_, index) => `etc/gmt+${index + 1}`),
  ...Array.from({ length: 14 }, (_, index) => `etc/gmt-${index + 1}`),
]);

/** Minutes east of UTC for a spelled offset — `UTC+8`, `GMT-05:30`, `UTC+0530`, `+08:00`. Null when the text is not one. */
export function parseUtcOffsetMinutes(value: string | null | undefined): number | null {
  const match = SPELLED_OFFSET.exec(value?.trim() ?? '');
  if (!match) return null;
  const [, sign, hh, mm] = match;
  const hours = Number(hh);
  const minutes = mm ? Number(mm) : 0;
  if (hours > 14 || minutes > 59) return null;
  return (sign === '-' ? -1 : 1) * (hours * 60 + minutes);
}

/**
 * True for the IANA zone names whose UTC offset never changes: a zero-offset name such as `UTC`, `Etc/GMT` or `Zulu`,
 * or `Etc/GMT+1`..`+12` / `-1`..`-14` (no leading zero). Case and surrounding blanks are ignored.
 *
 * `EST`, `MST` and `HST` are false, like `America/Panama`, `America/Phoenix` and `Pacific/Honolulu`: current tzdata
 * links them to those places, whose offsets have changed (local mean time, daylight saving, a new standard time).
 */
export function isFixedOffsetZone(zone: string | null | undefined): boolean {
  return FIXED_OFFSET_ZONES.has(zone?.trim().toLowerCase() ?? '');
}
