import { DateTime } from "luxon";
import { z } from "zod";
import { parseLocal } from "../../../lib/time.js";
import type { JoinResult, WaitlistService } from "../../waitlist/waitlist.service.js";
import type { OfferedSlots } from "./offered-slots.js";
import { defineTool, type Tool } from "./tool.js";

const isDateOnly = (text: string) => /^\d{4}-\d{2}-\d{2}$/.test(text.trim());

const REFUSALS: Record<Extract<JoinResult, { ok: false }>["reason"], string> = {
  sem_atendimento_no_periodo: "O escritório não faz reuniões nesse horário, então ele nunca vai vagar. Diga isso e ofereça os horários de consultar_agenda.",
  periodo_longo: "Use um período de no máximo 31 dias. Pergunte quais dias são melhores.",
  limite_da_fila: "O cliente já espera por três períodos. Diga quais são e pergunte se quer sair da fila para fazer outro pedido.",
  ha_horario_livre: "Já há horários livres nesse período. Não precisa de fila: ofereça estes ao cliente.",
};

export function entrarNaFila(waitlist: WaitlistService, offered: OfferedSlots, timezone: string): Tool {
  return defineTool({
    name: "entrar_na_fila",
    description:
      "Põe o cliente na fila de espera de um horário ou período que está cheio. O sistema avisa se vagar. " +
      "Use só depois de consultar_agenda e de o cliente aceitar esperar. Não marca nem reserva nada.",
    parameters: z.object({
      data_inicio: z.string().describe("Primeiro horário que serve: AAAA-MM-DDTHH:MM, ou AAAA-MM-DD para o dia todo"),
      data_fim: z.string().describe("Último horário que serve, incluído. Para um horário exato, repita data_inicio"),
    }),
    async run({ data_inicio, data_fim }, contact) {
      const from = parseLocal(data_inicio, timezone);
      const last = parseLocal(data_fim, timezone);
      if (!from || !last) return { erro: "data_invalida", detalhes: "Use AAAA-MM-DDTHH:MM ou AAAA-MM-DD." };
      const to = isDateOnly(data_fim) ? last.endOf("day") : last;
      if (to < from) return { erro: "periodo_invalido", detalhes: "data_fim não pode ser antes de data_inicio." };

      const result = await waitlist.join(contact.id, from.toJSDate(), to.toJSDate());
      if (result.ok) {
        return {
          na_fila: true,
          detalhes: "Diga que ele está na fila e que você avisa por aqui se vagar, sem garantir que vai vagar. Se ele ainda não tem reunião, ofereça também deixar outro horário marcado.",
        };
      }
      if (result.reason !== "ha_horario_livre") return { erro: result.reason, detalhes: REFUSALS[result.reason] };
      offered.add(contact.id, result.free);
      const livres = result.free.slice(0, 5).map((start) => DateTime.fromJSDate(start, { zone: timezone }).toFormat("yyyy-MM-dd'T'HH:mm"));
      return { erro: result.reason, horarios_livres: livres, detalhes: REFUSALS.ha_horario_livre };
    },
  });
}

export function sairDaFila(waitlist: WaitlistService): Tool {
  return defineTool({
    name: "sair_da_fila",
    description: "Tira o cliente da fila de espera, quando ele disser que não quer mais esperar. Não cancela reuniões.",
    parameters: z.object({}),
    async run(_, contact) {
      const removed = await waitlist.leave(contact.id);
      return removed > 0 ? { saiu_da_fila: true } : { erro: "nao_estava_na_fila", detalhes: "Diga que ele não está em nenhuma fila de espera." };
    },
  });
}
