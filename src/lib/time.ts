import { DateTime } from "luxon";

export const HOUR_MS = 60 * 60 * 1000;

export function addHours(date: Date, hours: number): Date {
  return new Date(date.getTime() + hours * HOUR_MS);
}

/** Lê uma data ISO. Sem fuso no texto, vale o do escritório. */
export function parseLocal(text: string, timezone: string): DateTime | null {
  const parsed = DateTime.fromISO(text.trim(), { zone: timezone });
  return parsed.isValid ? parsed : null;
}

/** Exemplo: "quarta-feira, 23/12, 09:45". */
export function formatDateTime(date: Date, timezone: string): string {
  return DateTime.fromJSDate(date, { zone: timezone }).setLocale("pt-BR").toFormat("cccc, dd/MM, HH:mm");
}
