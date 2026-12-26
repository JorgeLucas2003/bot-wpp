import { DateTime } from "luxon";
import { formatDateTime } from "../../../lib/time.js";
import type { MustSay } from "./tool.js";

/** O texto já oferece avisar o cliente se o horário vagar. */
export const offersToWait = (text: string) => /\bvag(ar|ue)\b|fila de espera|\bavisar\b|\b(te|lhe) avis[eo]\b/i.test(text);

export const OFFER_WAIT: MustSay = {
  text: "Se preferir esperar, também posso te avisar por aqui se vagar.",
  alreadyIn: offersToWait,
};

/** Garante que o cliente receba ao menos um horário livre, em vez de só um "não dá". Qualquer um de `free` que a IA cite já serve. */
export function mustOffer(options: Date[], free: Date[], asked: DateTime | null, timezone: string): MustSay {
  const list = options.map((start) => `• ${formatDateTime(start, timezone)}`).join("\n");
  return {
    text: `Tenho estes horários livres:\n${list}`,
    alreadyIn: (reply) => [...options, ...free].some((start) => mentions(reply, DateTime.fromJSDate(start, { zone: timezone }), asked)),
  };
}

/** Repetir a hora ou o dia que o cliente pediu não conta: tem de aparecer o que muda. */
function mentions(reply: string, option: DateTime, asked: DateTime | null): boolean {
  const minute = option.toFormat("mm");
  const time = new RegExp(`(?<!\\d)0?${option.hour}(:${minute}|h${minute}${minute === "00" ? "|h(?!\\d)| horas" : ""})`, "i");
  const weekday = option.setLocale("pt-BR").toFormat("cccc").split("-")[0]!;
  const day = new RegExp(`\\b${option.toFormat("dd/MM")}\\b|\\bdia ${option.day}\\b|(?<!\\p{L})${weekday}(?!\\p{L})`, "iu");
  const newTime = asked?.toFormat("HH:mm") !== option.toFormat("HH:mm");
  const newDay = asked?.toISODate() !== option.toISODate();
  return (!newTime || time.test(reply)) && (!newDay || !asked || day.test(reply));
}
