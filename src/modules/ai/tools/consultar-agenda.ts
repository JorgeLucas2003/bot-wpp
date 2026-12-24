import { DateTime } from "luxon";
import { z } from "zod";
import { parseLocal } from "../../../lib/time.js";
import type { BookingService } from "../../calendar/booking.service.js";
import type { OfferedSlots } from "./offered-slots.js";
import { defineTool, type Tool } from "./tool.js";

const isDateOnly = (text: string) => /^\d{4}-\d{2}-\d{2}$/.test(text.trim());

export function consultarAgenda(booking: BookingService, offered: OfferedSlots, timezone: string): Tool {
  return defineTool({
    name: "consultar_agenda",
    description:
      "Consulta a agenda e devolve os horários livres para reunião no período. " +
      "É a única fonte de horários disponíveis. Período máximo de 31 dias.",
    parameters: z.object({
      data_inicio: z.string().describe("Início do período: AAAA-MM-DD ou AAAA-MM-DDTHH:MM"),
      data_fim: z.string().describe("Fim do período, incluído: AAAA-MM-DD ou AAAA-MM-DDTHH:MM"),
    }),
    async run({ data_inicio, data_fim }, contact) {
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
      return {
        horarios_livres: Object.fromEntries(days),
        total: slots.length,
        detalhes:
          "Reuniões só começam nos horários listados. Se o cliente pediu um que não está na lista, diga que ele não " +
          "está disponível, sem dizer que está ocupado, e ofereça o livre logo antes e o logo depois.",
      };
    },
  });
}
