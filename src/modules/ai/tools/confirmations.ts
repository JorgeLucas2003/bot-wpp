import type { Turn } from "./tool.js";

const VALID_FOR_MS = 24 * 60 * 60 * 1000;

export interface BookingRequest {
  name: string;
  email: string;
  subject: string;
  start: Date;
}

/**
 * Garante que o cliente conferiu os dados antes de a reunião ser marcada: a primeira
 * chamada só registra o pedido, e a mesma chamada em um turno seguinte, depois de o
 * cliente responder, é que vale. Se algum dado mudar, ele confere de novo.
 */
export class Confirmations {
  private readonly byContact = new Map<string, { request: BookingRequest; turn: Turn; at: number }>();

  /** true se estes dados já foram mostrados ao cliente em um turno anterior. */
  check(contactId: string, request: BookingRequest, turn: Turn): boolean {
    const shown = this.byContact.get(contactId);
    if (shown && this.pending(contactId) && key(shown.request) === key(request)) return shown.turn !== turn;
    this.byContact.set(contactId, { request, turn, at: Date.now() });
    return false;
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

/** Maiúsculas e espaços a mais não contam como mudança. */
function key({ name, email, subject, start }: BookingRequest): string {
  const texts = [name, email, subject].map((text) => text.trim().replace(/\s+/g, " ").toLowerCase());
  return JSON.stringify([start.getTime(), ...texts]);
}
