import { z } from "zod";
import type { Db } from "../../../db/client.js";
import { formatDateTime, parseLocal } from "../../../lib/time.js";
import type { BookingService } from "../../calendar/booking.service.js";
import type { Confirmations } from "./confirmations.js";
import type { OfferedSlots } from "./offered-slots.js";
import { defineTool, DirectReply, type Tool } from "./tool.js";

export function agendarReuniao(
  db: Db,
  booking: BookingService,
  offered: OfferedSlots,
  confirmations: Confirmations,
  timezone: string,
): Tool {
  return defineTool({
    name: "agendar_reuniao",
    description:
      "Cria a reunião na agenda, com link do Google Meet, e envia o convite por e-mail. " +
      "Use depois de consultar_agenda, assim que tiver o horário, o nome e o e-mail. " +
      "A primeira chamada não agenda: o sistema mostra os dados ao cliente e pergunta se pode confirmar. " +
      "Quando ele disser que sim, chame de novo com os mesmos dados, e o sistema envia a confirmação com o link. Se ele mudar algum dado, chame com o dado novo.",
    parameters: z.object({
      nome: z.string().trim().min(2).describe("Nome completo do cliente"),
      email: z.email().describe("E-mail informado pelo cliente"),
      data_hora_inicio: z.string().describe("Início da reunião: AAAA-MM-DDTHH:MM, no horário do escritório"),
      assunto: z.string().trim().min(3).max(200).describe("Assunto, em poucas palavras"),
    }),
    async run({ nome, email, data_hora_inicio, assunto }, contact, turn) {
      const start = parseLocal(data_hora_inicio, timezone)?.toJSDate();
      if (!start) return { erro: "data_invalida", detalhes: "Use AAAA-MM-DDTHH:MM." };
      // A regra "nunca inventar disponibilidade" é garantida aqui, não só no prompt.
      if (!offered.has(contact.id, start)) {
        return { erro: "horario_nao_consultado", detalhes: "Chame consultar_agenda e ofereça um horário livre." };
      }

      const request = { name: nome, email, subject: assunto, start };
      if (!confirmations.check(contact.id, request, turn)) {
        // Escrito aqui, e não pela IA, para o cliente sempre ver exatamente o que será marcado.
        return new DirectReply(
          `Confira os dados da reunião:\n\n*Quando:* ${formatDateTime(start, timezone)}\n*Nome:* ${nome}\n` +
            `*E-mail:* ${email}\n*Assunto:* ${assunto}\n\nPosso confirmar?`,
        );
      }

      const result = await booking.book({ contactId: contact.id, ...request });
      confirmations.clear(contact.id);
      offered.clear(contact.id); // o que foi mostrado antes já não vale
      if (!result.ok) {
        return { erro: result.reason, detalhes: "Chame consultar_agenda de novo e ofereça outro horário." };
      }
      await db.contact.update({ where: { id: contact.id }, data: { name: nome, email } });
      const { startsAt, meetUrl } = result.appointment;
      // Também escrito aqui, para o link nunca faltar nem sair errado.
      return new DirectReply(
        `Reunião marcada! ✅\n\n*Quando:* ${formatDateTime(startsAt, timezone)}\n` +
          `*Link do Google Meet:* ${meetUrl ?? "vai no convite por e-mail"}\n\nO convite foi enviado para ${email}. Até lá!`,
        { agendado: true },
      );
    },
  });
}
