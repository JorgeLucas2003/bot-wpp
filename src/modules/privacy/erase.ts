import type { Db } from "../../db/client.js";
import type { Appointment, Contact } from "../../generated/prisma/client.js";
import { samePhone } from "../../lib/phone.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ClientData {
  contact: Contact;
  messages: number;
  appointments: Appointment[];
}

/** Procura pelo telefone, com ou sem o nono dígito. */
export async function findClient(db: Db, phone: string): Promise<ClientData[]> {
  const contacts = (await db.contact.findMany()).filter((contact) => samePhone(contact.phone, phone));
  return Promise.all(
    contacts.map(async (contact) => ({
      contact,
      messages: await db.message.count({ where: { contactId: contact.id } }),
      appointments: await db.appointment.findMany({ where: { contactId: contact.id }, orderBy: { startsAt: "asc" } }),
    })),
  );
}

/** Apaga o contato, as mensagens e as reuniões do banco do bot. Não mexe no Google Calendar. */
export async function eraseClient(db: Db, contactId: string): Promise<void> {
  await db.$transaction([
    db.appointment.deleteMany({ where: { contactId } }),
    db.contact.delete({ where: { id: contactId } }), // as mensagens e a fila de espera vão junto
  ]);
  await compact(db);
}

/**
 * Apaga o que passou do prazo: mensagens antigas, reuniões que já aconteceram
 * e os contatos que ficaram sem nada. Devolve quantos registros saíram.
 */
export async function purgeOld(db: Db, days: number, now = new Date()): Promise<number> {
  if (days === 0) return 0;
  const cutoff = new Date(now.getTime() - days * DAY_MS);
  const results = await db.$transaction([
    db.message.deleteMany({ where: { sentAt: { lt: cutoff } } }),
    db.appointment.deleteMany({ where: { endsAt: { lt: cutoff } } }),
    db.contact.deleteMany({
      where: { createdAt: { lt: cutoff }, messages: { none: {} }, appointments: { none: {} } },
    }),
  ]);
  const deleted = results.reduce((total, { count }) => total + count, 0);
  if (deleted > 0) await compact(db);
  return deleted;
}

/** O SQLite deixa o conteúdo apagado no arquivo até reaproveitar o espaço; isto refaz o arquivo sem ele. */
async function compact(db: Db): Promise<void> {
  await db.$executeRawUnsafe("VACUUM");
}
