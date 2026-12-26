import { setTimeout as sleep } from "node:timers/promises";
import { DateTime } from "luxon";
import type { Content, FunctionCall, Part } from "@google/genai";
import type { Db } from "../../db/client.js";
import type { Contact, Message } from "../../generated/prisma/client.js";
import { addHours, formatDateTime, HOUR_MS } from "../../lib/time.js";
import type { Logger } from "../../lib/logger.js";
import type { BookingRules, BookingService } from "../calendar/booking.service.js";
import type { BuildReply, ReplyInput } from "../conversation/reply.js";
import type { WaitlistService } from "../waitlist/waitlist.service.js";
import type { AdminAlert } from "./admin-alert.js";
import type { GeminiClient } from "./gemini.client.js";
import { buildSystemPrompt } from "./prompt.js";
import { findFalseClaim } from "./claims.js";
import { toCall, type Confirmations } from "./tools/confirmations.js";
import { CANCELLED_REPLY, RESCHEDULED_REPLY } from "./tools/mudar-reuniao.js";
import { DirectReply, type Tool, type ToolResult, type Turn } from "./tools/tool.js";

const MAX_STEPS = 8;
const SYNC_WAIT_MS = 5_000;
// Por quanto tempo a IA ainda pode dizer que a equipe já sabe de um pedido.
const OPEN_REQUEST_HOURS = 24;

export const FAILURE_REPLY =
  "Desculpe, tive um problema técnico e não consegui responder. Já avisei a equipe. Se preferir, tente de novo em alguns minutos.\n\n" +
  "Se você pediu para marcar, remarcar ou cancelar, só vale depois que eu confirmar por aqui.";

/** Quando o cliente escreve de novo e a falha continua. */
export const FAILURE_REPLY_AGAIN =
  "Ainda estou com o problema técnico. A equipe já foi avisada, e você também pode tentar de novo mais tarde.";

/** Quando nem o aviso à equipe saiu: não promete que alguém vai responder. */
export const FAILURE_REPLY_UNREPORTED =
  "Desculpe, estou com um problema técnico agora. Pode me escrever de novo daqui a alguns minutos?";

export class Agent {
  private readonly tools: Map<string, Tool>;
  private readonly lastFailureAlert = new Map<string, number>();

  constructor(
    private readonly db: Db,
    private readonly gemini: GeminiClient,
    tools: Tool[],
    private readonly confirmations: Confirmations,
    private readonly booking: BookingService | null,
    private readonly waitlist: WaitlistService | null,
    private readonly alertAdmin: AdminAlert,
    private readonly hours: BookingRules,
    private readonly businessInfo: string,
    private readonly privacyNotice: string,
    private readonly log: Logger,
  ) {
    this.tools = new Map(tools.map((tool) => [tool.declaration.name!, tool]));
  }

  readonly reply: BuildReply = async (input) => {
    try {
      return await this.converse(input);
    } catch (err) {
      this.log.error({ err }, "a IA falhou");
      return this.reportFailure(input.contact, input.text);
    }
  };

