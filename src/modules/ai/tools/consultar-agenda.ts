import { DateTime } from "luxon";
import { z } from "zod";
import { parseLocal } from "../../../lib/time.js";
import type { BookingService } from "../../calendar/booking.service.js";
import type { Interval } from "../../calendar/slots.js";
import type { OfferedSlots } from "./offered-slots.js";
import { defineTool, type Tool } from "./tool.js";

const isDateOnly = (text: string) => /^\d{4}-\d{2}-\d{2}$/.test(text.trim());

/** Os dois horários livres mais próximos do pedido, do mais perto ao mais longe. */
function nearest(slots: Interval[], wanted: number): Date[] {
  const distance = (slot: Interval) => Math.abs(slot.start.getTime() - wanted);
  return [...slots].sort((a, b) => distance(a) - distance(b)).slice(0, 2).map((slot) => slot.start);
}

export function consultarAgenda(booking: BookingService, offered: OfferedSlots, timezone: string): Tool {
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
    async run({ data_inicio, data_fim, horario_pedido }, contact) {
      const from = parseLocal(data_inicio, timezone);
      const lastMoment = parseLocal(data_fim, timezone);
      if (!from || !lastMoment) return { erro: "data_invalida", detalhes: "Use AAAA-MM-DD." };
      const to = isDateOnly(data_fim) ? lastMoment.endOf("day") : lastMoment;
      if (to <= from) return { erro: "periodo_invalido", detalhes: "data_fim deve ser depois de data_inicio." };

      const slots = await booking.available(from.toJSDate(), to.toJSDate());
      offered.add(contact.id, slots.map((s) => s.start));

      const days = new Map<string, string[]>();
      for (const slot of slots) {
        const start = DateTime.fromJSDate(slot.start, { zone: timezone }).setLocale("pt-BR");
        const day = start.toFormat("yyyy-MM-dd (cccc)");
        days.set(day, [...(days.get(day) ?? []), start.toFormat("HH:mm")]);
      }
      // O modelo tende a oferecer só o primeiro dia da lista, ou o mesmo dia de quem quer mudar de dia.
      const taken = (await booking.upcomingStarts(contact.id)).map((s) => DateTime.fromJSDate(s, { zone: timezone }).toISODate());
      const suggestions = [...days]
        .filter(([day]) => !taken.includes(day.slice(0, 10)))
        .slice(0, 3)
        .map(([day, times]) => `${day} ${times[0]}`);
      const wanted = horario_pedido ? parseLocal(horario_pedido, timezone)?.toMillis() : undefined;
      return {
        ...(wanted !== undefined && {
          horario_pedido_disponivel: slots.some((s) => s.start.getTime() === wanted),
          mais_proximos_do_pedido: nearest(slots, wanted).map((start) =>
            DateTime.fromJSDate(start, { zone: timezone }).toFormat("yyyy-MM-dd'T'HH:mm"),
          ),
        }),
        ...(wanted === undefined && suggestions.length > 1 && { sugestoes_em_dias_diferentes: suggestions }),
        horarios_livres: Object.fromEntries(days),
        total: slots.length,
        detalhes:
          "Reuniões só começam nos horários listados. Se o cliente não disse dia nem horário, ofereça sugestoes_em_dias_diferentes. Se o cliente pediu um que não está na lista, diga que ele não " +
          "está disponível, com gentileza e sem dizer que está ocupado, e ofereça os de mais_proximos_do_pedido, que vêm do mais perto ao mais longe.",
      };
    },
  });
}
