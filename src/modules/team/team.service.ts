import { DateTime } from "luxon";
import { schedule } from "node-cron";
import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import type { Contact } from "../../generated/prisma/client.js";
import { maskPhone, type Logger } from "../../lib/logger.js";
import { samePhone } from "../../lib/phone.js";
import { addHours } from "../../lib/time.js";
import type { BookingService } from "../calendar/booking.service.js";
import { isPaused } from "../conversation/pause.service.js";
import type { IncomingMessage } from "../whatsapp/webhook.filter.js";
import { parseCommand, phoneInAlert, plain, type Command } from "./commands.js";

// Quando o WhatsApp volta de uma queda, chegam mensagens antigas: um comando de ontem não vale mais.
const MAX_COMMAND_AGE_MS = 10 * 60 * 1000;
// Depois disso, um pedido sem resposta sai do resumo.
const WAITING_DAYS = 7;

const HELP = `🤖 *O que você pode escrever aqui*
*hoje* ou *amanhã*: as reuniões do dia e quem espera a equipe
*religar Maria* ou *religar 7777*: o bot volta a atender o cliente, pelo nome ou pelo fim do telefone
*religar*, respondendo a um aviso do bot: vale para o cliente do aviso`;

type TeamConfig = Pick<Env, "ADMIN_WHATSAPP" | "BUSINESS_DAYS" | "HANDOFF_PAUSE_HOURS" | "TEAM_SUMMARY_TIME" | "TIMEZONE">;

/** O que a equipe faz pelo WhatsApp do administrador: comandos e o resumo da manhã. */
export class TeamService {
  constructor(
    private readonly db: Db,
    private readonly booking: BookingService | null,
    private readonly send: (text: string) => Promise<unknown>,
    private readonly config: TeamConfig,
    private readonly log: Logger,
  ) {}

  /** Devolve false se a mensagem não é um comando da equipe. */
  async handle(message: IncomingMessage): Promise<boolean> {
    if (!this.config.ADMIN_WHATSAPP || !samePhone(message.phone, this.config.ADMIN_WHATSAPP)) return false;
    const command = message.type === "TEXT" ? parseCommand(message.content) : null;
    if (!command) return false;
    if (Date.now() - message.sentAt.getTime() > MAX_COMMAND_AGE_MS) return true;
    this.log.info({ comando: command.kind }, "comando da equipe");
    // Um erro aqui faria a Evolution repetir o comando.
    try {
      await this.send(await this.answer(command, message.quoted));
    } catch (err) {
      this.log.error({ err }, "não consegui atender um comando da equipe");
    }
    return true;
  }

  /** Devolve a função que para o agendamento. */
  start(): () => Promise<void> {
    const [hour, minute] = this.config.TEAM_SUMMARY_TIME.split(":").map(Number);
    // No cron o domingo é 0; em BUSINESS_DAYS, 7.
    const days = this.config.BUSINESS_DAYS.map((day) => day % 7).join(",");
    const task = schedule(`${minute} ${hour} * * ${days}`, () => this.sendSummary(), { timezone: this.config.TIMEZONE });
    return async () => {
      await task.destroy();
    };
  }

  async sendSummary(): Promise<void> {
    try {
      await this.send(`☀️ Bom dia!\n\n${await this.agenda("hoje")}`);
    } catch (err) {
      this.log.error({ err }, "o resumo do dia não saiu");
    }
  }

  private async answer(command: Command, quoted?: string): Promise<string> {
    if (command.kind === "ajuda") return HELP;
    if (command.kind === "agenda") return this.agenda(command.day);
    return this.resume(command.target, phoneInAlert(quoted));
  }

  private async agenda(when: "hoje" | "amanhã", now = new Date()): Promise<string> {
    const day = DateTime.fromJSDate(now, { zone: this.config.TIMEZONE }).setLocale("pt-BR").plus({ days: when === "hoje" ? 0 : 1 });
    const sections = [`📋 *${when === "hoje" ? "Hoje" : "Amanhã"}, ${day.toFormat("cccc, dd/MM")}*`];
    if (this.booking) sections.push(await this.meetings(day));
    sections.push(await this.waitingList(now));
    const queue = await this.db.waitlistEntry.count({ where: { offeredAt: null, startsTo: { gt: now } } });
    if (queue > 0) sections.push(`Pedidos na fila de espera por um horário: ${queue}.`);
    return sections.join("\n\n");
  }

