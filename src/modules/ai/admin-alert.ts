import type { Contact } from "../../generated/prisma/client.js";
import type { EvolutionClient } from "../whatsapp/evolution.client.js";

export type AdminAlert = (title: string, contact: Contact, details: string) => Promise<void>;

export function createAdminAlert(evolution: EvolutionClient, adminPhone: string): AdminAlert {
  return async (title, contact, details) => {
    const who = contact.name ? `${contact.name} (+${contact.phone})` : `+${contact.phone}`;
    await evolution.sendText(adminPhone, `${title}\nCliente: ${who}\nConversa: https://wa.me/${contact.phone}\n\n${details}`);
  };
}
