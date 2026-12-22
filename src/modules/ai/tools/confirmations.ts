import type { Turn } from "./tool.js";

const VALID_FOR_MS = 24 * 60 * 60 * 1000;

/**
 * Garante que o cliente teve a chance de conferir os dados antes de a reunião ser marcada:
 * a primeira chamada só registra o pedido, e a mesma chamada em um turno seguinte,
 * depois de o cliente responder, é que vale.
 */
export class Confirmations {
  private readonly byContact = new Map<string, { details: string; turn: Turn; at: number }>();

  /** true se estes dados já foram mostrados ao cliente em um turno anterior. */
  check(contactId: string, details: string, turn: Turn): boolean {
    const shown = this.byContact.get(contactId);
    if (shown && shown.details === details && Date.now() - shown.at < VALID_FOR_MS) return shown.turn !== turn;
    this.byContact.set(contactId, { details, turn, at: Date.now() });
    return false;
  }

  clear(contactId: string): void {
    this.byContact.delete(contactId);
  }
}
