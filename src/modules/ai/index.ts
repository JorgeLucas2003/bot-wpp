import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import type { Logger } from "../../lib/logger.js";
import type { BookingService } from "../calendar/booking.service.js";
import type { ReadMedia } from "../conversation/conversation.service.js";
import type { BuildReply } from "../conversation/reply.js";
import type { EvolutionClient } from "../whatsapp/evolution.client.js";
import { privacyNotice } from "../privacy/notice.js";
import { createAdminAlert, type AdminAlert } from "./admin-alert.js";
import { Agent } from "./agent.js";
import type { Attendance } from "../reminders/attendance.js";
import { readFile } from "./file-reader.js";
import type { WaitlistService } from "../waitlist/waitlist.service.js";
import type { GeminiClient } from "./gemini.client.js";
import { agendarReuniao } from "./tools/agendar-reuniao.js";
import { cancelarReuniao, remarcarReuniao } from "./tools/mudar-reuniao.js";
import { confirmarPresenca } from "./tools/confirmar-presenca.js";
import { entrarNaFila, sairDaFila } from "./tools/fila-de-espera.js";
import { chamarHumano } from "./tools/chamar-humano.js";
import { consultarAgenda } from "./tools/consultar-agenda.js";
import { Confirmations } from "./tools/confirmations.js";
import { OfferedSlots } from "./tools/offered-slots.js";

interface Ai {
  buildReply: BuildReply;
  readMedia: ReadMedia;
  alertAdmin: AdminAlert;
  /** Esquece a pergunta sem resposta: um "sim" a uma mensagem que o bot mandou depois não pode valer para ela. */
  forgetQuestion(contactId: string): void;
}

export function createAi(deps: {
  env: Env;
  db: Db;
  evolution: EvolutionClient;
  gemini: GeminiClient;
  /** null enquanto a agenda não está conectada: a IA atende, mas não agenda. */
  booking: BookingService | null;
  attendance: Attendance | null;
  waitlist: WaitlistService | null;
  businessInfo: string;
  log: Logger;
}): Ai {
  const { env, db, evolution, gemini, booking, attendance, waitlist, businessInfo, log } = deps;
  const alertAdmin = createAdminAlert(evolution, env.ADMIN_WHATSAPP);
  const offered = new OfferedSlots();
  const confirmations = new Confirmations(env.TIMEZONE);
  // A mudança já foi feita: se o aviso não sair, o cliente não pode receber uma mensagem de erro por isso.
  const notifyTeam: AdminAlert = (...alert) =>
    alertAdmin(...alert).catch((err) => log.error({ err }, "não consegui avisar o administrador"));
  const tools = [
    ...(booking
      ? [
          consultarAgenda(booking, waitlist, offered, env.TIMEZONE),
          agendarReuniao(db, booking, offered, confirmations, env.TIMEZONE),
          remarcarReuniao(booking, offered, confirmations, notifyTeam, env.TIMEZONE),
          cancelarReuniao(booking, confirmations, notifyTeam, env.TIMEZONE),
        ]
      : []),
    ...(attendance ? [confirmarPresenca(attendance, env.TIMEZONE)] : []),
    ...(waitlist ? [entrarNaFila(waitlist, offered, env.TIMEZONE), sairDaFila(waitlist)] : []),
    chamarHumano(db, alertAdmin, env.HANDOFF_PAUSE_HOURS),
  ];

  return {
    alertAdmin,
    forgetQuestion: (contactId) => confirmations.clear(contactId),
    buildReply: new Agent(db, gemini, tools, confirmations, booking, waitlist, alertAdmin, env, businessInfo, privacyNotice(env), log).reply,
    readMedia: async ({ kind, source }) => {
      const media = await evolution.downloadMedia(source);
      return kind === "audio" ? gemini.transcribe(media) : readFile(gemini, media);
    },
  };
}
