// Converse com a IA DE VERDADE pelo terminal: npm run conversar
// Usa a GEMINI_API_KEY e o negocio.md. O WhatsApp e a agenda são simulados,
// então nada é enviado a ninguém e nenhum evento real é criado.
// Com DETALHES=1 no ambiente, mostra também as ferramentas que a IA usou, com o que ela mandou e o que recebeu.
// Com SEM_AGENDA=1, a IA atende como se a agenda ainda não estivesse conectada.
import { existsSync, readFileSync } from "node:fs";
import { extname } from "node:path";
import { DateTime } from "luxon";
import { createInterface } from "node:readline";
import { loadBusinessInfo } from "../src/modules/ai/prompt.js";
import { ADMIN, createHarness } from "./harness.js";
import { upsert } from "./webhook.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const key = process.env.GEMINI_API_KEY;
if (!key) {
  console.error("Cole sua chave na linha GEMINI_API_KEY= do arquivo .env e salve.");
  process.exit(1);
}

const optional = Object.fromEntries(
  ["GEMINI_MODEL", "GEMINI_TRANSCRIBE_MODEL", "CHANGE_NOTICE_MINUTES"].flatMap((name) => (process.env[name] ? [[name, process.env[name]!]] : [])),
);
const bot = await createHarness(
  { GEMINI_API_KEY: key, DEBOUNCE_SECONDS: "1", ...optional },
  { ai: "real", businessInfo: loadBusinessInfo(), calendar: process.env.SEM_AGENDA !== "1", logLevel: process.env.DETALHES === "1" ? "trace" : "error" },
);
const jid = "5581900000001@s.whatsapp.net";

const BUSY = "Ocupado (simulado)";

const TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

/** Manda um arquivo do computador, como o cliente mandaria pelo WhatsApp. */
async function sendFile(path: string): Promise<boolean> {
  const mimetype = TYPES[extname(path).toLowerCase()];
  if (!mimetype || !existsSync(path)) {
    console.log("\nUse o caminho de um PDF, JPG, PNG ou WEBP que exista.");
    return false;
  }
  const file = readFileSync(path);
  bot.evolution.media = { base64: file.toString("base64"), mimetype };
  const kind = mimetype === "application/pdf" ? "documentMessage" : "imageMessage";
  await bot.post(upsert({ jid, name: "Cliente", message: { [kind]: { mimetype, fileLength: String(file.length) } } }));
  await bot.conversation.idle();
  const saved = await bot.db.message.findFirst({ where: { type: "OTHER" }, orderBy: { createdAt: "desc" } });
  console.log(`\n(gravado na conversa: ${saved?.content})`);
  return true;
}

/** Roda o job de lembretes como se faltassem 24 horas para a reunião ou, se ela é para já, 2 horas. */
async function remind(): Promise<void> {
  const next = await bot.db.appointment.findFirst({ where: { status: "CONFIRMED" }, orderBy: { startsAt: "asc" } });
  if (!next || !bot.reminders) return;
  for (const hours of [24, 2]) {
    if (await bot.reminders.run(new Date(next.startsAt.getTime() - hours * 3_600_000))) return;
  }
}

/** Enche um dia da agenda, para testar a fila de espera. */
function fill(day: string): void {
  const date = DateTime.fromISO(day, { zone: bot.env.TIMEZONE });
  if (!date.isValid) return console.log("\nUse a data assim: /lotar 2026-12-28");
  bot.google.addEvent(BUSY, date.startOf("day").toJSDate(), date.endOf("day").toJSDate());
  console.log("\n(o dia ficou cheio)");
}

/** Esvazia os dias lotados e roda a fila como se fosse meio-dia. */
async function free(): Promise<void> {
  for (const [id, event] of bot.google.events) if (event.summary === BUSY) bot.google.events.delete(id);
  await bot.waitlist?.run(DateTime.now().setZone(bot.env.TIMEZONE).set({ hour: 12 }).toJSDate());
}

/** Roda a mensagem depois da reunião como se a próxima tivesse acabado há 1 hora. */
async function afterMeeting(): Promise<void> {
  const next = await bot.db.appointment.findFirst({ where: { status: "CONFIRMED" }, orderBy: { startsAt: "asc" } });
  if (next) await bot.followUp?.run(new Date(next.endsAt.getTime() + 3_600_000));
}

console.log('Você é o cliente. Escreva e tecle Enter. Para receber o lembrete da próxima reunião, escreva "/lembrete". Para mandar uma foto ou um PDF, escreva "/arquivo" e o caminho. Para testar a fila de espera, "/lotar 2026-12-28" e "/vagar". Para a mensagem depois da reunião, "/depois". Para sair, escreva "sair".\n');
const input = createInterface({ input: process.stdin, output: process.stdout, prompt: "Você: " });
input.prompt();

for await (const line of input) {
  const text = line.trim();
  if (text === "sair") break;
  if (text) {
    const before = bot.evolution.sent.length;
    let delivered = true;
    if (text === "/lembrete") await remind();
    else if (text === "/vagar") await free();
    else if (text === "/depois") await afterMeeting();
    else if (text.startsWith("/lotar")) fill(text.slice(6).trim());
    else if (text.startsWith("/arquivo ")) delivered = await sendFile(text.slice(9).trim().replace(/^"|"$/g, ""));
    else await bot.post(upsert({ jid, name: "Cliente", text }));
    await bot.conversation.idle();
    const sent = bot.evolution.sent.slice(before);
    for (const m of sent) console.log(`\n${m.number === ADMIN ? "→ Alerta para o administrador" : "Bot"}: ${m.text}`);
    if (sent.length === 0 && delivered && !text.startsWith("/lotar")) {
      const reason = text.startsWith("/") ? "não há nada para enviar" : "o bot está pausado: a conversa foi passada para uma pessoa";
      console.log(`\n(${reason})`);
    }
    console.log();
  }
  input.prompt();
}
input.close();

const events = bot.google.active();
if (events.length > 0) console.log("\nReuniões criadas na agenda simulada:");
for (const e of events) {
  console.log(`  ${new Date(e.start.dateTime).toLocaleString("pt-BR", { timeZone: bot.env.TIMEZONE })}: ${e.summary}`);
}
await bot.close();
