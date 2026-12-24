import { z } from "zod";
import type { Env } from "../../config/env.js";

const sentSchema = z.object({
  key: z.object({ id: z.string().min(1) }),
  messageTimestamp: z.coerce.number().positive().optional(),
});

const mediaSchema = z.object({ base64: z.string().min(1), mimetype: z.string().min(1) });

export type Media = z.output<typeof mediaSchema>;

/** Fotos do WhatsApp têm menos de 1 MB; o limite é para documentos. O Gemini aceita 20 MB por pedido, já em base64. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

interface SentMessage {
  waMessageId: string;
  sentAt: Date;
}

type EvolutionConfig = Pick<Env, "EVOLUTION_API_URL" | "EVOLUTION_API_KEY" | "EVOLUTION_INSTANCE">;

export class EvolutionClient {
  constructor(private readonly config: EvolutionConfig) {}

  async sendText(phone: string, text: string): Promise<SentMessage> {
    const body = await this.request("POST", `/message/sendText/${this.instance}`, { number: phone, text });
    const sent = sentSchema.parse(body);
    return {
      waMessageId: sent.key.id,
      sentAt: sent.messageTimestamp ? new Date(sent.messageTimestamp * 1000) : new Date(),
    };
  }

  /** Baixa e decifra a mídia. `message` é o objeto `data` do webhook, com `key` e `message`. */
  async downloadMedia(message: unknown): Promise<Media> {
    const body = await this.request("POST", `/chat/getBase64FromMediaMessage/${this.instance}`, { message });
    return mediaSchema.parse(body);
  }

  async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const response = await fetch(this.config.EVOLUTION_API_URL + path, {
      method,
      headers: { apikey: this.config.EVOLUTION_API_KEY, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new EvolutionError(`Evolution respondeu ${response.status} em ${path}: ${detail}`, response.status);
    }
    return response.json();
  }

  private get instance(): string {
    return encodeURIComponent(this.config.EVOLUTION_INSTANCE);
  }
}

export class EvolutionError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
