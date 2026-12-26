import { z } from "zod";
import type { Db } from "../../../db/client.js";
import { formatDateTime, parseLocal } from "../../../lib/time.js";
import type { BookingRefusal, BookingService } from "../../calendar/booking.service.js";
import type { Confirmations } from "./confirmations.js";
import type { OfferedSlots } from "./offered-slots.js";
import { clientSubject, subjectIsFromClient } from "./subject.js";
import { defineTool, DirectReply, type Tool } from "./tool.js";

export const REFUSALS: Partial<Record<BookingRefusal, string>> = {
  limite_de_reunioes:
    "O cliente já tem o máximo de reuniões futuras. Diga isso com gentileza e ofereça remarcar uma delas ou chamar alguém da equipe.",
  pouca_antecedencia: "Está em cima da hora para esse horário. Chame consultar_agenda de novo e ofereça um mais tarde.",
};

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
      "Cria uma reunião nova na agenda, com link do Google Meet, e envia o convite por e-mail. " +
      "Use depois de consultar_agenda, assim que tiver o horário, o nome e o e-mail. " +
      "A primeira chamada não agenda: o sistema mostra os dados ao cliente e pergunta se pode confirmar. " +
      "Quando ele disser que sim, chame de novo com os mesmos dados, e o sistema envia a confirmação com o link. Se ele mudar algum dado, chame com o dado novo. " +
      "Para mudar o horário de uma reunião que já existe, use remarcar_reuniao.",
    parameters: z.object({
      nome: z.string().trim().min(2).describe("Nome completo do cliente"),
      email: z.email().describe("E-mail informado pelo cliente"),
      data_hora_inicio: z.string().describe("Início da reunião: AAAA-MM-DDTHH:MM, no horário do escritório"),
      assunto: z.string().trim().min(3).max(200).describe("Assunto, em poucas palavras, só com o que o cliente disse. Se ele não disse, pergunte antes"),
      trecho_do_assunto: z.string().optional().describe("Cópia exata das palavras do cliente que dizem o assunto. Vazio se ele não disse"),
    }),
    async run({ nome, email, data_hora_inicio, assunto, trecho_do_assunto }, contact, turn) {
      const start = parseLocal(data_hora_inicio, timezone)?.toJSDate();
      if (!start) return { erro: "data_invalida", detalhes: "Use AAAA-MM-DDTHH:MM." };
      // A regra "nunca inventar disponibilidade" é garantida aqui, não só no prompt.
      if (!offered.has(contact.id, start)) {
        return { erro: "horario_nao_consultado", detalhes: "Chame consultar_agenda e ofereça um horário livre." };
      }

      if (await booking.atLimit(contact.id)) return { erro: "limite_de_reunioes", detalhes: REFUSALS.limite_de_reunioes };

      // Sem isto, a IA preenchia o assunto com um serviço qualquer do escritório.
      if (confirmations.pending(contact.id)?.kind !== "agendar" && !subjectIsFromClient(trecho_do_assunto ?? "", turn)) {
        return {
          erro: "assunto_nao_informado",
          detalhes: 'O cliente ainda não disse do que quer tratar. Pergunte agora, em uma frase: "Qual é o assunto da reunião?" Não sugira um. Se ele já respondeu, chame de novo com o trecho exato.',
        };
      }

      const request = { name: nome, email, subject: clientSubject(assunto, trecho_do_assunto ?? "", turn), start };
      // Escrita pelo código, e não pela IA, para o cliente sempre ver exatamente o que será marcado.
      const question = confirmations.check(contact.id, { kind: "agendar", ...request }, turn);
      if (question) return new DirectReply(question);

      const result = await booking.book({ contactId: contact.id, ...request });
      confirmations.clear(contact.id);
      offered.clear(contact.id); // o que foi mostrado antes já não vale
      if (!result.ok) {
        return { erro: result.reason, detalhes: REFUSALS[result.reason] ?? "Chame consultar_agenda de novo e ofereça outro horário." };
      }
      await db.contact.update({ where: { id: contact.id }, data: { name: nome, email } });
      const { startsAt, meetUrl } = result.appointment;
      // Também escrito aqui, para o link nunca faltar nem sair errado.
      return new DirectReply(
        `Reunião marcada! ✅\n\n*Quando:* ${formatDateTime(startsAt, timezone)}\n` +
          `*Link do Google Meet:* ${meetUrl ?? "vai no convite por e-mail"}\n\nO convite foi enviado para ${email}. ${booking.howToChange}\n\nAté lá!`,
        { agendado: true },
      );
    },
  });
}
