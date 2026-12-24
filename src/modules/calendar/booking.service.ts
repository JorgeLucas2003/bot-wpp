import { randomUUID } from "node:crypto";
import { isUniqueViolation, type Db } from "../../db/client.js";
import type { Env } from "../../config/env.js";
import type { Appointment } from "../../generated/prisma/client.js";
import type { Logger } from "../../lib/logger.js";
import { addHours } from "../../lib/time.js";
import type { CalendarEvent, GoogleCalendarClient } from "./google.client.js";
import { freeSlots, overlaps, slotStartingAt, type BusinessHours, type Interval } from "./slots.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RANGE_DAYS = 31;
// Uma reserva pendente há mais tempo que isso ficou órfã: o bot caiu no meio da criação.
const PENDING_TIMEOUT_MS = 2 * 60 * 1000;

export interface BookingRequest {
  contactId: string;
  name: string;
  email: string;
  subject: string;
  start: Date;
}

export type BookingRefusal =
  | "fora_do_horario_de_atendimento"
  | "horario_passado"
  | "pouca_antecedencia"
  | "limite_de_reunioes"
  | "horario_ocupado";

export type BookingRules = BusinessHours & Pick<Env, "MIN_NOTICE_HOURS" | "MAX_MEETINGS_PER_CLIENT">;

export type BookingResult = { ok: true; appointment: Appointment } | { ok: false; reason: BookingRefusal };

const slotKey = (start: Date) => start.toISOString();

export class BookingService {
  constructor(
    private readonly db: Db,
    private readonly google: GoogleCalendarClient,
    private readonly hours: BookingRules,
    private readonly log: Logger,
  ) {}

  /** Horários livres no período, respeitada a antecedência mínima, e por no máximo 31 dias. */
  async available(from: Date, to: Date): Promise<Interval[]> {
    const start = new Date(Math.max(from.getTime(), this.earliestStart().getTime()));
    const end = new Date(Math.min(to.getTime(), start.getTime() + MAX_RANGE_DAYS * DAY_MS));
    if (end <= start) return [];
    return freeSlots({ start, end }, await this.google.busy({ start, end }), this.hours);
  }

  /** Confere tudo no código, sem confiar no que a IA disse ao cliente. */
  async book(request: BookingRequest): Promise<BookingResult> {
    const slot = slotStartingAt(request.start, this.hours);
    if (!slot) return { ok: false, reason: "fora_do_horario_de_atendimento" };
    if (slot.start <= new Date()) return { ok: false, reason: "horario_passado" };

    const holder = await this.currentHolder(slot);
    if (holder) {
      // A IA pode chamar a ferramenta duas vezes para o mesmo pedido.
      const repeated = holder.contactId === request.contactId && holder.status === "CONFIRMED";
      return repeated ? { ok: true, appointment: holder } : { ok: false, reason: "horario_ocupado" };
    }

    if (slot.start < this.earliestStart()) return { ok: false, reason: "pouca_antecedencia" };
    if (await this.atLimit(request.contactId)) return { ok: false, reason: "limite_de_reunioes" };

    const busy = await this.google.busy(slot);
    if (busy.some((b) => overlaps(slot, b))) return { ok: false, reason: "horario_ocupado" };

    const reserved = await this.reserve(request, slot);
    if (!reserved) return { ok: false, reason: "horario_ocupado" };
    return { ok: true, appointment: await this.createEvent(reserved) };
  }

  /** O cliente já tem todas as reuniões futuras que pode ter. */
  async atLimit(contactId: string): Promise<boolean> {
    const count = await this.db.appointment.count({
      where: { contactId, status: { not: "CANCELLED" }, startsAt: { gt: new Date() } },
    });
    return count >= this.hours.MAX_MEETINGS_PER_CLIENT;
  }

  /**
   * Alinha com o Google as reuniões futuras, de um cliente ou de todos.
   * Se uma consulta falhar, aquela reunião fica como estava.
   */
  async syncUpcoming(contactId?: string, now = new Date()): Promise<void> {
    const upcoming = await this.db.appointment.findMany({
      where: { contactId, status: "CONFIRMED", startsAt: { gt: now } },
      orderBy: { startsAt: "asc" },
    });
    for (const appointment of upcoming) {
      await this.sync(appointment).catch((err) =>
        this.log.error({ err, id: appointment.id }, "não consegui conferir a reunião na agenda"),
      );
    }
  }