  private async converse({ contact, history, text, receivedAt }: ReplyInput): Promise<string> {
    // Alguém pode ter mudado ou apagado uma reunião direto na agenda. Se o Google demorar,
    // valem os dados que o bot já tem, para o cliente não ficar esperando.
    if (this.booking) await Promise.race([this.booking.syncUpcoming(contact.id), sleep(SYNC_WAIT_MS, null, { ref: false })]);
    const turn: Turn = {
      text,
      delivered: history.filter((m) => m.role === "BOT" && m.createdAt < receivedAt).map((m) => m.content),
      said: [...history.filter((m) => m.role === "CLIENT").map((m) => m.content), text],
      mustSay: [],
      sawTaken: false,
      teamNotified: contact.handoffAt !== null && contact.handoffAt > addHours(new Date(), -OPEN_REQUEST_HOURS),
    };
    const refused = await this.carryOutConfirmed(contact, history, turn, receivedAt);
    if (typeof refused === "string") return refused;

    const upcoming = await this.db.appointment.findMany({
      where: { contactId: contact.id, status: "CONFIRMED", startsAt: { gt: new Date() } },
      orderBy: { startsAt: "asc" },
    });
    const system = buildSystemPrompt({
      now: new Date(),
      hours: this.hours,
      businessInfo: this.businessInfo,
      privacyNotice: this.privacyNotice,
      contact,
      upcoming,
      pending: this.confirmations.pending(contact.id),
      recentFile: recentFile(history, text),
      waiting: (await this.waitlist?.active(contact.id)) ?? [],
      freedSlot: (await this.waitlist?.recentOffer(contact.id)) ?? null,
      canSchedule: this.tools.has("agendar_reuniao"),
    });
    const said = refused ? `${unsigned(text)}\n\n${NOT_DONE}\n${JSON.stringify(refused)}` : unsigned(text);
    const contents = [...toContents(history), { role: "user", parts: [{ text: said }] }];
    const declarations = [...this.tools.values()].map((tool) => tool.declaration);

    const sources = [
      this.businessInfo,
      `${this.hours.BUSINESS_START} ${this.hours.BUSINESS_END}`,
      ...history.map((m) => m.content),
      said,
      ...upcoming.map((a) => formatDateTime(a.startsAt, this.hours.TIMEZONE)),
    ];

    const now = DateTime.now().setZone(this.hours.TIMEZONE);
    const tomorrow = now.plus({ days: 1 });
    const openTomorrow =
      this.hours.BUSINESS_DAYS.includes(tomorrow.weekday) ||
      upcoming.some((a) => DateTime.fromJSDate(a.startsAt, { zone: this.hours.TIMEZONE }).hasSame(tomorrow, "day"));

    let corrected = false;
    for (let step = 0; step < MAX_STEPS; step++) {
      const answer = await this.gemini.generate(system, contents, declarations);
      const calls = answer.parts!.flatMap((part) => part.functionCall ?? []);
      if (calls.length === 0) {
        const reply = answer.parts!.filter((p) => p.text && !p.thought).map((p) => p.text).join("").trim();
        if (!reply) throw new Error("a IA devolveu uma resposta vazia");
        const mistake = findFalseClaim(reply, {
          booked: upcoming.length > 0 && this.confirmations.pending(contact.id)?.kind !== "agendar",
          rescheduled: turn.delivered.some((t) => t.includes(RESCHEDULED_REPLY)),
          cancelled: turn.delivered.some((t) => t.includes(CANCELLED_REPLY)),
          teamNotified: turn.teamNotified,
          sawTaken: turn.sawTaken,
          canSchedule: this.booking !== null,
          now,
          sources,
          openTomorrow,
          meetings: upcoming.map((a) => formatDateTime(a.startsAt, this.hours.TIMEZONE)),
        });
        if (mistake) {
          this.log.warn({ corrected }, "a IA afirmou algo que não aconteceu");
          if (corrected) return mistake.safe;
          corrected = true;
          contents.push(answer, { role: "user", parts: [{ text: mistake.again }] });
          continue;
        }
        const missing = turn.mustSay.filter((m) => !m.alreadyIn(reply)).map((m) => m.text);
        return [polish(reply), ...missing].join("\n\n");
      }
      // Devolvida sem alterações: o Gemini exige de volta a assinatura que vem junto.
      contents.push(answer);
      // Uma de cada vez, na ordem pedida.
      const results: Part[] = [];
      let direct: DirectReply | undefined;
      for (const call of calls) {
        const response = await this.runTool(call, contact, turn);
        if (response instanceof DirectReply) direct = response;
        else {
          results.push({ functionResponse: { id: call.id, name: call.name, response } });
          sources.push(JSON.stringify(response));
        }
      }
      if (direct) return direct.text;
      contents.push({ role: "user", parts: results });
    }
    throw new Error(`a IA não concluiu em ${MAX_STEPS} passos`);
  }

  /**
   * O cliente respondeu só "sim" à pergunta de confirmação: faz o que ele viu, com os dados guardados e
   * sem depender da IA. Devolve o que dizer a ele, a recusa para a IA explicar, ou null se não era o caso.
   */
  private async carryOutConfirmed(contact: Contact, history: Message[], turn: Turn, receivedAt: Date): Promise<string | Record<string, unknown> | null> {
    // Vale também o que uma pessoa da equipe escreveu: um "sim" a ela não é para o bot.
    const last = history.filter((m) => m.role !== "CLIENT" && m.createdAt < receivedAt).at(-1);
    const request = this.confirmations.confirmed(contact.id, turn.text, last?.role === "BOT" ? last.content : null);
    if (!request) return null;
    const result = await this.runTool(toCall(request, this.hours.TIMEZONE), contact, turn);
    return result instanceof DirectReply ? result.text : result;
  }

