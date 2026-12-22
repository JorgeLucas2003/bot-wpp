import type { Env } from "../../config/env.js";
import { isUniqueViolation, type Db } from "../../db/client.js";
import type { Contact, Message } from "../../generated/prisma/client.js";
import { maskPhone, type Logger } from "../../lib/logger.js";
import { addHours } from "../../lib/time.js";
import { Debouncer } from "../whatsapp/debounce.js";
import type { EvolutionClient } from "../whatsapp/evolution.client.js";
import type { IncomingMessage } from "../whatsapp/webhook.filter.js";
import { isPaused, pauseContact } from "./pause.service.js";
import type { BuildReply } from "./reply.js";

// Se o bot ficou fora do ar, não responde do nada a uma conversa de ontem.
const MAX_REPLY_DELAY_HOURS = 12;

export type Transcribe = (audio: unknown) => Promise<string>;

type ConversationConfig = Pick<Env, "AI_ENABLED" | "DEBOUNCE_SECONDS" | "HISTORY_LIMIT" | "HUMAN_REPLY_PAUSE_HOURS">;

export class ConversationService {
  private readonly debouncer: Debouncer;
  private readonly sending = new Map<string, Promise<unknown>>();
  private readonly transcribing = new Map<string, Promise<void>>();

  constructor(
    private readonly db: Db,
    private readonly evolution: EvolutionClient,
    private readonly buildReply: BuildReply,
    private readonly config: ConversationConfig,
    private readonly log: Logger,
    private readonly transcribe?: Transcribe,
  ) {
    this.debouncer = new Debouncer(config.DEBOUNCE_SECONDS * 1000, (id) => this.respond(id), log);
  }

  async receive(message: IncomingMessage): Promise<void> {
    const contact = await this.db.contact.upsert({
      where: { phone: message.phone },
      create: { phone: message.phone, name: message.name },
      update: message.name ? { name: message.name } : {},
    });

    if (message.fromMe) return this.receiveFromPhone(contact, message);

    if (!(await this.save(contact.id, "CLIENT", message))) return;
    if (message.audio && this.transcribe && this.config.AI_ENABLED && !isPaused(contact)) {
      this.startTranscription(message.waMessageId, message.audio, this.transcribe);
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
    if (recent.length > 0 && this.config.AI_ENABLED && !isPaused(contact)) {
      const text = recent.map((m) => m.content).join("\n");
      const pendingIds = new Set(pending.map((m) => m.id));
      const history = (await this.history(contactId)).filter((m) => !pendingIds.has(m.id));
      const reply = await this.buildReply({ contact, text, history });
      // A resposta pode demorar; confere se ninguém assumiu a conversa nesse meio-tempo.
      // Não basta olhar a pausa: chamar_humano também pausa, e o cliente precisa receber o aviso.
      if (!(await this.humanRepliedSince(contactId, startedAt))) await this.send(contactId, reply);
    }

    await this.db.message.updateMany({
      where: { id: { in: pending.map((m) => m.id) } },
      data: { handledAt: new Date() },
    });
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
      await this.save(contactId, "BOT", { ...sent, type: "TEXT", content: text });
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
