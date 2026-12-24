import type { Contact, Message } from "../../generated/prisma/client.js";

export interface ReplyInput {
  contact: Contact;
  /** As mensagens picadas do cliente, já juntas em um texto. */
  text: string;
  /** Quando a primeira delas chegou. */
  receivedAt: Date;
  /** O que veio antes de `text`, da mensagem mais antiga para a mais nova. */
  history: Message[];
}

export type BuildReply = (input: ReplyInput) => Promise<string>;

/** Usada enquanto não há GEMINI_API_KEY. */
export const echoReply: BuildReply = async ({ text }) => `🤖 Bot no ar. Recebi:\n\n${text}`;
