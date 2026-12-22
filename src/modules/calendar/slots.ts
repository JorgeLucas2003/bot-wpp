import { DateTime } from "luxon";
import type { Env } from "../../config/env.js";

export interface Interval {
  start: Date;
  end: Date;
}

export type BusinessHours = Pick<
  Env,
  "TIMEZONE" | "BUSINESS_START" | "BUSINESS_END" | "BUSINESS_DAYS" | "MEETING_MINUTES"
>;

export function overlaps(a: Interval, b: Interval): boolean {
  return a.start < b.end && b.start < a.end;
}

/** Todos os horários da grade em um dia, livres ou não. */
function daySlots(day: DateTime, hours: BusinessHours): Interval[] {
  if (!hours.BUSINESS_DAYS.includes(day.weekday)) return [];
  const at = (clock: string) => {
    const [hour, minute] = clock.split(":").map(Number);
    return day.set({ hour, minute, second: 0, millisecond: 0 });
  };
  const closing = at(hours.BUSINESS_END);
  const slots: Interval[] = [];
  let start = at(hours.BUSINESS_START);
  for (;;) {
    const end = start.plus({ minutes: hours.MEETING_MINUTES });
    if (end > closing) return slots;
    slots.push({ start: start.toJSDate(), end: end.toJSDate() });
    start = end;
  }
}

/** O horário da grade que começa exatamente em `start`, se existir. */
export function slotStartingAt(start: Date, hours: BusinessHours): Interval | null {
  const day = DateTime.fromJSDate(start, { zone: hours.TIMEZONE });
  return daySlots(day, hours).find((slot) => slot.start.getTime() === start.getTime()) ?? null;
}

/** Horários da grade inteiramente dentro de `range` que não batem com nenhum compromisso. */
export function freeSlots(range: Interval, busy: Interval[], hours: BusinessHours): Interval[] {
  const slots: Interval[] = [];
  let day = DateTime.fromJSDate(range.start, { zone: hours.TIMEZONE }).startOf("day");
  while (day.toJSDate() < range.end) {
    for (const slot of daySlots(day, hours)) {
      const inside = slot.start >= range.start && slot.end <= range.end;
      if (inside && !busy.some((b) => overlaps(slot, b))) slots.push(slot);
    }
    day = day.plus({ days: 1 });
  }
  return slots;
}
