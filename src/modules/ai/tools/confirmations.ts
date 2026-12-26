import { DateTime } from "luxon";
import { formatDateTime } from "../../../lib/time.js";
import type { Turn } from "./tool.js";

const VALID_FOR_MS = 24 * 60 * 60 * 1000;

/** O que o cliente precisa conferir e confirmar antes de o bot mexer na agenda. */
export type Request =
  | { kind: "agendar"; name: string; email: string; subject: string; start: Date }
  | { kind: "remarcar"; subject: string; from: Date; to: Date }
  | { kind: "cancelar"; subject: string; start: Date };

/**
 * Garante que o cliente conferiu os dados e disse que sim antes de a agenda mudar.
 * Não basta a IA entender que ele confirmou: os dados precisam ter sido entregues a ele,
 * e a resposta precisa ser um "sim" claro. Na dúvida, o bot pergunta de novo.
 */
export class Confirmations {
  private readonly byContact = new Map<string, { request: Request; details: string; at: number }>();

  constructor(private readonly timezone: string) {}

  /** Devolve a pergunta a fazer ao cliente, ou null se ele já confirmou estes dados. */
  check(contactId: string, request: Request, turn: Turn): string | null {
    const shown = this.pending(contactId) && this.byContact.get(contactId)!;
    if (shown && key(shown.request) === key(request)) {
      // Mudar o que já está marcado exige um "sim" a esta pergunta, e não a outra que veio depois dela.
      const answered = request.kind === "agendar" ? turn.delivered : turn.delivered.slice(-1);
      if (!answered.some((text) => text.includes(shown.details))) return question(request, shown.details);
      if (isClearYes(this.withoutShownTime(turn.text, request), request.kind)) return null;
      return `Só para eu não errar:\n\n${shown.details}\n\n${ASK[request.kind]}`;
    }
    const details = describe(request, this.timezone);
    this.byContact.set(contactId, { request, details, at: Date.now() });
    return question(request, details);
  }

  /** O que o cliente recebeu para conferir e ainda não confirmou. */
  pending(contactId: string): Request | null {
    const shown = this.byContact.get(contactId);
    return shown && Date.now() - shown.at < VALID_FOR_MS ? shown.request : null;
  }

  /**
   * O pedido que o cliente acabou de confirmar, sem dúvida nenhuma: a pergunta foi a última coisa que
   * ele leu (`last`), e a resposta é só um "sim". Aí o código age sozinho. Se ele disse mais alguma coisa, quem lê é a IA.
   */
  confirmed(contactId: string, text: string, last: string | null): Request | null {
    const request = this.pending(contactId);
    if (!request || !last?.includes(this.byContact.get(contactId)!.details)) return null;
    return isOnlyYes(this.withoutShownTime(text, request), request.kind) ? request : null;
  }

  /** "Sim, às 10h" repete o horário mostrado, e não é uma dúvida. */
  private withoutShownTime(text: string, request: Request): string {
    if (request.kind === "cancelar") return text;
    const start = request.kind === "agendar" ? request.start : request.to;
    return stripTime(text, DateTime.fromJSDate(start, { zone: this.timezone }));
  }

  clear(contactId: string): void {
    this.byContact.delete(contactId);
  }
}

const INTRO = {
  agendar: "Confira os dados da reunião:",
  remarcar: "Confira a mudança de horário:",
  cancelar: "Esta é a reunião que você quer cancelar:",
};
const ASK = {
  agendar: "Está tudo certo? Responda *sim* para marcar ou me diga o que corrigir.",
  remarcar: "Responda *sim* para remarcar ou me diga outro horário.",
  cancelar: "Responda *sim* para cancelar. Se preferir mudar para outro dia, é só me dizer.",
};

const question = ({ kind }: Request, details: string) => `${INTRO[kind]}\n\n${details}\n\n${ASK[kind]}`;

