import type { Env } from "../../config/env.js";
import type { Appointment, Contact } from "../../generated/prisma/client.js";
import type { Logger } from "../../lib/logger.js";
import { formatDateTime } from "../../lib/time.js";
import type { AdminAlert } from "../ai/admin-alert.js";
import { isClearYes } from "../ai/tools/confirmations.js";
import type { BookingService } from "../calendar/booking.service.js";

export const ATTENDANCE_QUESTION = "Você confirma a presença? Responda *sim* para confirmar.";

/** A presença do cliente na reunião: o lembrete pergunta, e a resposta fica no banco e na agenda. */
export class Attendance {
  constructor(
    private readonly booking: BookingService,
    private readonly alertAdmin: AdminAlert | null,
    private readonly config: Pick<Env, "TIMEZONE">,
    private readonly log: Logger,
  ) {}

  /**
   * Um "sim" claro logo depois do lembrete é resolvido aqui, sem depender da IA nem de ela estar pausada.
   * Devolve null quando a mensagem é outra coisa.
   */
  async answerReminder(contact: Contact, text: string, previous: string | null): Promise<string | null> {
    if (!previous?.includes(ATTENDANCE_QUESTION) || !isClearYes(text, "presenca")) return null;
    const starts = await this.booking.upcomingStarts(contact.id);
    const start = starts.find((s) => previous.includes(formatDateTime(s, this.config.TIMEZONE)));
    return start ? this.confirm(contact, start) : null;
  }

  /**
   * Registra a presença e devolve o que dizer ao cliente, ou null se a reunião não está mais nesse horário.
   * `message` vai no aviso à equipe: o cliente pode ter dito mais que "sim", como que vai atrasar.
   */
  async confirm(contact: Contact, start: Date, message?: string): Promise<string | null> {
    const result = await this.booking.confirmAttendance(contact.id, start);
    if (!result) return null;
    const { appointment, alreadyConfirmed } = result;
    if (!alreadyConfirmed) await this.notifyTeam(contact, appointment, message);
    return (
      `Presença confirmada! ✅\n\n*Quando:* ${formatDateTime(appointment.startsAt, this.config.TIMEZONE)}\n` +
      `${appointment.meetUrl ? `*Link do Google Meet:* ${appointment.meetUrl}\n` : ""}\nAté lá!`
    );
  }

  /** A presença já foi registrada: se o aviso não sair, o cliente não precisa saber. */
  private async notifyTeam(contact: Contact, { subject, startsAt }: Appointment, message?: string): Promise<void> {
    const details = `Assunto: ${subject}\nQuando: ${formatDateTime(startsAt, this.config.TIMEZONE)}${message ? `\nEle escreveu: ${message}` : ""}`;
    await this.alertAdmin?.("✅ *Cliente confirmou a presença*", contact, details).catch((err) =>
      this.log.error({ err }, "não consegui avisar o administrador"),
    );
  }
}
