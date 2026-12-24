import { z } from "zod";
import type { MessageType } from "../../generated/prisma/client.js";
import { MAX_FILE_BYTES } from "./evolution.client.js";

const upsertSchema = z.object({
  event: z.literal("messages.upsert"),
  instance: z.string(),
  data: z.object({
    key: z.object({
      id: z.string().min(1),
      remoteJid: z.string(),
      fromMe: z.boolean().default(false),
    }),
    pushName: z.string().nullish(),
    message: z.record(z.string(), z.unknown()).nullish(),
    contextInfo: z.unknown().optional(),
    messageTimestamp: z.coerce.number().positive(),
  }),
});

/** Um arquivo que a IA consegue ler. */
export interface IncomingMedia {
  kind: "audio" | "file";
  /** O que a Evolution precisa para baixar o arquivo. */
  source: unknown;
}

export interface IncomingMessage {
  waMessageId: string;
  phone: string;
  fromMe: boolean;
  name: string | null;
  type: MessageType;
  content: string;
  sentAt: Date;
  media?: IncomingMedia;
  /** O texto da mensagem que esta responde, se houver. */
  quoted?: string;
}

type FilterResult = { message: IncomingMessage } | { ignored: string };

// Chegam como mensagem, mas não são uma fala de ninguém.
const NOT_A_MESSAGE = ["reactionMessage", "protocolMessage", "pollUpdateMessage", "editedMessage"];

const PLACEHOLDERS: Record<string, string> = {
  imageMessage: "[imagem]",
  videoMessage: "[vídeo]",
  documentMessage: "[documento]",
  stickerMessage: "[figurinha]",
  contactMessage: "[contato]",
  contactsArrayMessage: "[contatos]",
  locationMessage: "[localização]",
};

type Content = Record<string, unknown>;

function asContent(value: unknown): Content | null {
  return typeof value === "object" && value !== null ? (value as Content) : null;
}

const VIEW_ONCE = ["viewOnceMessage", "viewOnceMessageV2", "viewOnceMessageV2Extension"];
const MAX_PAGES = 100;

/** O tamanho vem como número, texto ou um inteiro de 64 bits partido em dois. */
function fileSize(value: unknown): number {
  const long = asContent(value);
  return Number(long ? Number(long.high) * 2 ** 32 + (Number(long.low) >>> 0) : value) || 0;
}

/** Imagem ou PDF de tamanho razoável. O que é de visualização única o cliente não quis deixar guardado. */
function isReadableFile(raw: Content): boolean {
  const outer = asContent(asContent(raw.ephemeralMessage)?.message) ?? raw;
  const { imageMessage, documentMessage } = unwrap(raw);
  const image = asContent(imageMessage);
  const document = asContent(documentMessage);
  const file = image ?? document;
  if (!file || VIEW_ONCE.some((key) => outer[key]) || file.viewOnce === true) return false;
  if (document && !/^(application\/pdf|image\/)/.test(String(document.mimetype))) return false;
  return fileSize(file.fileLength) <= MAX_FILE_BYTES && (Number(file.pageCount) || 0) <= MAX_PAGES;
}

/** Mensagens temporárias, de visualização única e com legenda vêm dentro de outro envelope. */
function unwrap(message: Content): Content {
  for (const wrapper of [
    "ephemeralMessage",
    "viewOnceMessage",
    "viewOnceMessageV2",
    "viewOnceMessageV2Extension",
    "documentWithCaptionMessage",
  ]) {
    const inner = asContent(asContent(message[wrapper])?.message);
    if (inner) return unwrap(inner);
  }
  return message;
}

function readContent(raw: Content): { type: MessageType; content: string } | null {
  const message = unwrap(raw);

  const text = message.conversation ?? asContent(message.extendedTextMessage)?.text;
  if (typeof text === "string") return text.trim() ? { type: "TEXT", content: text.trim() } : null;

  if (message.audioMessage) return { type: "AUDIO", content: "[áudio não transcrito]" };

  const kind = Object.keys(message).find((key) => key.endsWith("Message") && message[key]);
  if (!kind || NOT_A_MESSAGE.includes(kind)) return null;

  const caption = asContent(message[kind])?.caption;
  const label = PLACEHOLDERS[kind] ?? "[mensagem não suportada]";
  return { type: "OTHER", content: typeof caption === "string" && caption ? `${label} ${caption}` : label };
}

/** A citação vem dentro da mensagem ou ao lado dela, conforme a Evolution a entregue. */
function readQuoted(message: Content, contextInfo: unknown): string | undefined {
  const context = asContent(asContent(unwrap(message).extendedTextMessage)?.contextInfo) ?? asContent(contextInfo);
  const quoted = asContent(context?.quotedMessage);
  return (quoted && readContent(quoted)?.content) ?? undefined;
}

/** O cliente escolhe o próprio nome, que vai para as instruções da IA: uma linha só, e curta. */
function cleanName(name: string | null | undefined): string | null {
  return name?.replace(/\s+/g, " ").trim().slice(0, 60) || null;
}

export function filterWebhook(body: unknown, instance: string): FilterResult {
  const event = asContent(body)?.event;
  if (event !== "messages.upsert") return { ignored: "outro evento" };

  const parsed = upsertSchema.safeParse(body);
  if (!parsed.success) return { ignored: "formato inesperado" };
  const { data } = parsed.data;
  if (parsed.data.instance !== instance) return { ignored: "outra instância" };

  const [user = "", server] = data.key.remoteJid.split("@");
  if (server === "g.us") return { ignored: "grupo" };
  if (server === "broadcast") return { ignored: "status ou lista de transmissão" };
  if (server === "newsletter") return { ignored: "canal" };
  // "@lid" é um id anônimo. A Evolution troca pelo telefone sempre que o conhece.
  if (server === "lid") return { ignored: "sem telefone (lid)" };
  if (server !== "s.whatsapp.net") return { ignored: "remetente desconhecido" };

  const phone = user.split(":")[0]!;
  if (!/^\d+$/.test(phone) || phone === "0") return { ignored: "remetente desconhecido" };

  const content = data.message ? readContent(data.message) : null;
  if (!content) return { ignored: "sem conteúdo" };
  const kind = content.type === "AUDIO" ? "audio" : content.type === "OTHER" && isReadableFile(data.message!) ? "file" : null;

  const quoted = readQuoted(data.message!, data.contextInfo);
  return {
    message: {
      waMessageId: data.key.id,
      phone,
      fromMe: data.key.fromMe,
      name: data.key.fromMe ? null : cleanName(data.pushName),
      ...content,
      sentAt: new Date(data.messageTimestamp * 1000),
      ...(quoted && { quoted }),
      ...(kind && { media: { kind, source: { key: data.key, message: unwrap(data.message!) } } }),
    },
  };
}
