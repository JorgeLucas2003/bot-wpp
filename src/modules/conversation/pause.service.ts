import type { Contact, PauseReason } from "../../generated/prisma/client.js";
import type { Db } from "../../db/client.js";

export function isPaused(contact: Pick<Contact, "pausedUntil">, now = new Date()): boolean {
  return contact.pausedUntil !== null && contact.pausedUntil > now;
}

/** Pausa a IA até `until`. Nunca encurta uma pausa maior que já exista. */
export async function pauseContact(db: Db, contactId: string, until: Date, reason: PauseReason): Promise<boolean> {
  const { count } = await db.contact.updateMany({
    where: { id: contactId, OR: [{ pausedUntil: null }, { pausedUntil: { lt: until } }] },
    data: { pausedUntil: until, pauseReason: reason, ...(reason === "HANDOFF_REQUESTED" && { handoffAt: new Date() }) },
  });
  return count > 0;
}
