import { setTimeout as sleep } from "node:timers/promises";
import type { Content, FunctionCall, Part } from "@google/genai";
import type { Db } from "../../db/client.js";
import type { Contact, Message } from "../../generated/prisma/client.js";
import { HOUR_MS } from "../../lib/time.js";
import type { Logger } from "../../lib/logger.js";
import type { BookingRules, BookingService } from "../calendar/booking.service.js";
import type { BuildReply, ReplyInput } from "../conversation/reply.js";
import type { WaitlistService } from "../waitlist/waitlist.service.js";
import type { AdminAlert } from "./admin-alert.js";
import type { GeminiClient } from "./gemini.client.js";
import { buildSystemPrompt } from "./prompt.js";
import type { Confirmations } from "./tools/confirmations.js";
import { DirectReply, type Tool, type ToolResult, type Turn } from "./tools/tool.js";

const MAX_STEPS = 8;
const SYNC_WAIT_MS = 5_000;

export const FAILURE_REPLY =
  "Desculpe, estou com um problema técnico agora. Já avisei a equipe, e alguém fala com você por aqui assim que possível.";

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
      return (await this.reportFailure(input.contact, input.text)) ? FAILURE_REPLY : FAILURE_REPLY_UNREPORTED;
    }
  };

  private async converse({ contact, history, text, receivedAt }: ReplyInput): Promise<string> {
    // Alguém pode ter mudado ou apagado uma reunião direto na agenda. Se o Google demorar,
    // valem os dados que o bot já tem, para o cliente não ficar esperando.
    if (this.booking) await Promise.race([this.booking.syncUpcoming(contact.id), sleep(SYNC_WAIT_MS, null, { ref: false })]);
    const system = buildSystemPrompt({
      now: new Date(),
      hours: this.hours,
      businessInfo: this.businessInfo,
      privacyNotice: this.privacyNotice,
      contact,
      upcoming: await this.db.appointment.findMany({
        where: { contactId: contact.id, status: "CONFIRMED", startsAt: { gt: new Date() } },
        orderBy: { startsAt: "asc" },
      }),
      pending: this.confirmations.pending(contact.id),
      recentFile: recentFile(history, text),
      waiting: (await this.waitlist?.active(contact.id)) ?? [],
      freedSlot: (await this.waitlist?.recentOffer(contact.id)) ?? null,
      canSchedule: this.tools.has("agendar_reuniao"),
    });
    const contents = [...toContents(history), { role: "user", parts: [{ text: unsigned(text) }] }];
    const turn: Turn = {
      text,
      delivered: history.filter((m) => m.role === "BOT" && m.createdAt < receivedAt).map((m) => m.content),
      said: [...history.filter((m) => m.role === "CLIENT").map((m) => m.content), text],
      mustSay: [],
      sawTaken: false,
    };
    const declarations = [...this.tools.values()].map((tool) => tool.declaration);

    let corrected = false;
    for (let step = 0; step < MAX_STEPS; step++) {
      const answer = await this.gemini.generate(system, contents, declarations);
      const calls = answer.parts!.flatMap((part) => part.functionCall ?? []);
      if (calls.length === 0) {
        const reply = answer.parts!.filter((p) => p.text && !p.thought).map((p) => p.text).join("").trim();
        if (!reply) throw new Error("a IA devolveu uma resposta vazia");
        if (this.booking && !turn.sawTaken && SOMEONE_TOOK_IT.test(reply)) {
          this.log.warn({ corrected }, "a IA disse que o horário foi ocupado sem ter visto isso");
          if (corrected) return MISTAKEN_REPLY;
          corrected = true;
          contents.push(answer, { role: "user", parts: [{ text: CHECK_AGAIN }] });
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
        else results.push({ functionResponse: { id: call.id, name: call.name, response } });
      }
      if (direct) return direct.text;
      contents.push({ role: "user", parts: results });
    }
    throw new Error(`a IA não concluiu em ${MAX_STEPS} passos`);
  }

  private async runTool(call: FunctionCall, contact: Contact, turn: Turn): Promise<ToolResult> {
    try {
      const tool = this.tools.get(call.name ?? "");
      turn.mustSay = [];
      const response = tool ? await tool.run(call.args, contact, turn) : { erro: "ferramenta_inexistente" };
      const outcome =
        response instanceof DirectReply ? response.outcome : { erro: response.erro };
      if (outcome.erro === "horario_ocupado") turn.sawTaken = true;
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

  /** Devolve se a equipe foi avisada. No máximo um aviso por hora por cliente, para uma queda do Gemini não encher o WhatsApp do administrador. */
  private async reportFailure(contact: Contact, text: string): Promise<boolean> {
    if (Date.now() - (this.lastFailureAlert.get(contact.id) ?? 0) < HOUR_MS) return true;
    try {
      await this.alertAdmin("⚠️ *A IA falhou e o cliente ficou sem resposta*", contact, `Última mensagem: ${text}`);
      this.lastFailureAlert.set(contact.id, Date.now());
      return true;
    } catch (err) {
      this.log.error({ err }, "não consegui avisar o administrador");
      return false;
    }
  }
}

// O modelo já disse que "outra pessoa pegou" um horário livre, e insistiu quando o cliente duvidou.
const SOMEONE_TOOK_IT =
  /\boutr[ao] (?:pessoa|cliente)\b(?! d[ao] (?:equipe|escritório))|\b(?:acabou (?:de ser|sendo)|foi|já foi) (?:preenchid|ocupad|reservad|agendad|pego)/i;
const CHECK_AGAIN =
  "[Sistema] Você escreveu que o horário foi ocupado, mas a agenda não mostrou isso agora. Essa resposta não foi enviada. " +
  "Chame consultar_agenda com horario_pedido e responda ao cliente só com o que ela devolver. Não mencione este aviso.";
const MISTAKEN_REPLY = "Desculpe, me confundi com os horários. Pode me dizer de novo qual dia e horário você prefere?";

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
