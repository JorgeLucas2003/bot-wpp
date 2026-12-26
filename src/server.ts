import { createApp } from "./app.js";
import { loadEnv, type Env } from "./config/env.js";
import { createDb } from "./db/client.js";
import { createLogger } from "./lib/logger.js";
import { GeminiClient } from "./modules/ai/gemini.client.js";
import { loadBusinessInfo } from "./modules/ai/prompt.js";
import { BookingService } from "./modules/calendar/booking.service.js";
import { GoogleCalendarClient, isGoogleConfigured } from "./modules/calendar/google.client.js";

let env: Env;
try {
  env = loadEnv();
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

const log = createLogger(env.LOG_LEVEL);
const db = createDb(env.DATABASE_URL);
if (!env.GEMINI_API_KEY && env.ALLOWED_PHONES === "*") {
  // O texto fixo é só para testar a conexão: um cliente de verdade não pode recebê-lo.
  log.fatal("sem GEMINI_API_KEY, o bot só atende números de teste: preencha a chave ou troque o * de ALLOWED_PHONES");
  process.exit(1);
}
const booking = isGoogleConfigured(env) ? new BookingService(db, new GoogleCalendarClient(env), env, log) : null;
const gemini = env.GEMINI_API_KEY ? new GeminiClient(env) : null;
const businessInfo = loadBusinessInfo();
const { server, conversation, reminders, followUp, waitlist, maintenance, team } = createApp({ env, db, log, gemini, booking, businessInfo });

let stopReminders: (() => Promise<void>) | undefined;
let stopFollowUp: (() => Promise<void>) | undefined;
let stopWaitlist: (() => Promise<void>) | undefined;
let stopTeam: (() => Promise<void>) | undefined;
let stopMaintenance: (() => Promise<void>) | undefined;
let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await stopReminders?.();
  await stopFollowUp?.();
  await stopWaitlist?.();
  await stopMaintenance?.();
  await stopTeam?.();
  await server.close();
  await conversation.stop();
  await db.$disconnect();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// 0.0.0.0 para a Evolution, dentro do Docker, conseguir chamar o bot.
await server.listen({ port: env.PORT, host: "0.0.0.0" });

const pending = await conversation.resumePending();
if (pending > 0) log.info({ conversas: pending }, "retomando conversas sem resposta");

// Sem a agenda, o bot ainda atende: não vale derrubar tudo por isso.
await booking?.recoverPending().catch((err) => log.error({ err }, "não consegui falar com o Google Calendar"));

if (reminders && env.REMINDERS_ENABLED) {
  stopReminders = reminders.start();
  void reminders.run(); // não espera a primeira rodada do cron depois de ficar fora do ar
}

if (env.FOLLOW_UP_ENABLED) stopFollowUp = followUp?.start();
// Só a IA põe alguém na fila.
if (gemini && env.AI_ENABLED) stopWaitlist = waitlist?.start();
if (env.ADMIN_WHATSAPP && env.TEAM_SUMMARY_TIME) stopTeam = team.start();

stopMaintenance = maintenance.start();
void maintenance.run(); // se o computador estava desligado de madrugada

if (!booking) log.warn("Google Calendar não conectado (npm run google:auth): sem agendamento nem lembretes");
if (!gemini) log.warn("sem GEMINI_API_KEY: respondendo um texto fixo");
else if (!businessInfo.replace(/^#.*$/gm, "").trim()) log.warn("negocio.md vazio: a IA não sabe nada sobre o escritório");
if (!env.AI_ENABLED) log.warn("AI_ENABLED=false: gravando mensagens sem responder");
log.info(env.ALLOWED_PHONES === "*" ? "atendendo TODOS os números" : `atendendo ${env.ALLOWED_PHONES.length} número(s) de teste`);
