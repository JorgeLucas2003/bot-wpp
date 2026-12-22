// Testa a agenda REAL: lista horários livres, cria um evento de teste com Meet e o apaga.
// Não convida ninguém além do e-mail reservado para testes e não usa o banco do bot.
import { randomUUID } from "node:crypto";
import { loadEnv } from "../src/config/env.js";
import { formatDateTime } from "../src/lib/time.js";
import { GoogleCalendarClient, isGoogleConfigured } from "../src/modules/calendar/google.client.js";
import { freeSlots } from "../src/modules/calendar/slots.js";

async function main(): Promise<void> {
  const env = loadEnv();
  if (!isGoogleConfigured(env)) throw new Error("Agenda não conectada. Rode antes: npm run google:auth");
  const google = new GoogleCalendarClient(env);

  const range = { start: new Date(), end: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) };
  const slots = freeSlots(range, await google.busy(range), env);
  console.log(`${slots.length} horários livres nos próximos 7 dias. Os primeiros:`);
  for (const slot of slots.slice(0, 5)) console.log(`  ${formatDateTime(slot.start, env.TIMEZONE)}`);

  const slot = slots.at(-1);
  if (!slot) return;
  const id = randomUUID().replaceAll("-", "");
  const event = await google.create({
    ...slot,
    id,
    subject: "Teste do bot (pode apagar)",
    attendeeName: "Teste",
    attendeeEmail: "teste@example.com",
  });
  try {
    console.log(`\nEvento de teste criado em ${formatDateTime(event.start, env.TIMEZONE)}`);
    console.log(`Link do Meet: ${event.meetUrl ?? "NÃO FOI CRIADO"}`);
    const taken = (await google.busy(slot)).length > 0;
    console.log(taken ? "O horário passou a constar como ocupado." : "ATENÇÃO: o horário continua livre.");
  } finally {
    await google.remove(id);
    console.log("Evento de teste apagado.");
  }
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
