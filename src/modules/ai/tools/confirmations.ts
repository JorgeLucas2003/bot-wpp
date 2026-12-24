import { formatDateTime } from "../../../lib/time.js";
import type { Turn } from "./tool.js";

const VALID_FOR_MS = 24 * 60 * 60 * 1000;

export interface BookingRequest {
  name: string;
  email: string;
  subject: string;
  start: Date;
}

/**
 * Garante que o cliente conferiu os dados e disse que sim antes de a reunião ser marcada.
 * Não basta a IA entender que ele confirmou: os dados precisam ter sido entregues a ele,
 * e a resposta precisa ser um "sim" claro. Na dúvida, o bot pergunta de novo.
 */
export class Confirmations {
  private readonly byContact = new Map<string, { request: BookingRequest; details: string; at: number }>();

  constructor(private readonly timezone: string) {}

  /** Devolve a pergunta a fazer ao cliente, ou null se ele já confirmou estes dados. */
  check(contactId: string, request: BookingRequest, turn: Turn): string | null {
    const shown = this.pending(contactId) && this.byContact.get(contactId)!;
    if (shown && key(shown.request) === key(request)) {
      const delivered = turn.delivered.some((text) => text.includes(shown.details));
      if (!delivered) return question(shown.details);
      if (isClearYes(turn.text)) return null;
      return `Só para eu não marcar errado:\n\n${shown.details}\n\nPosso confirmar? Se estiver tudo certo, responda *sim*.`;
    }
    const details = describe(request, this.timezone);
    this.byContact.set(contactId, { request, details, at: Date.now() });
    return question(details);
  }

  /** O que o cliente recebeu para conferir e ainda não confirmou. */
  pending(contactId: string): BookingRequest | null {
    const shown = this.byContact.get(contactId);
    return shown && Date.now() - shown.at < VALID_FOR_MS ? shown.request : null;
  }

  clear(contactId: string): void {
    this.byContact.delete(contactId);
  }
}

const question = (details: string) => `Confira os dados da reunião:\n\n${details}\n\nPosso confirmar?`;

function describe({ name, email, subject, start }: BookingRequest, timezone: string): string {
  return `*Quando:* ${formatDateTime(start, timezone)}\n*Nome:* ${name}\n*E-mail:* ${email}\n*Assunto:* ${subject}`;
}

const YES =
  /\b(sim+|s|ss|pode|podemos|confirm\w*|isso|ok|okay|okey|certo|certinho|correto|corretos|perfeito|beleza|blz|claro|fechado|combinado|positivo|exato|exatamente|marca|marque|marcar|agenda|agende|agendar|bora|vamos|aceito|concordo|otimo|show|joia|legal|ta bom|tudo bem|certeza|uhum|aham)\b|👍|👌|✅/u;
const DOUBT =
  /[?\d]|\b(nao|n|nem|nunca|mas|so que|porem|espera\w*|espere|pera|perai|calma|depois|ainda|talvez|acho|troca\w*|troque|muda\w*|mude|altera\w*|altere|corrig\w*|corrija|outr[oa]s?|cancel\w*|desist\w*|errad[oa]s?|erro|antes|deixa|melhor|prefiro|se|quando)\b/;

/** Só vale o que é claramente um "sim": perguntar uma vez a mais incomoda menos que marcar errado. */
export function isClearYes(text: string): boolean {
  const plain = text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  return YES.test(plain) && !DOUBT.test(plain);
}

/** Maiúsculas e espaços a mais não contam como mudança. */
function key({ name, email, subject, start }: BookingRequest): string {
  const texts = [name, email, subject].map((text) => text.trim().replace(/\s+/g, " ").toLowerCase());
  return JSON.stringify([start.getTime(), ...texts]);
}
