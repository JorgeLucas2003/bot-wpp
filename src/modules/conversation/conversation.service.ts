import type { Env } from "../../config/env.js";
import { isUniqueViolation, type Db } from "../../db/client.js";
import type { Contact, Message } from "../../generated/prisma/client.js";
import { maskPhone, type Logger } from "../../lib/logger.js";
import { addHours } from "../../lib/time.js";
import { Debouncer } from "../whatsapp/debounce.js";
import { EvolutionError, type EvolutionClient } from "../whatsapp/evolution.client.js";
import type { IncomingMessage } from "../whatsapp/webhook.filter.js";
import { isPaused, pauseContact } from "./pause.service.js";
import type { AdminAlert } from "../ai/admin-alert.js";
import type { BuildReply } from "./reply.js";

// Avisos sobre um cliente que escreve durante a pausa: um a cada meia hora, no máximo.
const PAUSE_ALERT_INTERVAL_MS = 30 * 60 * 1000;
const MAX_RETRY_SECONDS = 10 * 60;

// Se o bot ficou fora do ar, não responde do nada a uma conversa de ontem.
const MAX_REPLY_DELAY_HOURS = 12;

/** Resposta pronta a uma pergunta que o próprio bot fez, ou null se a mensagem é outra coisa. */
export type AnswerReminder = (contact: Contact, text: string, previous: string | null) => Promise<string | null>;

export type Transcribe = (audio: unknown) => Promise<string>;

type ConversationConfig = Pick<Env, "AI_ENABLED" | "DEBOUNCE_SECONDS" | "SEND_RETRY_SECONDS" | "HISTORY_LIMIT" | "HUMAN_REPLY_PAUSE_HOURS"> & {
  /** Vai uma vez para cada cliente, no fim da primeira resposta. Vazio: não vai. */
  privacyNotice: string;
};

/** Uma resposta pronta que ainda não chegou ao cliente. */
interface Delivery {
  text: string;
  /** As mensagens do cliente que ela responde. */
  answers: string[];
  startedAt: Date;
  failures: number;
  withNotice: boolean;
}

export class ConversationService {
  private readonly debouncer: Debouncer;
  private readonly sending = new Map<string, Promise<unknown>>();
  private readonly undelivered = new Map<string, Delivery>();
  private readonly lastPauseAlert = new Map<string, number>();
  private readonly transcribing = new Map<string, Promise<void>>();

  constructor(
    private readonly db: Db,
    private readonly evolution: EvolutionClient,
    private readonly buildReply: BuildReply,
    private readonly config: ConversationConfig,
    private readonly log: Logger,
    private readonly ai?: { transcribe: Transcribe; alertAdmin: AdminAlert } | null,
    private readonly answerReminder?: AnswerReminder | null,
  ) {
    this.debouncer = new Debouncer(config.DEBOUNCE_SECONDS * 1000, (id) => this.respond(id), log);
  }

  async receive(message: IncomingMessage): Promise<void> {
    const contact = await this.db.contact.upsert({
      where: { phone: message.phone },
      create: { phone: message.phone, name: message.name },
      update: {},
    });
    // O nome do WhatsApp só serve enquanto não há outro: o cliente informa o completo ao marcar.
    if (!contact.name && message.name) {
      await this.db.contact.update({ where: { id: contact.id }, data: { name: message.name } });
    }

    if (message.fromMe) return this.receiveFromPhone(contact, message);

    if (!(await this.save(contact.id, "CLIENT", message))) return;
    if (message.audio && this.ai && this.config.AI_ENABLED && !isPaused(contact)) {
      this.startTranscription(message.waMessageId, message.audio, this.ai.transcribe);
    }
    this.debouncer.schedule(contact.id);
  }

  /** Corre em paralelo com o debounce. Se falhar, a IA vê "[áudio não transcrito]" e pede para escrever. */
  private startTranscription(waMessageId: string, audio: unknown, transcribe: Transcribe): void {
    const task = transcribe(audio)
      .then(async (text) => {
        if (text) await this.db.message.update({ where: { waMessageId }, data: { content: text } });
      })
      .catch((err) => this.log.error({ err }, "não consegui transcrever o áudio"))
      .finally(() => this.transcribing.delete(waMessageId));
    this.transcribing.set(waMessageId, task);
  }

  /** Mensagem enviada pelo número do escritório: foi o bot ou uma pessoa no celular? */
  private async receiveFromPhone(contact: Contact, message: IncomingMessage): Promise<void> {
    // O webhook pode chegar antes de o envio do bot terminar de ser gravado.
    await this.sending.get(contact.id)?.catch(() => undefined);

    const known = await this.db.message.findUnique({ where: { waMessageId: message.waMessageId } });
    if (known?.role === "BOT") return;

    // Conta a partir do envio: uma mensagem antiga, entregue com atraso, não pausa à toa.
    const until = addHours(message.sentAt, this.config.HUMAN_REPLY_PAUSE_HOURS);
    if (await pauseContact(this.db, contact.id, until, "HUMAN_REPLIED")) {
      this.log.info({ phone: maskPhone(contact.phone), until }, "humano respondeu; bot pausado");
    }
    await this.save(contact.id, "HUMAN", message);
  }

