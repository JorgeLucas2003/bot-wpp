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

export type BookingRules = BusinessHours & Pick<Env, "MIN_NOTICE_HOURS" | "CHANGE_NOTICE_MINUTES" | "MAX_MEETINGS_PER_CLIENT">;

type Refused<Reason> = { ok: false; reason: Reason };
type BookingResult = { ok: true; appointment: Appointment } | Refused<BookingRefusal>;
/** Enquanto o cliente decidia, alguém pode ter apagado ou mudado a reunião, ou o prazo pode ter acabado. */
export type ChangeRefusal = "reuniao_nao_encontrada" | "prazo_encerrado";
type RescheduleResult = { ok: true; appointment: Appointment } | Refused<BookingRefusal | ChangeRefusal>;
type CancelResult = { ok: true } | Refused<ChangeRefusal>;

const slotKey = (start: Date) => start.toISOString();

export class BookingService {
  /** Reuniões que o bot está mudando agora: conferir com o Google no meio do caminho desfaria a mudança. */
  private readonly changing = new Set<string>();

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

  /** Como `available`, mas com os ocupados também. */
  grid(from: Date, to: Date): Interval[] {
    const start = new Date(Math.max(from.getTime(), this.earliestStart().getTime()));
    return freeSlots({ start, end: to }, [], this.hours);
  }

  /** Os horários da grade que começam de `from` a `to`, incluídos, livres ou não. */
  gridStarts(from: Date, to: Date): Date[] {
    return this.grid(from, this.endOf(to)).map((slot) => slot.start).filter((s) => s <= to);
  }

  /** Como `available`, mas `to` é o último início que serve, e não o fim da reunião. */
  async freeStarts(from: Date, to: Date): Promise<Date[]> {
    return (await this.available(from, this.endOf(to))).map((slot) => slot.start).filter((start) => start <= to);
  }