function describe(request: Request, timezone: string): string {
  const at = (date: Date) => formatDateTime(date, timezone);
  switch (request.kind) {
    case "agendar":
      return `*Quando:* ${at(request.start)}\n*Nome:* ${request.name}\n*E-mail:* ${request.email}\n*Assunto:* ${request.subject}`;
    case "remarcar":
      return `*Assunto:* ${request.subject}\n*De:* ${at(request.from)}\n*Para:* ${at(request.to)}`;
    case "cancelar":
      return `*Quando:* ${at(request.start)}\n*Assunto:* ${request.subject}`;
  }
}

const YES =
  /\b(sim+|s|ss|pode|podemos|confirm\w*|isso|ok|okay|okey|certo|certinho|correto|corretos|perfeito|beleza|blz|claro|fechado|combinado|positivo|exato|exatamente|marca|marque|marcar|agenda|agende|agendar|bora|vamos|aceito|concordo|otimo|show|joia|legal|ta bom|tudo bem|certeza|uhum|aham)\b|👍|👌|✅/u;
const DOUBT =
  /[?\d]|\b(nao|n|nem|nunca|mas|so que|porem|espera\w*|espere|pera|perai|calma|depois|ainda|talvez|acho|troca\w*|troque|muda\w*|mude|altera\w*|altere|corrig\w*|corrija|outr[oa]s?|cancel\w*|desist\w*|errad[oa]s?|erro|antes|deixa|melhor|prefiro|se|quando)\b/;

/** O que o cliente está respondendo. A presença é perguntada pelo lembrete. */
type Question = Request["kind"] | "presenca";

// Repetir o próprio pedido não é dúvida: "pode cancelar" confirma um cancelamento, mas não uma reunião nova.
const REPEATS: Record<Question, RegExp | null> = {
  agendar: null,
  remarcar: /\b(remarc\w*|remarque|mudar?|muda|mude|trocar|alterar)\b/g,
  cancelar: /\b(cancel\w*|desmarc\w*|desmarque)\b/g,
  presenca: /\b(confirm\w*|vou|irei|estarei|compare\w*|presente|presenca|la|ai)\b/g,
};
// O contrário do que foi perguntado. "Pode manter" e "pode remarcar" não podem cancelar nada.
const OPPOSITE: Record<Question, RegExp> = {
  agendar: /\b(remarc\w*|remarque|desmarc\w*|desmarque)\b/,
  remarcar: /\b(mant\w*|desmarc\w*|desmarque|continua\w*)\b/,
  // A pergunta também oferece outro dia: "pode ser" e "sim, terça" podem ser a resposta a essa parte.
  cancelar:
    /\b(mant\w*|remarc\w*|remarque|marc\w*|marque|(re)?agend\w*|continua\w*|vou|vamos|irei|bora|adi\w*|transf\w*|pass\w*|pode ser|segunda|terca|quarta|quinta|sexta|sabado|domingo|amanha|semana|mes|dia|data|horario|manha|tarde)\b/,
  // Uma pergunta ou um atraso junto do "sim" fica para a IA ler.
  presenca: /\b(remarc\w*|remarque|desmarc\w*|desmarque|reagend\w*|adi\w*|transf\w*|atras\w*|tent\w*|quem|qual|onde|como|link|endereco)\b/,
};

const FILLERS = /\b(eu|quero|por favor|pfv?|a|o|essa|esta|reuniao|horario)\b/g;