  /** Retoma o que ficou sem resposta quando o bot foi desligado. */
  async resumePending(): Promise<number> {
    const pending = await this.db.message.findMany({
      where: { role: "CLIENT", handledAt: null },
      select: { contactId: true },
      distinct: ["contactId"],
    });
    for (const { contactId } of pending) this.debouncer.schedule(contactId);
    return pending.length;
  }

  /** Últimas mensagens, da mais antiga para a mais nova. */
  async history(contactId: string): Promise<Message[]> {
    const latest = await this.db.message.findMany({
      where: { contactId },
      orderBy: [{ sentAt: "desc" }, { createdAt: "desc" }],
      take: this.config.HISTORY_LIMIT,
    });
    return latest.reverse();
  }

  /** Espera todas as respostas pendentes saírem. */
  idle(): Promise<void> {
    return this.debouncer.idle();
  }

  async stop(): Promise<void> {
    await this.debouncer.stop();
    await Promise.all(this.transcribing.values());
  }

  private async respond(contactId: string): Promise<void> {
    // Antes de tudo, a resposta que ficou pronta e não saiu.
    const late = this.undelivered.get(contactId);
    if (late && !(await this.deliver(contactId, late))) return;

    const startedAt = new Date();
    const find = () =>
      this.db.message.findMany({
        where: { contactId, role: "CLIENT", handledAt: null },
        orderBy: [{ sentAt: "asc" }, { createdAt: "asc" }],
      });
    let pending = await find();
    if (pending.length === 0) return;

    const transcriptions = pending.flatMap((m) => this.transcribing.get(m.waMessageId) ?? []);
    if (transcriptions.length > 0) {
      await Promise.all(transcriptions);
      pending = await find();
    }

    const oldest = addHours(new Date(), -MAX_REPLY_DELAY_HOURS);
    const recent = pending.filter((m) => m.sentAt > oldest);

    const contact = await this.db.contact.findUniqueOrThrow({ where: { id: contactId } });
    const received = recent.map((m) => m.content).join("\n");
    const pendingIds = new Set(pending.map((m) => m.id));
    if (recent.length > 0 && this.config.AI_ENABLED) {
      // O lembrete sai também durante a pausa, então o "sim" a ele precisa valer.
      const answer = await this.answerToReminder(contact, received, recent[0]!.createdAt);
      if (answer) {
        await this.deliver(contactId, { text: answer, answers: [...pendingIds], startedAt, failures: 0, withNotice: false });
        return;
      }
    }

    if (recent.length > 0 && this.config.AI_ENABLED && !isPaused(contact)) {
      const notice = this.config.privacyNotice;
      // Sem o aviso, para a IA não o imitar nas próprias respostas.
      const history = (await this.history(contactId))
        .filter((m) => !pendingIds.has(m.id))
        .map((m) => (notice && m.role === "BOT" ? { ...m, content: m.content.replace(notice, "").trim() } : m));
      const reply = await this.buildReply({ contact, text: received, receivedAt: recent[0]!.createdAt, history });
      const withNotice = notice !== "" && !contact.privacyNoticeAt;
      const text = withNotice ? `${reply}\n\n${notice}` : reply;
      await this.deliver(contactId, { text, answers: [...pendingIds], startedAt, failures: 0, withNotice });
      return;
    }

    if (recent.length > 0) await this.alertWhilePaused(contact, recent);
    await this.markHandled(pending.map((m) => m.id));
  }

  private async answerToReminder(contact: Contact, text: string, receivedAt: Date): Promise<string | null> {
    if (!this.answerReminder) return null;
    // A última coisa que o cliente leu. Se foi de uma pessoa da equipe, o "sim" é para ela.
    const previous = await this.db.message.findFirst({
      where: { contactId: contact.id, role: { not: "CLIENT" }, createdAt: { lt: receivedAt } },
      orderBy: [{ sentAt: "desc" }, { createdAt: "desc" }],
    });
    try {
      return await this.answerReminder(contact, text, previous?.role === "BOT" ? previous.content : null);
    } catch (err) {
      this.log.error({ err }, "não consegui registrar a presença");
      return null;
    }
  }

