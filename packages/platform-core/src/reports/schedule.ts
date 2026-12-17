import type { ReportRoutineFrequency, ReportRoutineSchedule } from '@local-bi/contracts';

const VALID_FREQUENCIES = new Set<ReportRoutineFrequency>([
  'hourly',
  'daily',
  'weekdays',
  'weekly',
]);

const TIME_PATTERN = /^(\d{1,2}):(\d{2})$/;

export function splitScheduleTime(time: string): { readonly hours: number; readonly minutes: number } {
  const match = TIME_PATTERN.exec(time.trim());
  if (!match) {
    return { hours: 9, minutes: 0 };
  }
  const hours = Math.min(23, Math.max(0, Number.parseInt(match[1]!, 10) || 0));
  const minutes = Math.min(59, Math.max(0, Number.parseInt(match[2]!, 10) || 0));
  return { hours, minutes };
}

export function formatScheduleTime(hours: number, minutes: number): string {
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

export function normalizeReportSchedule(raw: unknown): ReportRoutineSchedule | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.frequency !== 'string' ||
    !VALID_FREQUENCIES.has(rec.frequency as ReportRoutineFrequency)
  ) {
    return null;
  }
  if (typeof rec.time !== 'string' || !TIME_PATTERN.test(rec.time.trim())) {
    return null;
  }
  const match = TIME_PATTERN.exec(rec.time.trim())!;
  const rawHours = Number.parseInt(match[1]!, 10);
  const rawMinutes = Number.parseInt(match[2]!, 10);
  if (
    !Number.isInteger(rawHours) ||
    !Number.isInteger(rawMinutes) ||
    rawHours < 0 ||
    rawHours > 23 ||
    rawMinutes < 0 ||
    rawMinutes > 59
  ) {
    return null;
  }

  let day: number | undefined;
  if (rec.frequency === 'weekly') {
    if (rec.day !== undefined) {
      if (typeof rec.day !== 'number' || !Number.isInteger(rec.day) || rec.day < 0 || rec.day > 6) {
        return null;
      }
      day = rec.day;
    } else {
      day = 1;
    }
  } else if (rec.day !== undefined) {
    if (typeof rec.day !== 'number' || !Number.isInteger(rec.day) || rec.day < 0 || rec.day > 6) {
      return null;
    }
    day = rec.day;
  }

  let timezone: string | undefined;
  if (rec.timezone !== undefined) {
    if (typeof rec.timezone !== 'string') {
      return null;
    }
    const trimmedTz = rec.timezone.trim();
    if (trimmedTz.length > 0) {
      if (trimmedTz.length > 64 || !isValidIanaTimeZone(trimmedTz)) {
        return null;
      }
      timezone = trimmedTz;
    }
  }

  return {
    frequency: rec.frequency as ReportRoutineFrequency,
    time: formatScheduleTime(rawHours, rawMinutes),
    ...(day !== undefined ? { day } : {}),
    ...(timezone !== undefined ? { timezone } : {}),
  };
}

export function isValidIanaTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

interface ZonedWallClock {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly weekday: number;
}

function getZonedWallClock(epochMs: number, timeZone: string): ZonedWallClock {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(new Date(epochMs));
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let weekday = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number.parseInt(part.value, 10);
    else if (part.type === 'month') month = Number.parseInt(part.value, 10);
    else if (part.type === 'day') day = Number.parseInt(part.value, 10);
    else if (part.type === 'hour') hour = Number.parseInt(part.value, 10) % 24;
    else if (part.type === 'minute') minute = Number.parseInt(part.value, 10);
    else if (part.type === 'second') second = Number.parseInt(part.value, 10);
    else if (part.type === 'weekday') weekday = WEEKDAY_MAP[part.value] ?? 0;
  }
  return { year, month, day, hour, minute, second, weekday };
}

function zonedWallClockToEpochMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let estimate = targetAsUtc;
  for (let i = 0; i < 3; i += 1) {
    const actual = getZonedWallClock(estimate, timeZone);
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
      0,
    );
    const diff = targetAsUtc - actualAsUtc;
    if (diff === 0) break;
    estimate += diff;
  }
  return estimate;
}

function matchesWeekdayNumber(schedule: ReportRoutineSchedule, dow: number): boolean {
  if (schedule.frequency === 'weekdays') {
    return dow >= 1 && dow <= 5;
  }
  if (schedule.frequency === 'weekly') {
    return dow === (schedule.day ?? 1);
  }
  return true;
}

export function computeNextRunMs(schedule: ReportRoutineSchedule, fromMs: number): number {
  const { hours, minutes } = splitScheduleTime(schedule.time);
  const timeZone =
    schedule.timezone && isValidIanaTimeZone(schedule.timezone) ? schedule.timezone : undefined;

  if (timeZone) {
    const startZoned = getZonedWallClock(fromMs, timeZone);
    if (schedule.frequency === 'hourly') {
      const baseDate = new Date(
        Date.UTC(startZoned.year, startZoned.month - 1, startZoned.day, startZoned.hour, 0, 0, 0),
      );
      for (let hourOffset = 0; hourOffset < 4; hourOffset += 1) {
        const shifted = new Date(baseDate.getTime() + hourOffset * 3_600_000);
        const candidateMs = zonedWallClockToEpochMs(
          shifted.getUTCFullYear(),
          shifted.getUTCMonth() + 1,
          shifted.getUTCDate(),
          shifted.getUTCHours(),
          minutes,
          timeZone,
        );
        if (candidateMs > fromMs) {
          return candidateMs;
        }
      }
      return fromMs + 3_600_000;
    }

    const baseDayUtc = Date.UTC(startZoned.year, startZoned.month - 1, startZoned.day, 12, 0, 0, 0);
    for (let offset = 0; offset < 9; offset += 1) {
      const shiftedDay = new Date(baseDayUtc + offset * 86_400_000);
      const candidateMs = zonedWallClockToEpochMs(
        shiftedDay.getUTCFullYear(),
        shiftedDay.getUTCMonth() + 1,
        shiftedDay.getUTCDate(),
        hours,
        minutes,
        timeZone,
      );
      if (candidateMs > fromMs) {
        const candidateClock = getZonedWallClock(candidateMs, timeZone);
        if (matchesWeekdayNumber(schedule, candidateClock.weekday)) {
          return candidateMs;
        }
      }
    }
    return fromMs + 86_400_000;
  }

  const start = new Date(fromMs);

  if (schedule.frequency === 'hourly') {
    const next = new Date(
      start.getFullYear(),
      start.getMonth(),
      start.getDate(),
      start.getHours(),
      minutes,
      0,
      0,
    );
    if (next.getTime() <= fromMs) {
      next.setHours(next.getHours() + 1);
    }
    return next.getTime();
  }

  for (let offset = 0; offset < 9; offset += 1) {
    const candidate = new Date(
      start.getFullYear(),
      start.getMonth(),
      start.getDate() + offset,
      hours,
      minutes,
      0,
      0,
    );
    if (candidate.getTime() > fromMs && matchesWeekdayNumber(schedule, candidate.getDay())) {
      return candidate.getTime();
    }
  }
  return fromMs + 86_400_000;
}

export function computeNextRunAtIso(
  schedule: ReportRoutineSchedule,
  enabled: boolean,
  fromMs: number,
): string | null {
  if (!enabled) {
    return null;
  }
  return new Date(computeNextRunMs(schedule, fromMs)).toISOString();
}
