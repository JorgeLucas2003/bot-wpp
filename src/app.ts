import Fastify, { LogController, type FastifyInstance } from "fastify";
import type { Env } from "./config/env.js";
import type { Db } from "./db/client.js";
import type { Logger } from "./lib/logger.js";
import { createAdminAlert } from "./modules/ai/admin-alert.js";
import { createAi } from "./modules/ai/index.js";
import type { GeminiClient } from "./modules/ai/gemini.client.js";
import type { BookingService } from "./modules/calendar/booking.service.js";
import { ConversationService } from "./modules/conversation/conversation.service.js";
import { echoReply } from "./modules/conversation/reply.js";
import { MaintenanceJob } from "./modules/maintenance/maintenance.job.js";
import { privacyNotice } from "./modules/privacy/notice.js";
import { Attendance } from "./modules/reminders/attendance.js";
import { FollowUpJob } from "./modules/reminders/follow-up.job.js";
import { RemindersJob } from "./modules/reminders/reminders.job.js";
import { TeamService } from "./modules/team/team.service.js";
import { WaitlistService } from "./modules/waitlist/waitlist.service.js";
import { EvolutionClient } from "./modules/whatsapp/evolution.client.js";
import { registerWebhook } from "./modules/whatsapp/webhook.route.js";

export interface App {
  server: FastifyInstance;
  conversation: ConversationService;
  /** null enquanto a agenda não está conectada. */
  reminders: RemindersJob | null;
  followUp: FollowUpJob | null;
  waitlist: WaitlistService | null;
  maintenance: MaintenanceJob;
  team: TeamService;
}

interface AppDeps {
  env: Env;
  db: Db;
  log: Logger;
  /** null: responde um texto fixo, sem IA. */
  gemini: GeminiClient | null;
  /** null: a agenda não está conectada. */
  booking: BookingService | null;
  businessInfo: string;
}

export function createApp({ env, db, log, gemini, booking, businessInfo }: AppDeps): App {
  const evolution = new EvolutionClient(env);
  const alertAdmin = env.ADMIN_WHATSAPP ? createAdminAlert(evolution, env.ADMIN_WHATSAPP) : null;
  const attendance = booking && new Attendance(booking, alertAdmin, env, log);
  const announce = (contactId: string, text: string): Promise<void> => {
    ai?.forgetQuestion(contactId);
    return conversation.send(contactId, text);
  };
  const waitlist = booking && new WaitlistService(db, booking, announce, env, log);
  const ai = gemini && createAi({ env, db, evolution, gemini, booking, attendance, waitlist, businessInfo, log });
  const config = { ...env, privacyNotice: privacyNotice(env) };
  const conversation = new ConversationService(db, evolution, ai?.buildReply ?? echoReply, config, log, ai, attendance?.answerReminder.bind(attendance));
  const reminders =
    booking && new RemindersJob(db, booking, (contactId, text) => conversation.send(contactId, text), env, log);

  const followUp = booking && new FollowUpJob(db, booking, announce, env, log);
  const team = new TeamService(db, booking, (text) => evolution.sendText(env.ADMIN_WHATSAPP, text), env, log);

  const server = Fastify({
    loggerInstance: log,
    // Sem uma linha de log por requisição: a Evolution chama o webhook a cada evento.
    logController: new LogController({ disableRequestLogging: true }),
  }) as unknown as FastifyInstance;

  server.get("/health", async () => {
    await db.$queryRaw`SELECT 1`;
    return { status: "ok" };
  });
  registerWebhook(server, env, conversation, team);

  return { server, conversation, reminders, followUp, waitlist, maintenance: new MaintenanceJob(db, env, log), team };
}
