import { z } from "zod";
import { formatDateTime, parseLocal } from "../../../lib/time.js";
import type { BookingService, ChangeRefusal } from "../../calendar/booking.service.js";
import type { AdminAlert } from "../admin-alert.js";
import { REFUSALS } from "./agendar-reuniao.js";
import type { Confirmations } from "./confirmations.js";
import type { OfferedSlots } from "./offered-slots.js";
import { defineTool, DirectReply, type Tool } from "./tool.js";

export const RESCHEDULED_REPLY = "Reunião remarcada!";
export const CANCELLED_REPLY = "Reunião cancelada.";
export const INVALID_DATE = { erro: "data_invalida", detalhes: "Use AAAA-MM-DDTHH:MM." };
const CHANGE_REFUSALS: Record<ChangeRefusal, string> = {
  reuniao_nao_encontrada:
    "O cliente não tem reunião nesse horário, ou ela acabou de ser mudada pela equipe. Confira \"Próximas reuniões\". " +
    "Se continuar em dúvida, chame chamar_humano.",
  prazo_encerrado:
    "Está em cima da hora, e a reunião continua marcada. Chame chamar_humano agora, com o pedido do cliente e o horário da reunião. " +
    "Depois diga que não dá mais para mudar por aqui, mas que a equipe foi avisada.",
};
export const refuse = (reason: ChangeRefusal) => ({ erro: reason, detalhes: CHANGE_REFUSALS[reason] });
const isChangeRefusal = (reason: string): reason is ChangeRefusal => reason in CHANGE_REFUSALS;

export const reuniao = z
  .string()
  .describe("Início atual da reunião, como está em \"Próximas reuniões\": AAAA-MM-DDTHH:MM");

export function remarcarReuniao(
  booking: BookingService,
  offered: OfferedSlots,
  confirmations: Confirmations,
  notifyTeam: AdminAlert,
  timezone: string,
): Tool {
  return defineTool({
    name: "remarcar_reuniao",
    description:
      "Muda o horário de uma reunião que o cliente já tem. Use depois de consultar_agenda, quando ele escolher o novo horário. " +
      "A primeira chamada não muda nada: o sistema mostra a mudança ao cliente e pergunta se pode remarcar. " +
      "Quando ele disser que sim, chame de novo com os mesmos dados.",
    parameters: z.object({
      reuniao,
      novo_horario: z.string().describe("Novo início: AAAA-MM-DDTHH:MM, no horário do escritório"),
    }),
    async run({ reuniao, novo_horario }, contact, turn) {
      const from = parseLocal(reuniao, timezone)?.toJSDate();
      const to = parseLocal(novo_horario, timezone)?.toJSDate();
      if (!from || !to) return INVALID_DATE;
      const current = await booking.findUpcoming(contact.id, from);
      if (!current) return refuse("reuniao_nao_encontrada");
      if (!booking.canChange(current)) return refuse("prazo_encerrado");
      if (from.getTime() === to.getTime()) {
        return { erro: "mesmo_horario", detalhes: "A reunião já está nesse horário. Diga isso e pergunte qual horário ele prefere." };
      }
      if (!offered.has(contact.id, to)) {
        return { erro: "horario_nao_consultado", detalhes: "Chame consultar_agenda e ofereça um horário livre." };
      }

      const question = confirmations.check(contact.id, { kind: "remarcar", subject: current.subject, from, to }, turn);
      if (question) return new DirectReply(question);

      const result = await booking.reschedule(contact.id, from, to);
      confirmations.clear(contact.id);
      offered.clear(contact.id); // o que foi mostrado antes já não vale
      if (!result.ok) {
        if (isChangeRefusal(result.reason)) return refuse(result.reason);
        return { erro: result.reason, detalhes: REFUSALS[result.reason] ?? "Chame consultar_agenda de novo e ofereça outro horário." };
      }
      const { subject, attendeeEmail, meetUrl } = result.appointment;
      const [before, now] = [formatDateTime(from, timezone), formatDateTime(to, timezone)];
      await notifyTeam("🔁 *Reunião remarcada pelo cliente*", contact, `Assunto: ${subject}\nDe: ${before}\nPara: ${now}`);
      return new DirectReply(
        `${RESCHEDULED_REPLY} ✅\n\n*Novo horário:* ${now}\n` +
          `*Link do Google Meet:* ${meetUrl ?? "vai no convite por e-mail"}\n\nO convite atualizado foi enviado para ${attendeeEmail}. ${booking.howToChange}\n\nAté lá!`,
        { remarcado: true },
      );
    },
  });
}

export function cancelarReuniao(
  booking: BookingService,
  confirmations: Confirmations,
  notifyTeam: AdminAlert,
  timezone: string,
): Tool {
  return defineTool({
    name: "cancelar_reuniao",
    description:
      "Cancela uma reunião que o cliente já tem. A primeira chamada não cancela: o sistema mostra a reunião ao cliente " +
      "e pergunta se pode cancelar. Quando ele disser que sim, chame de novo com os mesmos dados.",
    parameters: z.object({ reuniao }),
    async run({ reuniao }, contact, turn) {
      const start = parseLocal(reuniao, timezone)?.toJSDate();
      if (!start) return INVALID_DATE;
      const current = await booking.findUpcoming(contact.id, start);
      if (!current) return refuse("reuniao_nao_encontrada");
      if (!booking.canChange(current)) return refuse("prazo_encerrado");

      const { subject } = current;
      const question = confirmations.check(contact.id, { kind: "cancelar", subject, start }, turn);
      if (question) return new DirectReply(question);

      const result = await booking.cancel(contact.id, start);
      confirmations.clear(contact.id);
      if (!result.ok) return refuse(result.reason);
      const when = formatDateTime(start, timezone);
      await notifyTeam("❌ *Reunião cancelada pelo cliente*", contact, `Assunto: ${subject}\nEra: ${when}`);
      return new DirectReply(
        `${CANCELLED_REPLY}\n\n*Era:* ${when}\n*Assunto:* ${subject}\n\nSe quiser marcar outro dia, é só me dizer por aqui.`,
        { cancelado: true },
      );
    },
  });
}
