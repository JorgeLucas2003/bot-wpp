import { DateTime } from "luxon";
import { z } from "zod";
import { parseLocal } from "../../../lib/time.js";
import type { BookingService } from "../../calendar/booking.service.js";
import type { Interval } from "../../calendar/slots.js";
import type { WaitlistService } from "../../waitlist/waitlist.service.js";
import { mustOffer, OFFER_WAIT, offersToWait } from "./must-say.js";
import type { OfferedSlots } from "./offered-slots.js";
import { defineTool, type Tool } from "./tool.js";

const isDateOnly = (text: string) => /^\d{4}-\d{2}-\d{2}$/.test(text.trim());

// Até quantos dias depois do pedido procurar, se nele não há nada livre.
const LOOK_AHEAD_DAYS = 14;

const TOO_LATE =
  "A reunião que o cliente já tem está fora do prazo e não pode mais ser remarcada nem cancelada por aqui. " +
  "Se ele quer mudar essa reunião, não ofereça horários nem pergunte o dia: chame chamar_humano agora. " +
  "Estes horários só servem para marcar outra reunião, além da que ele já tem.";

/** Os dois horários livres mais próximos do pedido, do mais perto ao mais longe. */
function nearest(slots: Interval[], wanted: number): Date[] {
  const distance = (slot: Interval) => Math.abs(slot.start.getTime() - wanted);
  return [...slots].sort((a, b) => distance(a) - distance(b)).slice(0, 2).map((slot) => slot.start);
}

/** Um horário de cada um dos três primeiros dias livres: o mais parecido com o pedido ou, sem pedido, o primeiro. */
function onOtherDays(slots: Interval[], wanted: DateTime | null, timezone: string): Date[] {
  const minutes = (d: DateTime) => d.hour * 60 + d.minute;
  const best = new Map<string, DateTime>();
  for (const slot of slots) {
    const start = DateTime.fromJSDate(slot.start, { zone: timezone });
    const current = best.get(start.toISODate()!);
    const closer = current && wanted && Math.abs(minutes(start) - minutes(wanted)) < Math.abs(minutes(current) - minutes(wanted));
    if (!current || closer) best.set(start.toISODate()!, start);
  }
  return [...best.values()].slice(0, 3).map((d) => d.toJSDate());
}