  private endOf(start: Date): Date {
    return new Date(start.getTime() + this.hours.MEETING_MINUTES * 60_000);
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

  /**
   * Muda uma reunião do cliente para outro horário da grade. `from` é o horário que ele viu:
   * se a reunião já não está nele, nada muda.
   */
  async reschedule(contactId: string, from: Date, to: Date): Promise<RescheduleResult> {
    const slot = slotStartingAt(to, this.hours);
    if (!slot) return { ok: false, reason: "fora_do_horario_de_atendimento" };
    if (slot.start <= new Date()) return { ok: false, reason: "horario_passado" };
    const appointment = await this.findUpcoming(contactId, from);
    if (!appointment) return { ok: false, reason: "reuniao_nao_encontrada" };
    if (!this.canChange(appointment)) return { ok: false, reason: "prazo_encerrado" };
    if (slot.start.getTime() === appointment.startsAt.getTime()) return { ok: true, appointment };
    if (slot.start < this.earliestStart()) return { ok: false, reason: "pouca_antecedencia" };
    if (await this.currentHolder(slot)) return { ok: false, reason: "horario_ocupado" };
    const busy = await this.google.busy(slot);
    if (busy.some((b) => overlaps(slot, b))) return { ok: false, reason: "horario_ocupado" };

    return this.whileChanging(appointment.id, async () => {
      const reserved = await this.claimSlot(appointment, slot);
      if (!reserved) return { ok: false, reason: "horario_ocupado" };
      const moved = await this.moveEvent(reserved, slot);
      // Quem acabou de escolher um horário próximo não precisa ser lembrado dele em seguida.
      const now = new Date();
      const past = (hours: number) => (addHours(slot.start, -hours) <= now ? now : null);
      const data = { reminder24hSentAt: past(24), reminder2hSentAt: past(2) };
      return { ok: true, appointment: await this.db.appointment.update({ where: { id: moved.id }, data }) };
    });
  }

  /** Cancela a reunião do cliente que começa em `start`, no Google e no banco. */
  async cancel(contactId: string, start: Date): Promise<CancelResult> {
    const appointment = await this.findUpcoming(contactId, start);
    if (!appointment) return { ok: false, reason: "reuniao_nao_encontrada" };
    if (!this.canChange(appointment)) return { ok: false, reason: "prazo_encerrado" };
    return this.whileChanging(appointment.id, async () => {
      try {
        await this.google.remove(appointment.googleEventId);
      } catch (error) {
        // Como na criação, a resposta pode ter se perdido depois de o Google apagar o evento.
        if (await this.google.get(appointment.googleEventId)) throw error;
      }
      await this.release(appointment);
      return { ok: true };
    });
  }

  /** Ainda dá tempo de o cliente cancelar ou remarcar sozinho. */
  canChange({ startsAt }: Pick<Appointment, "startsAt">): boolean {
    return startsAt.getTime() - Date.now() >= this.hours.CHANGE_NOTICE_MINUTES * 60_000;
  }

  /** Como o cliente muda a reunião depois, para ir junto da confirmação. */
  get howToChange(): string {
    const minutes = this.hours.CHANGE_NOTICE_MINUTES;
    const notice = minutes % 60 === 0 ? `${minutes / 60} hora${minutes === 60 ? "" : "s"}` : `${minutes} minutos`;
    return `Se precisar remarcar ou cancelar, é só escrever aqui${minutes > 0 ? ` até ${notice} antes` : ""}.`;
  }

  /** Quando são as próximas reuniões do cliente. */
  async upcomingStarts(contactId: string): Promise<Date[]> {
    const where = { contactId, status: "CONFIRMED" as const, startsAt: { gt: new Date() } };
    return (await this.db.appointment.findMany({ where, select: { startsAt: true } })).map((a) => a.startsAt);
  }

  /** Registra que o cliente vem. Devolve null se a reunião não está mais nesse horário. */
  async confirmAttendance(contactId: string, start: Date): Promise<{ appointment: Appointment; alreadyConfirmed: boolean } | null> {
    const found = await this.findUpcoming(contactId, start);
    if (!found) return null;
    if (found.attendanceConfirmedAt) return { appointment: found, alreadyConfirmed: true };
    const appointment = await this.db.appointment.update({
      where: { id: found.id },
      data: { attendanceConfirmedAt: new Date() },
    });
    await this.markInCalendar(appointment, true);
    return { appointment, alreadyConfirmed: false };
  }

  /** A cor é só um sinal para a equipe: se falhar, o que vale é o banco. */
  private async markInCalendar({ id, googleEventId }: Appointment, confirmed: boolean): Promise<void> {
    await this.google
      .markAttendance(googleEventId, confirmed)
      .catch((err) => this.log.error({ err, id }, "não consegui marcar a presença na agenda"));
  }

  /** A reunião futura do cliente nesse horário, já conferida com o Google. */
  async findUpcoming(contactId: string, start: Date): Promise<Appointment | null> {
    if (start <= new Date()) return null;
    const found = await this.db.appointment.findFirst({ where: { contactId, status: "CONFIRMED", startsAt: start } });
    if (!found) return null;
    const synced = await this.sync(found);
    return synced.status === "CONFIRMED" && synced.startsAt.getTime() === start.getTime() ? synced : null;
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
    if (this.changing.has(appointment.id)) return appointment;
    return this.syncNow(appointment);
  }

  private async syncNow(appointment: Appointment): Promise<Appointment> {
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

  private async whileChanging<T>(id: string, change: () => Promise<T>): Promise<T> {
    this.changing.add(id);
    try {
      return await change();
    } finally {
      this.changing.delete(id);
    }
  }

  /** Guarda o horário novo antes de falar com o Google. O antigo continua ocupado na agenda até a mudança. */
  private async claimSlot(appointment: Appointment, slot: Interval): Promise<Appointment | null> {
    try {
      return await this.db.appointment.update({ where: { id: appointment.id }, data: { slotKey: slotKey(slot.start) } });
    } catch (error) {
      if (isUniqueViolation(error)) return null; // outro cliente chegou primeiro
      throw error;
    }
  }

  private async moveEvent(appointment: Appointment, slot: Interval): Promise<Appointment> {
    try {
      return await this.confirm(appointment, await this.google.move(appointment.googleEventId, slot));
    } catch (error) {
      // Se a mudança valeu e só a resposta se perdeu, segue. Se não valeu, isto devolve o horário guardado.
      const synced = await this.syncNow(appointment);
      if (synced.status === "CONFIRMED" && synced.startsAt.getTime() === slot.start.getTime()) return synced;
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
    // Diferente se o bot caiu no meio de uma remarcação. Nulo é a colisão tratada abaixo.
    const wrongKey = appointment.slotKey !== null && appointment.slotKey !== slotKey(event.start);
    const changed =
      moved ||
      wrongKey ||
      appointment.status !== "CONFIRMED" ||
      event.end.getTime() !== appointment.endsAt.getTime() ||
      event.meetUrl !== appointment.meetUrl;
    if (!changed) return appointment;
    // A presença valia para o horário antigo.
    if (moved && appointment.attendanceConfirmedAt) await this.markInCalendar(appointment, false);
    const data = {
      status: "CONFIRMED" as const,
      startsAt: event.start,
      endsAt: event.end,
      meetUrl: event.meetUrl,
      ...(moved && { reminder24hSentAt: null, reminder2hSentAt: null, attendanceConfirmedAt: null, followUpSentAt: null }),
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