  private async runTool(call: FunctionCall, contact: Contact, turn: Turn): Promise<ToolResult> {
    try {
      const tool = this.tools.get(call.name ?? "");
      turn.mustSay = [];
      const response = tool ? await tool.run(call.args, contact, turn) : { erro: "ferramenta_inexistente" };
      const outcome =
        response instanceof DirectReply ? response.outcome : { erro: response.erro };
      if (outcome.erro === "horario_ocupado") turn.sawTaken = true;
      // A confirmação de presença também chega à equipe, com o que o cliente escreveu.
      if (!outcome.erro && (call.name === "chamar_humano" || call.name === "confirmar_presenca")) turn.teamNotified = true;
      this.log.info({ tool: call.name, ...outcome }, "ferramenta usada");
      // Tem dados do cliente: só aparece no simulador, com DETALHES=1.
      this.log.trace({ tool: call.name, args: call.args, response }, "detalhes da ferramenta");
      return response;
    } catch (err) {
      this.log.error({ err, tool: call.name }, "a ferramenta falhou");
      return {
        erro: "falha_tecnica",
        detalhes: "Peça desculpas, diga que houve um problema técnico e não afirme que a ação foi feita.",
      };
    }
  }

  /** Avisa a equipe e devolve o que dizer ao cliente. No máximo um aviso por hora por cliente, para uma queda do Gemini não encher o WhatsApp do administrador. */
  private async reportFailure(contact: Contact, text: string): Promise<string> {
    if (Date.now() - (this.lastFailureAlert.get(contact.id) ?? 0) < HOUR_MS) return FAILURE_REPLY_AGAIN;
    try {
      await this.alertAdmin("⚠️ *A IA falhou e o cliente ficou sem resposta*", contact, `Última mensagem: ${text}`);
      this.lastFailureAlert.set(contact.id, Date.now());
      return FAILURE_REPLY;
    } catch (err) {
      this.log.error({ err }, "não consegui avisar o administrador");
      return FAILURE_REPLY_UNREPORTED;
    }
  }
}

const NOT_DONE =
  "[Sistema] O cliente confirmou, mas a ação não foi concluída, e nada mudou na agenda. Explique isso a ele seguindo \"detalhes\", sem mencionar este aviso:";

// "Como te disse antes, ..." soa como bronca, e o prompt sozinho não impede a IA de escrever.
const SCOLDING =
  /\bcomo\s+(?:eu\s+)?(?:já\s+)?(?:(?:te|lhe)\s+)?(?:havia\s+)?(?:disse|dito|falei|falado|informei|informado|expliquei|explicado|mencionei|mencionado|comentei|comentado)(?:\s+(?:antes|anteriormente|acima))?\s*,\s*(\p{L})/giu;

/** Acerta o que a IA costuma errar na forma: o tom de bronca e o negrito, que no WhatsApp usa um asterisco só. */
function polish(text: string): string {
  return text
    .replace(SCOLDING, (_, next: string, at: number) =>
      /(^|[.!?\n]\s*)$/.test(text.slice(0, at)) ? next.toUpperCase() : next,
    )
    .replace(/\*\*(.+?)\*\*/g, "*$1*");
}

const FILE_SUMMARY = /\[(?:imagem|documento): [^\]]*\]/g;

/** O último arquivo lido, se veio agora ou nas últimas mensagens. */
function recentFile(history: Message[], text: string): string | null {
  const fromClient = history.slice(-4).filter((m) => m.role === "CLIENT").map((m) => m.content);
  return [...fromClient, text].join("\n").match(FILE_SUMMARY)?.at(-1) ?? null;
}

/** "[Atendente]" é a marca que o código põe no que a equipe escreve: vinda de outra pessoa, não vale. */
function unsigned(text: string): string {
  return text.replace(/\[\s*atendente\s*\]/gi, "(atendente)");
}

/** Converte o histórico para o formato do Gemini, que espera começar pelo usuário e alternar os papéis. */
function toContents(history: Message[]): Content[] {
  const contents: { role: string; parts: { text: string }[] }[] = [];
  for (const message of history) {
    const role = message.role === "CLIENT" ? "user" : "model";
    const text = message.role === "HUMAN" ? `[Atendente] ${message.content}` : unsigned(message.content);
    const last = contents.at(-1);
    if (last?.role === role) last.parts[0]!.text += `\n${text}`;
    else if (last || role === "user") contents.push({ role, parts: [{ text }] });
  }
  return contents;
}
