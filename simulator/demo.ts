// Mostra o bot funcionando sem WhatsApp e sem Google: npm run simular
// O código do bot é o de verdade; só as duas APIs externas são de mentira.
import { setTimeout as sleep } from "node:timers/promises";
import { formatDateTime } from "../src/lib/time.js";
import { createHarness } from "./harness.js";
import { upsert } from "./webhook.js";

const MARIA = { phone: "5581900000001", name: "Maria" };
const JOAO = { phone: "5581900000002", name: "João" };
const DEBOUNCE_SECONDS = 2;

const failures: string[] = [];
function check(description: string, passed: boolean): void {
  console.log(`   ${passed ? "✅" : "❌"} ${description}`);
  if (!passed) failures.push(description);
}
const title = (text: string) => console.log(`\n${text}`);

const bot = await createHarness({ DEBOUNCE_SECONDS: String(DEBOUNCE_SECONDS) });
const { evolution, google, booking, db, env } = bot;
const jid = (phone: string) => `${phone}@s.whatsapp.net`;
const when = (date: Date) => formatDateTime(date, env.TIMEZONE);

async function client(person: typeof MARIA, text: string): Promise<void> {
  console.log(`   ${person.name}: ${text}`);
  await bot.post(upsert({ jid: jid(person.phone), name: person.name, text }));
}
/** Espera o debounce e devolve o que o bot mandou nesse tempo. */
async function replies(): Promise<string[]> {
  const before = evolution.sent.length;
  await sleep(DEBOUNCE_SECONDS * 1000 + 500);
  const texts = evolution.sent.slice(before).map((m) => m.text);
  for (const text of texts) console.log(`   Bot: ${text.replaceAll("\n", "\n        ")}`);
  if (texts.length === 0) console.log("   (o bot não respondeu)");
  return texts;
}

try {
  console.log(`Simulação: WhatsApp e Google Calendar de mentira, espera de ${DEBOUNCE_SECONDS} s em vez de 6.`);

  title("1. Três mensagens picadas");
  await client(MARIA, "oi");
  await client(MARIA, "tudo bem?");
  await client(MARIA, "queria marcar uma reunião");
  const [reply, ...extra] = await replies();
  check("uma resposta só, com as três mensagens juntas", extra.length === 0 && !!reply?.includes("oi\ntudo bem?\nqueria"));

  title("2. Mensagem em grupo");
  await bot.post(upsert({ jid: "120363000000000000@g.us", text: "bom dia grupo" }));
  check("o bot ignora", (await replies()).length === 0);

  title("3. Um atendente responde pelo celular");
  console.log("   Atendente: Oi Maria, aqui é o Lucas!");
  await bot.post(upsert({ jid: jid(MARIA.phone), fromMe: true, text: "Oi Maria, aqui é o Lucas!" }));
  await client(MARIA, "que bom, Lucas!");
  const silent = (await replies()).length === 0;
  const maria = await db.contact.findUniqueOrThrow({ where: { phone: MARIA.phone } });
  const pausedHours = ((maria.pausedUntil?.getTime() ?? 0) - Date.now()) / 3_600_000;
  check("o bot fica quieto para a Maria por 2 horas", silent && Math.abs(pausedHours - 2) < 0.01);
  await client(JOAO, "olá");
  check("mas continua atendendo o João", (await replies()).length === 1);

  title("4. Horários livres na agenda");
  const week = () => booking.available(new Date(), new Date(Date.now() + 7 * 24 * 3_600_000));
  const before = await week();
  const [wanted, blocked] = [before[1]!, before[2]!];
  google.addEvent("Dentista", blocked.start, blocked.end);
  console.log(`   Compromisso criado à mão: ${when(blocked.start)}`);
  const free = await week();
  for (const slot of free.slice(0, 4)) console.log(`   Livre: ${when(slot.start)}`);
  const has = (list: typeof free, start: Date) => list.some((s) => s.start.getTime() === start.getTime());
  check("o horário do compromisso não é oferecido", !has(free, blocked.start) && has(free, wanted.start));

  title("5. Maria e João pedem o mesmo horário ao mesmo tempo");
  const joao = await db.contact.findUniqueOrThrow({ where: { phone: JOAO.phone } });
  const ask = (person: typeof MARIA, contactId: string) =>
    booking.book({ contactId, name: person.name, email: "cliente@example.com", subject: "Consulta", start: wanted.start });
  const results = await Promise.all([ask(MARIA, maria.id), ask(JOAO, joao.id)]);
  [MARIA, JOAO].forEach((person, i) => {
    const r = results[i]!;
    console.log(`   ${person.name}: ${r.ok ? `agendado para ${when(r.appointment.startsAt)}, ${r.appointment.meetUrl}` : r.reason}`);
  });
  const winner = results.find((r) => r.ok);
  check("só um consegue, com link do Meet", results.filter((r) => r.ok).length === 1 && !!(winner?.ok && winner.appointment.meetUrl));
  check("o horário sai da lista", !has(await week(), wanted.start));

  title("6. O evento é apagado direto na agenda");
  if (winner?.ok) google.cancel(winner.appointment.googleEventId);
  check("o horário volta para a lista", has(await week(), wanted.start));
  check("e outra pessoa consegue agendar", (await ask(JOAO, joao.id)).ok);

  title("7. Lembretes automáticos");
  const HOUR = 3_600_000;
  const later = (await week()).find((s) => s.start.getTime() > Date.now() + 25 * HOUR)!;
  const meeting = await booking.book({
    contactId: joao.id,
    name: "João Souza",
    email: "cliente@example.com",
    subject: "Consulta",
    start: later.start,
  });
  console.log(`   Reunião do João: ${when(later.start)}`);
  /** Roda o job como se faltassem `hours` horas para a reunião. */
  const remind = async (hours: number) => {
    const before = evolution.sent.length;
    await bot.reminders!.run(new Date(later.start.getTime() - hours * HOUR));
    const sent = evolution.sent.slice(before).filter((m) => m.text.includes(when(later.start)));
    console.log(`   Faltando ${hours} h: ${sent.length ? sent[0]!.text.replaceAll("\n", "\n        ") : "(nada enviado)"}`);
    return sent.length;
  };
  check("um lembrete 24 horas antes, sem repetir", (await remind(24)) === 1 && (await remind(23.8)) === 0);
  check("outro 2 horas antes, sem repetir", (await remind(2)) === 1 && (await remind(1.8)) === 0);
  check("a reunião foi mesmo criada", meeting.ok);

  title("8. João remarca e depois cancela");
  const newTime = (await week()).filter((s) => s.start > later.start)[1]!;
  const moved = await booking.reschedule(joao.id, later.start, newTime.start);
  console.log(`   Novo horário: ${when(newTime.start)}`);
  check("a mesma reunião muda de horário, com o mesmo link", moved.ok && meeting.ok && moved.appointment.meetUrl === meeting.appointment.meetUrl);
  const afterMove = await week();
  check("o horário antigo volta para a lista, e o novo sai", has(afterMove, later.start) && !has(afterMove, newTime.start));
  check("a Maria não consegue cancelar a reunião do João", !(await booking.cancel(maria.id, newTime.start)).ok);
  check("o João consegue, e o horário volta para a lista", (await booking.cancel(joao.id, newTime.start)).ok && has(await week(), newTime.start));
} finally {
  await bot.close();
}

console.log(failures.length === 0 ? "\nTudo certo." : `\n${failures.length} verificação(ões) falharam.`);
process.exitCode = failures.length === 0 ? 0 : 1;
