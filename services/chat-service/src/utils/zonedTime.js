/**
 * Wall-clock times in an IANA timezone, with Intl only (no tz library).
 *
 * A repeating message is "every day at 08:00 in Asia/Kolkata", not "every 24
 * hours": across a DST change in a zone that has one the UTC instant moves,
 * the local time does not. So the local time and weekday are kept, and each
 * next send is worked out in the zone (13 Oct decision #13).
 */

export const isValidTimeZone = (tz) => {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** `{ year, month, day, hour, minute, second, weekday }` of an instant, as seen in `tz`. */
export const partsIn = (date, tz) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')) % 24,
    minute: Number(get('minute')),
    second: Number(get('second')),
    weekday: WEEKDAYS[get('weekday')],
  };
};

const offsetMs = (date, tz) => {
  const p = partsIn(date, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(date.getTime() / 1000) * 1000;
};

/** The UTC instant of a local wall-clock time in `tz`. */
export const zonedToUtc = ({ year, month, day, hour, minute }, tz) => {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const first = offsetMs(new Date(guess), tz);
  let utc = guess - first;
  const second = offsetMs(new Date(utc), tz);
  if (second !== first) utc = guess - second;
  return new Date(utc);
};

/** What a repeat keeps: the local time ("HH:mm") and weekday of a send, in its zone. */
export const anchorOf = (sendAt, tz) => {
  const p = partsIn(sendAt, tz);
  return { localTime: `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`, weekday: p.weekday };
};

/**
 * The first daily / weekly occurrence strictly after `after`, at the anchor's
 * local time (and weekday) in `tz`.
 */
export const nextOccurrence = ({ localTime, weekday, repeat, tz, after }) => {
  const [hour, minute] = localTime.split(':').map(Number);
  const today = partsIn(after, tz);
  for (let k = 0; k <= 8; k++) {
    const d = new Date(Date.UTC(today.year, today.month - 1, today.day + k));
    if (repeat === 'weekly' && d.getUTCDay() !== weekday) continue;
    const at = zonedToUtc({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour, minute }, tz);
    if (at > after) return at;
  }
  return null;
};
