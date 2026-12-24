import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import type { Appointment } from "../../generated/prisma/client.js";
import type { Logger } from "../../lib/logger.js";
import { isAllowed } from "../../lib/phone.js";
import { isPoliteHour, maybeSent, repeat } from "../../lib/proactive.js";
import { addHours, formatDateTime } from "../../lib/time.js";
import type { BookingService } from "../calendar/booking.service.js";
import { isPaused } from "../conversation/pause.service.js";

const AFTER_HOURS = 1;
// Depois disso, a mensagem já chegaria fora de hora.
const GIVE_UP_HOURS = 24;

type FollowUpConfig = Pick<Env, "ALLOWED_PHONES" | "REMINDER_CRON" | "TIMEZONE">;

/** Uma mensagem, uma hora depois da reunião, para quem não tem a próxima marcada. */
export class FollowUpJob {
  private running = false;

  constructor(
    private readonly db: Db,
    private readonly booking: BookingService,
    private readonly send: (contactId: string, text: string) => Promise<void>,
    private readonly config: FollowUpConfig,
    private readonly log: Logger,
  ) {}

  start(): () => Promise<void> {
    return repeat(this.config.REMINDER_CRON, () => this.run());
  }

  /** Devolve quantas mensagens saíram. */
  async run(now = new Date()): Promise<number> {
    if (this.running || !isPoliteHour(now, this.config.TIMEZONE)) return 0;
    this.running = true;
    try {
      const finished = await this.db.appointment.findMany({
        where: {
          status: "CONFIRMED",
          followUpSentAt: null,
          endsAt: { lte: addHours(now, -AFTER_HOURS), gt: addHours(now, -GIVE_UP_HOURS) },
        },
        include: { contact: true },
        orderBy: { endsAt: "asc" },
      });
      let sent = 0;
      for (const { contact, ...appointment } of finished) {
        // Se uma pessoa está na conversa, espera ela terminar.
        if (isPaused(contact, now) || !isAllowed(contact.phone, this.config.ALLOWED_PHONES)) continue;
        try {
          if (await this.followUp(appointment, now)) sent++;
        } catch (err) {
          this.log.error({ err, id: appointment.id }, "mensagem depois da reunião não enviada");
        }
      }
      return sent;
    } catch (err) {
      this.log.error({ err }, "a rodada de mensagens depois da reunião falhou");
      return 0;
    } finally {
      this.running = false;
    }
  }

  private async followUp(stored: Appointment, now: Date): Promise<boolean> {
    // A equipe pode ter apagado, adiado ou esticado a reunião direto na agenda.
    const appointment = await this.booking.sync(stored);
    if (appointment.status !== "CONFIRMED" || appointment.endsAt > addHours(now, -AFTER_HOURS)) return false;

    const { id, contactId } = appointment;
    const { count } = await this.db.appointment.updateMany({ where: { id, followUpSentAt: null }, data: { followUpSentAt: now } });
    if (count === 0) return false;
    const next = await this.db.appointment.count({ where: { contactId, status: "CONFIRMED", startsAt: { gt: now } } });
    if (next > 0) return false; // já tem a próxima: não precisa ser incomodado

    try {
      await this.send(contactId, followUpText(appointment, this.config.TIMEZONE));
      return true;
    } catch (error) {
      if (!maybeSent(error)) await this.db.appointment.update({ where: { id }, data: { followUpSentAt: null } });
      throw error;
    }
  }
}

// O bot não sabe se o cliente apareceu: o texto serve também para quem faltou.
function followUpText({ attendeeName, startsAt, subject }: Appointment, timezone: string): string {
  return [
    `Olá, ${attendeeName.split(" ")[0]}! Ficou alguma dúvida sobre a nossa reunião?`,
    `📅 *${formatDateTime(startsAt, timezone)}*: ${subject}`,
    "",
    "Se quiser marcar a próxima, ou se não conseguiu participar, é só responder por aqui.",
  ].join("\n");
}
