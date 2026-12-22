const VALID_FOR_MS = 24 * 60 * 60 * 1000;

/**
 * Horários que consultar_agenda mostrou em cada conversa. Só eles podem ser agendados.
 * Fica em memória: depois de um reinício, a IA precisa consultar de novo, o que é inofensivo.
 */
export class OfferedSlots {
  private readonly byContact = new Map<string, Map<number, number>>();

  add(contactId: string, starts: Date[]): void {
    const offered = this.byContact.get(contactId) ?? new Map<number, number>();
    for (const start of starts) offered.set(start.getTime(), Date.now());
    this.byContact.set(contactId, offered);
  }

  has(contactId: string, start: Date): boolean {
    const at = this.byContact.get(contactId)?.get(start.getTime());
    return at !== undefined && Date.now() - at < VALID_FOR_MS;
  }

  clear(contactId: string): void {
    this.byContact.delete(contactId);
  }
}
