import { DateTime } from "luxon";
import { schedule } from "node-cron";
import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import type { Appointment } from "../../generated/prisma/client.js";
import type { Logger } from "../../lib/logger.js";
import { isAllowed } from "../../lib/phone.js";
import { addHours, formatDateTime } from "../../lib/time.js";
import { ATTENDANCE_QUESTION } from "./attendance.js";
import type { BookingService } from "../calendar/booking.service.js";

type RemindersConfig = Pick<Env, "ALLOWED_PHONES" | "REMINDER_CRON" | "TIMEZONE">;
type Send = (contactId: string, text: string) => Promise<void>;
type Marker = "reminder24hSentAt" | "reminder2hSentAt";

export class RemindersJob {
  private running = false;

  constructor(
    private readonly db: Db,
    private readonly booking: BookingService,
    private readonly send: Send,
    private readonly config: RemindersConfig,
    private readonly log: Logger,
  ) {}

  /** Devolve a função que para o agendamento. */
  start(): () => Promise<void> {
    const task = schedule(this.config.REMINDER_CRON, () => this.run());
    return async () => {
      await task.destroy();
    };
  }

  /** Envia os lembretes que venceram e devolve quantos saíram. */
  async run(now = new Date()): Promise<number> {
    if (this.running) return 0; // a rodada anterior ainda não terminou
    this.running = true;
    try {
      // Todas, e não só as próximas: uma reunião distante pode ter sido antecipada na agenda.
      await this.booking.syncUpcoming(undefined, now);
      const upcoming = await this.db.appointment.findMany({
        where: {
          status: "CONFIRMED",
          startsAt: { gt: now, lte: addHours(now, 24) },
          reminder2hSentAt: null,
        },
        include: { contact: true },
        orderBy: { startsAt: "asc" },
      });
      let sent = 0;
      for (const { contact, ...appointment } of upcoming) {
        if (!dueReminder(appointment, now) || !isAllowed(contact.phone, this.config.ALLOWED_PHONES)) continue;
        try {
          if (await this.remind(appointment, now)) sent++;
        } catch (err) {
          this.log.error({ err, id: appointment.id }, "lembrete não enviado");
        }
      }
      return sent;
    } catch (err) {
      this.log.error({ err }, "a rodada de lembretes falhou");
      return 0;
    } finally {
      this.running = false;
    }
  }

  private async remind(stored: Appointment, now: Date): Promise<boolean> {
    // Alguém pode ter apagado ou mudado o evento direto na agenda.
    const appointment = await this.booking.sync(stored);
    const marker = appointment.status === "CONFIRMED" ? dueReminder(appointment, now) : null;
    if (!marker) return false;

    // Marca antes de enviar: se o bot cair no meio, é melhor faltar um lembrete do que repetir.
    const { count } = await this.db.appointment.updateMany({
      where: { id: appointment.id, [marker]: null },
      data: { [marker]: now },
    });
    if (count === 0) return false;

    try {
      await this.send(appointment.contactId, reminderText(appointment, this.config.TIMEZONE, now));
      return true;
    } catch (error) {
      // Se só a resposta demorou, a mensagem pode ter saído: não tenta de novo.
      if ((error as Error).name !== "TimeoutError") {
        await this.db.appointment.update({ where: { id: appointment.id }, data: { [marker]: null } });
      }
      throw error;
    }
  }
}

/**
 * Qual lembrete está vencido, se houver. Quem marcou já dentro do prazo não recebe aquele lembrete:
 * agendar para daqui a 5 horas e ser lembrado na mesma hora só atrapalha.
 */
function dueReminder(
  a: Pick<Appointment, "startsAt" | "createdAt" | Marker>,
  now: Date,
): Marker | null {
  const due = (hours: number) => {
    const at = addHours(a.startsAt, -hours);
    return at <= now && a.createdAt <= at;
  };
  if (a.startsAt <= now) return null;
  if (addHours(a.startsAt, -2) <= now) return due(2) && !a.reminder2hSentAt ? "reminder2hSentAt" : null;
  return due(24) && !a.reminder24hSentAt ? "reminder24hSentAt" : null;
}

function reminderText(appointment: Appointment, timezone: string, now: Date): string {
  const day = (date: Date) => DateTime.fromJSDate(date, { zone: timezone }).startOf("day");
  const when = day(appointment.startsAt).equals(day(now)) ? "hoje" : "amanhã"; // o lembrete sai no máximo 24 h antes
  const firstName = appointment.attendeeName.split(" ")[0];
  return [
    `Olá, ${firstName}! Passando para lembrar: sua reunião é *${when}*.`,
    // A data completa fica: é por ela que o "sim" encontra a reunião.
    `📅 *${formatDateTime(appointment.startsAt, timezone)}*`,
    `Assunto: ${appointment.subject}`,
    ...(appointment.meetUrl ? [`Link: ${appointment.meetUrl}`] : []),
    "",
    ...(appointment.attendanceConfirmedAt ? [] : [ATTENDANCE_QUESTION]),
    "Se precisar remarcar ou cancelar, é só responder por aqui.",
  ].join("\n");
}