// O resumo é da IA, não do cliente: um "sim" escrito numa foto não confirma nada.
const FILE = /\[(imagem|documento)\b/i;

/** Só vale o que é claramente um "sim": perguntar uma vez a mais incomoda menos que errar na agenda. */
export function isClearYes(text: string, kind: Question = "agendar"): boolean {
  if (FILE.test(text)) return false;
  const plain = simplify(text);
  const repeats = REPEATS[kind];
  const rest = repeats ? plain.replace(repeats, " ") : plain;
  if (DOUBT.test(rest) || OPPOSITE[kind].test(rest)) return false;
  // "Cancela" ou "quero cancelar" já responde à pergunta do cancelamento.
  return YES.test(rest) || (rest !== plain && !/\p{L}/u.test(rest.replace(FILLERS, " ")));
}

// O que pode vir junto de um "sim" sem mudar nada.
const COURTESY = /\b(obrigad[oa]|valeu|gentileza|esta|estao|ta|tudo|bem|bom|e|ser|assim|mesmo|entao|muito|com|para|pra|mim)\b/g;
const EVERY_YES = new RegExp(YES.source, "gu");

/** Um "sim" claro e nada além dele: "sim, meu nome é João Pedro" ainda precisa ser lido. */
export function isOnlyYes(text: string, kind: Request["kind"]): boolean {
  if (!isClearYes(text, kind)) return false;
  const rest = simplify(text)
    .replace(REPEATS[kind] ?? /$^/g, " ")
    .replace(EVERY_YES, " ")
    .replace(FILLERS, " ")
    .replace(COURTESY, " ");
  return !/[\p{L}\d]/u.test(rest);
}

const NO = /^(n|nn|nao|infelizmente nao|(infelizmente )?(eu )?nao (vou|irei|posso|consigo|da|vai dar|vou (poder|conseguir))( mais)?( ir| comparecer| participar)?)( obrigad[oa])?$/;

/** Um "não" sozinho. "Não sei" e "não, espera" ficam para a IA. */
export function isPlainNo(text: string): boolean {
  return NO.test(simplify(text).replace(/[^a-z?]+/g, " ").trim());
}

/** Minúsculas e sem acentos. */
function simplify(text: string): string {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
}

/** Tira do texto a data e a hora iguais às de `at`. Qualquer outra fica, e continua valendo como dúvida. */
function stripTime(text: string, at: DateTime): string {
  const minutes = at.toFormat("mm");
  const hour = `0?${at.hour}`;
  const local = at.setLocale("pt-BR");
  const [weekday, month] = [simplify(local.toFormat("cccc")).split("-")[0]!, simplify(local.toFormat("LLLL"))];
  const withUnit = minutes === "00" ? `${hour}(?::00|h00|\\s*h(?:oras?|rs?)?)(?:min)?` : `${hour}(?::|h)${minutes}(?:min|h)?`;
  // "Às 10" vale por 10:00; "10" sozinho pode ser qualquer coisa. "Às 10 e meia" e "10h da noite" são outro horário.
  const time = minutes === "00" ? `(?:\\bas\\s+)?${withUnit}|\\bas\\s+${hour}` : `(?:\\bas\\s+)?${withUnit}`;
  const end = "(?![\\w:/]|\\s*(?:e|h|horas?)\\b|\\s+da\\s+(?:tarde|noite|madrugada)\\b)";
  const date = `(?:\\bdia\\s+)?0?${at.day}/0?${at.month}(?![\\w/])|\\bdia\\s+0?${at.day}(?:\\s+de\\s+${month})?(?![\\w/]|\\s+de\\b)`;
  const day = `(?:\\bn?a\\s+)?\\b${weekday}(?:[- ]feira)?\\b`;
  return simplify(text).replace(new RegExp(`(?<![\\w/:])(?:${time})${end}|(?<![\\w/:])(?:${date})|${day}`, "g"), " ");
}

/** A chamada que cumpre o pedido, com os dados que o cliente viu. */
export function toCall(request: Request, timezone: string): { name: string; args: Record<string, string> } {
  const at = (date: Date) => DateTime.fromJSDate(date, { zone: timezone }).toFormat("yyyy-MM-dd'T'HH:mm");
  switch (request.kind) {
    case "agendar":
      return { name: "agendar_reuniao", args: { nome: request.name, email: request.email, data_hora_inicio: at(request.start), assunto: request.subject } };
    case "remarcar":
      return { name: "remarcar_reuniao", args: { reuniao: at(request.from), novo_horario: at(request.to) } };
    case "cancelar":
      return { name: "cancelar_reuniao", args: { reuniao: at(request.start) } };
  }
}

/** Maiúsculas e espaços a mais não contam como mudança. */
function key(request: Request): string {
  return JSON.stringify(request, (_, value) => (typeof value === "string" ? value.trim().replace(/\s+/g, " ").toLowerCase() : value));
}