export function consultarAgenda(booking: BookingService, waitlist: WaitlistService | null, offered: OfferedSlots, timezone: string): Tool {
  return defineTool({
    name: "consultar_agenda",
    description:
      "Consulta a agenda e devolve os horários livres para reunião no período. " +
      "É a única fonte de horários disponíveis. Período máximo de 31 dias.",
    parameters: z.object({
      data_inicio: z.string().describe("Início do período: AAAA-MM-DD ou AAAA-MM-DDTHH:MM"),
      data_fim: z.string().describe("Fim do período, incluído: AAAA-MM-DD ou AAAA-MM-DDTHH:MM"),
      horario_pedido: z
        .string()
        .optional()
        .describe("Se o cliente pediu um horário exato: AAAA-MM-DDTHH:MM. Consulte o dia inteiro mesmo assim."),
    }),
    async run({ data_inicio, data_fim, horario_pedido }, contact, turn) {
      let from = parseLocal(data_inicio, timezone);
      const lastMoment = parseLocal(data_fim, timezone);
      if (!from || !lastMoment) return { erro: "data_invalida", detalhes: "Use AAAA-MM-DD." };
      let to = isDateOnly(data_fim) ? lastMoment.endOf("day") : lastMoment;
      // A IA às vezes manda só o horário pedido como período ("das 09:00 às 09:30"), e nele não cabe uma
      // reunião: o horário pareceria ocupado. Com um horário exato, vale sempre o dia inteiro.
      const exact = !isDateOnly(data_inicio) && to >= from && to.diff(from).as("minutes") < 60;
      const asked = (horario_pedido ? parseLocal(horario_pedido, timezone) : null) ?? (exact ? from : null);
      if (asked && to >= from) {
        from = DateTime.min(from, asked).startOf("day");
        to = DateTime.max(to, asked).endOf("day");
      }
      if (to <= from) return { erro: "periodo_invalido", detalhes: "data_fim deve ser depois de data_inicio." };

      const slots = await booking.available(from.toJSDate(), to.toJSDate());
      const days = new Map<string, string[]>();
      for (const slot of slots) {
        const start = DateTime.fromJSDate(slot.start, { zone: timezone }).setLocale("pt-BR");
        const day = start.toFormat("yyyy-MM-dd (cccc)");
        days.set(day, [...(days.get(day) ?? []), start.toFormat("HH:mm")]);
      }
      // O modelo tende a oferecer só o primeiro dia da lista, ou o mesmo dia de quem quer mudar de dia.
      const upcoming = await booking.upcomingStarts(contact.id);
      const taken = upcoming.map((s) => DateTime.fromJSDate(s, { zone: timezone }).toISODate());
      const suggestions = [...days]
        .filter(([day]) => !taken.includes(day.slice(0, 10)))
        .slice(0, 3)
        .map(([day, times]) => `${day} ${times[0]}`);
      const wanted = asked?.toMillis();
      const local = (date: Date) => DateTime.fromJSDate(date, { zone: timezone }).toFormat("yyyy-MM-dd'T'HH:mm");
      // Só com a marca no prompt, o modelo ainda oferecia horários a quem não pode mais mudar a reunião.
      const tooLate = upcoming.length > 0 && !upcoming.some((startsAt) => booking.canChange({ startsAt }));
      // Só vale esperar pelo que existe na grade, está ocupado e não é a reunião do próprio cliente.
      const grid = wanted === undefined ? booking.grid(from.toJSDate(), to.toJSDate()).map((s) => s.start) : booking.gridStarts(new Date(wanted), new Date(wanted));
      const unavailable = new Set([...slots.map((s) => s.start.getTime()), ...upcoming.map((s) => s.getTime())]);
      const waiting = ((await waitlist?.active(contact.id)) ?? []).some((e) => grid.some((s) => s >= e.startsFrom && s <= e.startsTo));
      const canWait = waitlist !== null && !waiting && !tooLate && grid.length > 0 && !grid.some((s) => unavailable.has(s.getTime()));

      const available = wanted === undefined ? slots.length > 0 : slots.some((s) => s.start.getTime() === wanted);
      let alternatives: Date[] = [];
      if (!available && !tooLate) {
        const sameDay = wanted === undefined ? [] : nearest(slots, wanted);
        alternatives = sameDay;
        if (sameDay.length === 0) {
          const later = await booking.available(from.startOf("day").toJSDate(), to.plus({ days: LOOK_AHEAD_DAYS }).toJSDate());
          alternatives = onOtherDays(later, asked, timezone);
        }
      }
      offered.add(contact.id, [...slots.map((s) => s.start), ...alternatives]);
      if (!available) turn.sawTaken = true;
      // Só com as instruções, o modelo dizia que não dava e perguntava "que outro dia?", sem oferecer nada.
      if (alternatives.length > 0) turn.mustSay.push(mustOffer(alternatives, slots.map((s) => s.start), asked, timezone));
      if (canWait && !turn.delivered.slice(-4).some(offersToWait)) turn.mustSay.push(OFFER_WAIT);
      return {
        ...(tooLate && { aviso: TOO_LATE }),
        ...(wanted !== undefined && {
          horario_pedido_disponivel: available,
          mais_proximos_do_pedido: nearest(slots, wanted).map(local),
        }),
        ...(alternatives.length > 0 && { ofereca_estes: alternatives.map(local) }),
        ...(wanted === undefined && suggestions.length > 1 && { sugestoes_em_dias_diferentes: suggestions }),
        horarios_livres: Object.fromEntries(days),
        total: slots.length,
        ...(canWait && { fila_de_espera: "O que o cliente pediu não está livre. Ofereça outros horários e, na mesma mensagem, a opção de avisar se vagar. Se ele quiser esperar, chame entrar_na_fila." }),
        detalhes:
          "Reuniões só começam nos horários listados. Se o cliente não disse dia nem horário, ofereça sugestoes_em_dias_diferentes. Se o cliente pediu um que não está na lista, diga que ele não " +
          "está disponível, com gentileza, sem dizer que está ocupado nem que outra pessoa pegou, e ofereça os de ofereca_estes. mais_proximos_do_pedido vem do mais perto ao mais longe.",
      };
    },
  });
}