  /**
   * Alinha a reunião com o Google, onde alguém pode ter apagado ou mudado o evento à mão.
   * Uma reunião remarcada volta a ter direito aos dois lembretes.
   */
  async sync(appointment: Appointment): Promise<Appointment> {
    const event = await this.google.get(appointment.googleEventId);
    return event ? this.confirm(appointment, event) : this.release(appointment);
  }

  /** Resolve reservas que ficaram pela metade quando o bot caiu. */
  async recoverPending(): Promise<void> {
    const stuck = await this.db.appointment.findMany({
      where: { status: "PENDING", createdAt: { lt: new Date(Date.now() - PENDING_TIMEOUT_MS) } },
    });
    for (const appointment of stuck) {
      const { status } = await this.sync(appointment);
      this.log.info({ id: appointment.id, status }, "reserva pendente resolvida");
    }
  }

  private earliestStart(): Date {
    return addHours(new Date(), this.hours.MIN_NOTICE_HOURS);
  }

  private async currentHolder(slot: Interval): Promise<Appointment | null> {
    const holder = await this.db.appointment.findUnique({ where: { slotKey: slotKey(slot.start) } });
    if (!holder) return null;
    const inProgress = holder.status === "PENDING" && Date.now() - holder.createdAt.getTime() < PENDING_TIMEOUT_MS;
    if (inProgress) return holder;
    const synced = await this.sync(holder);
    return synced.slotKey === slotKey(slot.start) ? synced : null;
  }

  private async reserve(request: BookingRequest, slot: Interval): Promise<Appointment | null> {
    try {
      return await this.db.appointment.create({
        data: {
          contactId: request.contactId,
          attendeeName: request.name,
          attendeeEmail: request.email,
          subject: request.subject,
          startsAt: slot.start,
          endsAt: slot.end,
          slotKey: slotKey(slot.start),
          // O Google só aceita letras de "a" a "v" e números; um UUID sem hífens serve.
          googleEventId: randomUUID().replaceAll("-", ""),
        },
      });
    } catch (error) {
      if (isUniqueViolation(error)) return null; // outro cliente chegou primeiro
      throw error;
    }
  }

  private async createEvent(appointment: Appointment): Promise<Appointment> {
    try {
      const event = await this.google.create({
        id: appointment.googleEventId,
        start: appointment.startsAt,
        end: appointment.endsAt,
        subject: appointment.subject,
        attendeeName: appointment.attendeeName,
        attendeeEmail: appointment.attendeeEmail,
      });
      return await this.confirm(appointment, event);
    } catch (error) {
      // O erro não prova que o evento não existe: a resposta pode ter se perdido no caminho.
      // Se esta consulta também falhar, a reserva fica pendente e recoverPending resolve depois.
      const synced = await this.sync(appointment);
      if (synced.status === "CONFIRMED") return synced;
      throw error;
    }
  }

  private async confirm(appointment: Appointment, event: CalendarEvent): Promise<Appointment> {
    const moved = event.start.getTime() !== appointment.startsAt.getTime();
    const changed =
      moved ||
      appointment.status !== "CONFIRMED" ||
      event.end.getTime() !== appointment.endsAt.getTime() ||
      event.meetUrl !== appointment.meetUrl;
    if (!changed) return appointment;
    const data = {
      status: "CONFIRMED" as const,
      startsAt: event.start,
      endsAt: event.end,
      meetUrl: event.meetUrl,
      ...(moved && { reminder24hSentAt: null, reminder2hSentAt: null }),
    };
    const where = { id: appointment.id };
    try {
      return await this.db.appointment.update({ where, data: { ...data, slotKey: slotKey(event.start) } });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      // Alguém arrastou esta reunião para cima de outra. O Google já mostra o horário ocupado.
      return this.db.appointment.update({ where, data: { ...data, slotKey: null } });
    }
  }

  private release(appointment: Appointment): Promise<Appointment> {
    return this.db.appointment.update({
      where: { id: appointment.id },
      data: { status: "CANCELLED", slotKey: null },
    });
  }
}
