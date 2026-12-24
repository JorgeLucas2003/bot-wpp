import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import type { Logger } from "../../lib/logger.js";
import type { BookingService } from "../calendar/booking.service.js";
import type { Transcribe } from "../conversation/conversation.service.js";
import type { BuildReply } from "../conversation/reply.js";
import type { EvolutionClient } from "../whatsapp/evolution.client.js";
import { createAdminAlert } from "./admin-alert.js";
import { Agent } from "./agent.js";
import type { GeminiClient } from "./gemini.client.js";
import { agendarReuniao } from "./tools/agendar-reuniao.js";
import { chamarHumano } from "./tools/chamar-humano.js";
import { consultarAgenda } from "./tools/consultar-agenda.js";
import { Confirmations } from "./tools/confirmations.js";
import { OfferedSlots } from "./tools/offered-slots.js";

export interface Ai {
  buildReply: BuildReply;
  transcribe: Transcribe;
}

export function createAi(deps: {
  env: Env;
  db: Db;
  evolution: EvolutionClient;
  gemini: GeminiClient;
  /** null enquanto a agenda não está conectada: a IA atende, mas não agenda. */
  booking: BookingService | null;
  businessInfo: string;
  log: Logger;
}): Ai {
  const { env, db, evolution, gemini, booking, businessInfo, log } = deps;
  const alertAdmin = createAdminAlert(evolution, env.ADMIN_WHATSAPP);
  const offered = new OfferedSlots();
  const confirmations = new Confirmations();
  const tools = [
    ...(booking
      ? [
          consultarAgenda(booking, offered, env.TIMEZONE),
          agendarReuniao(db, booking, offered, confirmations, env.TIMEZONE),
        ]
      : []),
    chamarHumano(db, alertAdmin, env.HANDOFF_PAUSE_HOURS),
  ];
  const info = booking
    ? businessInfo
    : `${businessInfo}\n\nA agenda está fora do ar: não ofereça horários. Se o cliente quiser marcar, chame chamar_humano.`;

  return {
    buildReply: new Agent(db, gemini, tools, confirmations, alertAdmin, env, info.trim(), log).reply,
    transcribe: async (audio) => gemini.transcribe(await evolution.downloadMedia(audio)),
  };
}