  /**
   * Entrega a resposta. Se o envio falhar, guarda o texto e tenta de novo mais tarde, sem
   * consultar a IA outra vez: ela pode já ter marcado a reunião. Devolve false se vai tentar de novo.
   */
  private async deliver(contactId: string, delivery: Delivery): Promise<boolean> {
    // A resposta pode demorar; confere se ninguém assumiu a conversa nesse meio-tempo.
    // Não basta olhar a pausa: chamar_humano também pausa, e o cliente precisa receber o aviso.
    if (!(await this.humanRepliedSince(contactId, delivery.startedAt))) {
      try {
        await this.send(contactId, delivery.text);
        if (delivery.withNotice) await this.markNotified(contactId);
      } catch (err) {
        delivery.failures++;
        // Se a Evolution recebeu o pedido e só não respondeu direito, a mensagem pode ter
        // saído: vale uma nova tentativa, não uma série de mensagens repetidas.
        const maybeSent = !(err instanceof EvolutionError) && (err as Error).message !== "fetch failed";
        const expired = delivery.startedAt < addHours(new Date(), -MAX_REPLY_DELAY_HOURS);
        if (!expired && !(maybeSent && delivery.failures > 1)) {
          this.undelivered.set(contactId, delivery);
          const seconds = Math.min(this.config.SEND_RETRY_SECONDS * 2 ** (delivery.failures - 1), MAX_RETRY_SECONDS);
          this.log.warn({ err, seconds }, "a resposta não saiu; vou tentar de novo");
          // Se o cliente acabou de escrever, a contagem dele já traz a conversa de volta.
          if (!this.debouncer.isScheduled(contactId)) this.debouncer.schedule(contactId, seconds * 1000);
          return false;
        }
        this.log.error({ err }, "desisti de enviar uma resposta");
      }
    }
    this.undelivered.delete(contactId);
    await this.markHandled(delivery.answers);
    return true;
  }

  /** A mensagem já saiu: se gravar falhar, um erro aqui faria a resposta ser enviada de novo. */
  private async markNotified(contactId: string): Promise<void> {
    await this.db.contact
      .update({ where: { id: contactId }, data: { privacyNoticeAt: new Date() } })
      .catch((err) => this.log.error({ err }, "não consegui registrar o aviso de privacidade"));
  }

  private async markHandled(ids: string[]): Promise<void> {
    await this.db.message.updateMany({ where: { id: { in: ids } }, data: { handledAt: new Date() } });
  }

  /** O bot passou a conversa para a equipe e está quieto: alguém precisa saber que o cliente continua escrevendo. */
  private async alertWhilePaused(contact: Contact, messages: Message[]): Promise<void> {
    if (!this.ai || !this.config.AI_ENABLED || contact.pauseReason !== "HANDOFF_REQUESTED" || !isPaused(contact)) return;
    if (Date.now() - (this.lastPauseAlert.get(contact.id) ?? 0) < PAUSE_ALERT_INTERVAL_MS) return;
    // Se um atendente está conversando com o cliente, ele já está vendo as mensagens.
    if (await this.humanRepliedSince(contact.id, addHours(new Date(), -this.config.HUMAN_REPLY_PAUSE_HOURS))) return;
    const text = messages.map((m) => m.content).join("\n");
    try {
      await this.ai.alertAdmin("💬 *O cliente escreveu e está esperando a equipe*", contact, text);
      this.lastPauseAlert.set(contact.id, Date.now());
    } catch (err) {
      this.log.error({ err }, "não consegui avisar o administrador");
    }
  }

  private async humanRepliedSince(contactId: string, since: Date): Promise<boolean> {
    const count = await this.db.message.count({ where: { contactId, role: "HUMAN", createdAt: { gte: since } } });
    return count > 0;
  }

  /** Todo envio do bot passa por aqui, para o id ficar gravado e não ser confundido com um humano. */
  async send(contactId: string, text: string): Promise<void> {
    const previous = this.sending.get(contactId) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(async () => {
      const { phone } = await this.db.contact.findUniqueOrThrow({ where: { id: contactId } });
      const sent = await this.evolution.sendText(phone, text);
      // Já saiu: se gravar falhar, um erro aqui faria a mensagem ser enviada de novo.
      await this.save(contactId, "BOT", { ...sent, type: "TEXT", content: text }).catch((err) =>
        this.log.error({ err }, "não consegui gravar uma mensagem enviada"),
      );
      this.log.info({ phone: maskPhone(phone) }, "mensagem enviada");
    });
    this.sending.set(contactId, task);
    try {
      await task;
    } finally {
      if (this.sending.get(contactId) === task) this.sending.delete(contactId);
    }
  }

  /** Devolve false se a mensagem já estava gravada (webhook repetido). */
  private async save(
    contactId: string,
    role: Message["role"],
    message: Pick<IncomingMessage, "waMessageId" | "type" | "content" | "sentAt">,
  ): Promise<boolean> {
    const { waMessageId, type, content, sentAt } = message;
    try {
      await this.db.message.create({ data: { contactId, role, waMessageId, type, content, sentAt } });
      return true;
    } catch (error) {
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }
}