  private async meetings(day: DateTime): Promise<string> {
    await this.booking!.syncUpcoming();
    const meetings = await this.db.appointment.findMany({
      where: { status: "CONFIRMED", startsAt: { gte: day.startOf("day").toJSDate(), lte: day.endOf("day").toJSDate() } },
      orderBy: { startsAt: "asc" },
    });
    if (meetings.length === 0) return "Nenhuma reunião marcada pelo bot.";
    const lines = meetings.map((m) => {
      const time = this.local(m.startsAt).toFormat("HH:mm");
      return `• ${time} ${m.attendeeName}: ${m.subject} (${m.attendanceConfirmedAt ? "✅ confirmou" : "ainda não confirmou"})`;
    });
    return [`*Reuniões marcadas pelo bot: ${meetings.length}*`, ...lines].join("\n");
  }

  private async waitingList(now: Date): Promise<string> {
    const waiting = await this.waiting(now);
    if (waiting.length === 0) return "Ninguém esperando a equipe.";
    const lines = waiting.map(({ contact, since }) => `• ${who(contact)}, desde ${this.local(since).toFormat("dd/MM, HH:mm")}`);
    return [`*Esperando a equipe: ${waiting.length}*`, ...lines].join("\n");
  }

  /** Quem pediu uma pessoa e ainda não teve resposta pelo WhatsApp, mesmo que a pausa do bot já tenha acabado. */
  private async waiting(now: Date): Promise<{ contact: Contact; since: Date }[]> {
    const handoffs = await this.db.contact.findMany({
      where: { pauseReason: "HANDOFF_REQUESTED", pausedUntil: { gt: addHours(now, -WAITING_DAYS * 24) } },
      orderBy: { pausedUntil: "asc" },
    });
    const waiting = [];
    for (const contact of handoffs) {
      const since = addHours(contact.pausedUntil!, -this.config.HANDOFF_PAUSE_HOURS);
      const answered = await this.db.message.count({ where: { contactId: contact.id, role: "HUMAN", sentAt: { gte: since } } });
      if (answered === 0) waiting.push({ contact, since });
    }
    return waiting;
  }

  private async resume(target: string, alertPhone: string | null): Promise<string> {
    const now = new Date();
    const paused = await this.db.contact.findMany({ where: { pausedUntil: { gt: now } }, orderBy: { pausedUntil: "asc" } });
    const waiting = (await this.waiting(now)).map((w) => w.contact);
    const candidates = [...paused, ...waiting.filter((w) => !isPaused(w, now))];
    const phone = target ? null : alertPhone;
    const found = candidates.filter((c) => (phone ? samePhone(c.phone, phone) : matches(c, target)));

    if (found.length === 0) {
      return target || phone ? "Não achei esse cliente entre os que estão sem o bot. Ele já deve estar sendo atendido." : "O bot não está parado com nenhum cliente.";
    }
    if (found.length > 1) {
      const lines = found.slice(0, 10).map((c) => `• ${who(c)}`);
      return [`Qual cliente? Escreva, por exemplo, *religar ${found[0]!.phone.slice(-4)}*.`, ...lines].join("\n");
    }
    const contact = found[0]!;
    await this.db.contact.update({ where: { id: contact.id }, data: { pausedUntil: null, pauseReason: null } });
    this.log.info({ phone: maskPhone(contact.phone) }, "bot religado pela equipe");
    return `✅ Pronto! O bot volta a responder ${who(contact)} na próxima mensagem do cliente.`;
  }

  private local(date: Date): DateTime {
    return DateTime.fromJSDate(date, { zone: this.config.TIMEZONE });
  }
}

const who = ({ name, phone }: Contact) => (name ? `${name} (+${phone})` : `+${phone}`);

/** Pelo menos 4 dígitos valem como fim do telefone; o resto, como parte do nome. Vazio serve para todos. */
function matches(contact: Contact, target: string): boolean {
  const digits = target.replace(/\D/g, "");
  if (digits.length >= 4 && !/[a-z]/.test(target)) return contact.phone.endsWith(digits) || samePhone(contact.phone, digits);
  return plain(contact.name ?? "").includes(target) || target === "";
}
