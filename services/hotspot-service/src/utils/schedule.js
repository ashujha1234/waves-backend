/**
 * Date + Start time + End time — the three controls the create form actually
 * draws — folded into the two instants the rest of the service runs on.
 *
 * The form has one date picker and two time pickers, so that is what the API
 * takes. Asking the client to build ISO date-times itself put the timezone
 * arithmetic in three different apps, and a phone that got it wrong produced a
 * hotspot listed at the wrong hour with nothing on the server able to tell.
 * `startsAt` / `endsAt` remain the stored and returned shape; they are simply
 * derived here instead of trusted from the wire.
 */

/**
 * `10:00 AM`, `10:00AM`, `10:00 am`, `22:00`, `9:05 PM`.
 *
 * Both notations are accepted because the design writes times as `10:00AM` while
 * a native time picker hands back `22:00`. Rejecting either would mean the copy
 * on screen and the value the platform produces disagree about what is legal.
 */
const TIME = /^\s*(\d{1,2}):(\d{2})\s*([AaPp][Mm])?\s*$/;

const DATE = /^\s*(\d{4})-(\d{2})-(\d{2})\s*$/;

/** Minutes since midnight, or `null` when the string is not a clock time. */
export const parseClockTime = (value) => {
  if (typeof value !== 'string') return null;
  const match = TIME.exec(value);
  if (!match) return null;

  const [, rawHour, rawMinute, meridiem] = match;
  let hour = Number(rawHour);
  const minute = Number(rawMinute);
  if (minute > 59) return null;

  if (meridiem) {
    // 12-hour clock: 12AM is 00:00 and 12PM is 12:00, so the hour is taken
    // modulo 12 before the PM offset rather than after it.
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (meridiem.toLowerCase() === 'pm' ? 12 : 0);
  } else if (hour > 23) {
    return null;
  }

  return hour * 60 + minute;
};

/** A calendar date, or `null` when the string is not `YYYY-MM-DD`. */
export const parseCalendarDate = (value) => {
  if (typeof value !== 'string') return null;
  const match = DATE.exec(value);
  if (!match) return null;

  const [, year, month, day] = match.map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  // Round-tripped so 2026-02-30 is rejected rather than rolled into March.
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;

  return { year, month, day };
};

/** How far the zone is ahead of UTC at a given instant, in milliseconds. */
const offsetAt = (instant, timezone) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
    .formatToParts(instant)
    .reduce((acc, part) => {
      if (part.type !== 'literal') acc[part.type] = Number(part.value);
      return acc;
    }, {});

  // `hour12: false` renders midnight as 24 in some ICU versions.
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour % 24, parts.minute, parts.second);
  return asUtc - instant.getTime();
};

/** Whether an IANA name is one this runtime knows. */
export const isKnownTimezone = (timezone) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
};

/**
 * Wall-clock time in a zone to the instant it names.
 *
 * Resolved twice on purpose. The first pass uses the offset in force at the
 * *guessed* instant, which is the wrong offset for any local time within an hour
 * of a DST change; feeding the result back gives the offset in force at the
 * instant actually meant. Two passes settle every real zone — the third would
 * only ever repeat the second.
 */
const zonedTimeToInstant = ({ year, month, day }, minutes, timezone) => {
  const naive = Date.UTC(year, month - 1, day, 0, minutes);
  const first = naive - offsetAt(new Date(naive), timezone);
  return new Date(naive - offsetAt(new Date(first), timezone));
};

/**
 * `{ date, startTime, endTime, timezone }` to `{ startsAt, endsAt }`.
 *
 * An end *before* the start is read as crossing midnight and rolled onto the
 * next day: a 10:00PM–1:00AM hotspot is an ordinary thing to host, and with one
 * date field on the form there is no other way for the host to express it. An
 * end *equal* to the start is not rolled — a hotspot spanning exactly 24 hours
 * is far more likely to be a typo than an intention, so it comes back with
 * `endsAt === startsAt` for the caller to reject.
 *
 * Returns `null` for anything unparseable so the caller owns the error wording.
 */
export const resolveSchedule = ({ date, startTime, endTime, timezone }) => {
  const day = parseCalendarDate(date);
  const startMinutes = parseClockTime(startTime);
  const endMinutes = parseClockTime(endTime);
  if (!day || startMinutes === null || endMinutes === null) return null;
  if (!isKnownTimezone(timezone)) return null;

  const rollsOver = endMinutes < startMinutes;

  return {
    startsAt: zonedTimeToInstant(day, startMinutes, timezone),
    endsAt: zonedTimeToInstant(day, endMinutes + (rollsOver ? 1440 : 0), timezone),
  };
};

/** The calendar day an instant falls on in a zone, as `{ year, month, day }`. */
const calendarDayIn = (instant, timezone) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
    .formatToParts(instant)
    .reduce((acc, part) => {
      if (part.type !== 'literal') acc[part.type] = Number(part.value);
      return acc;
    }, {});

  return { year: parts.year, month: parts.month, day: parts.day };
};

/** Midnight `offsetDays` after the given day, in the zone. Rolls months and years. */
const midnightAfter = ({ year, month, day }, offsetDays, timezone) => {
  const shifted = new Date(Date.UTC(year, month - 1, day + offsetDays));
  return zonedTimeToInstant(
    { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() },
    0,
    timezone
  );
};

export const WHEN_WINDOWS = ['today', 'tomorrow', 'week', 'any'];

/**
 * The "When" chips on the filter sheet — Today / Tomorrow / This week / Any time —
 * as `{ from, to }` instants.
 *
 * Resolved here rather than by the client because "today" is a statement about
 * a wall clock, and which wall clock is the whole difficulty: 11:30 PM in Mumbai
 * is already tomorrow in UTC. The client sends its zone and one word, and the day
 * boundaries come out right on either side of midnight and across DST.
 *
 * "This week" is the next seven days counting today, not "until Sunday" — on a
 * Saturday the calendar-week reading would leave one day to show.
 *
 * `from` is never earlier than now: a hotspot that started an hour ago is not
 * something to go to today.
 */
export const whenWindow = (when, timezone, now = new Date()) => {
  if (!when || when === 'any') return { from: now, to: null };

  const today = calendarDayIn(now, timezone);

  if (when === 'today') return { from: now, to: midnightAfter(today, 1, timezone) };
  if (when === 'tomorrow') {
    return { from: midnightAfter(today, 1, timezone), to: midnightAfter(today, 2, timezone) };
  }
  return { from: now, to: midnightAfter(today, 7, timezone) };
};
