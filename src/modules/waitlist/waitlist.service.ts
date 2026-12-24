import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import type { WaitlistEntry } from "../../generated/prisma/client.js";
import type { Logger } from "../../lib/logger.js";
import { isAllowed } from "../../lib/phone.js";
import { isPoliteHour, maybeSent, repeat } from "../../lib/proactive.js";
import { addHours, formatDateTime } from "../../lib/time.js";
import type { BookingService } from "../calendar/booking.service.js";
import { isPaused } from "../conversation/pause.service.js";

const MAX_PER_CLIENT = 3;
const MAX_DAYS = 31;
// Por quanto tempo só um cliente recebe a oferta de um horário, antes de ela passar ao próximo da fila.
const EXCLUSIVE_HOURS = 1;
const OFFER_VISIBLE_HOURS = 24;

export type JoinResult =
  | { ok: true }
  | { ok: false; reason: "sem_atendimento_no_periodo" | "periodo_longo" | "limite_da_fila" }
  | { ok: false; reason: "ha_horario_livre"; free: Date[] };

type WaitlistConfig = Pick<Env, "ALLOWED_PHONES" | "REMINDER_CRON" | "TIMEZONE">;

/** Avisa o cliente quando vaga um horário que ele queria. Cada pedido rende um aviso só. */
export class WaitlistService {
  private running = false;

  constructor(
    private readonly db: Db,
    private readonly booking: BookingService,
    private readonly send: (contactId: string, text: string) => Promise<void>,
    private readonly config: WaitlistConfig,
    private readonly log: Logger,
  ) {}

  /** Põe o cliente na fila por uma reunião que comece entre `from` e `to`. */
  async join(contactId: string, from: Date, to: Date): Promise<JoinResult> {
    if (to.getTime() - from.getTime() > MAX_DAYS * 24 * 3_600_000) return { ok: false, reason: "periodo_longo" };
    // Um horário fora da grade nunca vagaria, e o cliente esperaria para sempre.
    if (this.booking.gridStarts(from, to).length === 0) return { ok: false, reason: "sem_atendimento_no_periodo" };
    const free = await this.booking.freeStarts(from, to);
    if (free.length > 0) return { ok: false, reason: "ha_horario_livre", free };

    const active = await this.active(contactId);
    if (active.some((e) => e.startsFrom.getTime() === from.getTime() && e.startsTo.getTime() === to.getTime())) return { ok: true };
    if (active.length >= MAX_PER_CLIENT) return { ok: false, reason: "limite_da_fila" };
    await this.db.waitlistEntry.create({ data: { contactId, startsFrom: from, startsTo: to } });
    return { ok: true };
  }

  /** Tira o cliente da fila e devolve quantos pedidos ele tinha. */
  async leave(contactId: string): Promise<number> {
    return (await this.db.waitlistEntry.deleteMany({ where: { contactId, offeredAt: null } })).count;
  }

  /** O que o cliente ainda espera. */
  active(contactId: string): Promise<WaitlistEntry[]> {
    return this.db.waitlistEntry.findMany({
      where: { contactId, offeredAt: null, startsTo: { gt: new Date() } },
      orderBy: { startsFrom: "asc" },
    });
  }

  /** O último horário que o bot ofereceu a ele, se ainda fizer sentido. */
  async recentOffer(contactId: string): Promise<Date | null> {
    const entry = await this.db.waitlistEntry.findFirst({
      where: { contactId, offeredAt: { gt: addHours(new Date(), -OFFER_VISIBLE_HOURS) }, offeredStart: { gt: new Date() } },
      orderBy: { offeredAt: "desc" },
    });
    return entry?.offeredStart ?? null;
  }

  start(): () => Promise<void> {
    return repeat(this.config.REMINDER_CRON, () => this.run());
  }

  /**
   * Procura horários vagos para quem está na fila, por ordem de chegada, e devolve quantos avisos saíram.
   * Olha a agenda, e não os cancelamentos: assim vale também o que a equipe apagar ou mudar à mão.
   */
  async run(now = new Date()): Promise<number> {
    if (this.running || !isPoliteHour(now, this.config.TIMEZONE)) return 0;
    this.running = true;
    try {
      return await this.offerFreed(now);
    } catch (err) {
      this.log.error({ err }, "a rodada da fila de espera falhou");
      return 0;
    } finally {
      this.running = false;
    }
  }

  private async offerFreed(now: Date): Promise<number> {
    await this.db.waitlistEntry.deleteMany({
      where: { OR: [{ offeredAt: null, startsTo: { lte: now } }, { offeredStart: { lte: now } }] },
    });
    const offers = await this.db.waitlistEntry.findMany({ where: { offeredAt: { gt: addHours(now, -EXCLUSIVE_HOURS) } } });
    const held = new Set(offers.map((o) => o.offeredStart!.getTime()));
    const contacted = new Set<string>();

    const waiting = await this.db.waitlistEntry.findMany({
      where: { offeredAt: null },
      include: { contact: true },
      orderBy: { createdAt: "asc" },
    });
    for (const { contact, ...entry } of waiting) {
      // Se uma pessoa está cuidando da conversa, a vez passa ao próximo.
      if (contacted.has(contact.id) || isPaused(contact, now) || !isAllowed(contact.phone, this.config.ALLOWED_PHONES)) continue;
      try {
        if (await this.alreadyBooked(entry)) {
          await this.db.waitlistEntry.delete({ where: { id: entry.id } });
          continue;
        }
        const start = (await this.booking.freeStarts(entry.startsFrom, entry.startsTo)).find((s) => !held.has(s.getTime()));
        if (!start) continue;
        held.add(start.getTime());
        await this.offer(entry, contact.name, start, now);
        contacted.add(contact.id);
      } catch (err) {
        this.log.error({ err, id: entry.id }, "não consegui avisar quem está na fila de espera");
      }
    }
    return contacted.size;
  }

  private async alreadyBooked(entry: WaitlistEntry): Promise<boolean> {
    const starts = await this.booking.upcomingStarts(entry.contactId);
    return starts.some((s) => s >= entry.startsFrom && s <= entry.startsTo);
  }

  private async offer(entry: WaitlistEntry, name: string | null, start: Date, now: Date): Promise<void> {
    // Marca antes de enviar, como nos lembretes: se o bot cair no meio, não repete.
    await this.db.waitlistEntry.update({ where: { id: entry.id }, data: { offeredStart: start, offeredAt: now } });
    try {
      await this.send(entry.contactId, offerText(name, formatDateTime(start, this.config.TIMEZONE)));
    } catch (error) {
      if (!maybeSent(error)) {
        await this.db.waitlistEntry.update({ where: { id: entry.id }, data: { offeredStart: null, offeredAt: null } });
      }
      throw error;
    }
  }
}

function offerText(name: string | null, when: string): string {
  return [
    `Olá${name ? `, ${name.split(" ")[0]}` : ""}! Vagou um horário que você queria:`,
    `📅 *${when}*`,
    "",
    "Quer ficar com ele? É só responder por aqui. Ele ainda não está reservado: fica com quem confirmar primeiro.",
  ].join("\n");
}
