import { QUOTA_RESUME_BUFFER, type Time } from "../model.ts";

export { QUOTA_RESUME_BUFFER };

const EXHAUSTED = /\b(?:hit your (?:[\w-]+ )?limit|(?:usage|session|weekly|5-hour|rate) limit reached|quota reached|quota exceeded|exceeded your (?:current )?quota)\b/i;
const HOUR = 3_600_000;
const UNITS: Record<string, number> = { d: 24 * HOUR, h: HOUR, m: 60_000, s: 1000 };

/** 这段话是不是额度用完的提示；是就返回恢复时间，没写时间按一小时算 */
export function quotaResetAt(text: string, at: Time): Time | undefined {
  // 长文章里提到额度不算
  if (text.length > 600 || !EXHAUSTED.test(text)) return undefined;
  const after = text.slice(text.search(/resets|try again/i));

  const iso = /\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:?\d\d)/.exec(after);
  if (iso) return Date.parse(iso[0]);

  const relative = /\bin ((?:\d+\s*(?:d|h|m|s)[a-z]*[\s,]*(?:and )?)+)/i.exec(after);
  if (relative) {
    const parts = [...relative[1]!.matchAll(/(\d+)\s*([dhms])/gi)];
    return at + parts.reduce((sum, [, n, unit]) => sum + Number(n) * UNITS[unit!.toLowerCase()]!, 0);
  }

  const clock = /(?:resets|at)\s+(\d{1,2})(?::(\d\d))?\s*(am|pm)(?:\s*\(([\w/+-]+)\))?/i.exec(after);
  if (clock) {
    const [, h, m, half, zone] = clock;
    const target = ((Number(h) % 12) + (half!.toLowerCase() === "pm" ? 12 : 0)) * 60 + Number(m ?? 0);
    const wait = target - minutesOfDay(at, zone);
    return at + (wait > 0 ? wait : wait + 24 * 60) * 60_000;
  }
  return at + HOUR;
}

function minutesOfDay(at: Time, timeZone?: string): number {
  const format = (zone?: string) => new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "numeric", hourCycle: "h23", ...(zone && { timeZone: zone }) });
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = format(timeZone);
  } catch {
    formatter = format();
  }
  const parts = Object.fromEntries(formatter.formatToParts(at).map((p) => [p.type, Number(p.value)]));
  return parts["hour"]! * 60 + parts["minute"]!;
}
