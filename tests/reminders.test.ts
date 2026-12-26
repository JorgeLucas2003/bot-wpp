import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { Appointment } from "../src/generated/prisma/client.js";
import { ABSENCE_REPLY } from "../src/modules/reminders/attendance.js";
import { ADMIN, CLIENT, createHarness, settle, upsert, type Harness } from "./helpers.js";

const HOUR = 3_600_000;
let bot: Harness;
let meeting: Appointment;

before(async () => {
  bot = await createHarness();
});
beforeEach(async () => {
  bot.google.events.clear();
  bot.evolution.sent.length = 0;
  await bot.db.appointment.deleteMany();
  await bot.db.contact.deleteMany();
  const contact = await bot.db.contact.create({ data: { phone: CLIENT } });
  const slots = await bot.booking.available(new Date(Date.now() + 25 * HOUR), new Date(Date.now() + 8 * 24 * HOUR));
  const result = await bot.booking.book({
    contactId: contact.id,
    name: "Maria Silva",
    email: "maria@example.com",
    subject: "Consulta",
    start: slots[0]!.start,
  });
  assert.ok(result.ok);
  meeting = result.appointment;
});
after(() => bot.close());

/** Roda o job como se faltassem `hours` horas para a reunião. */
const run = (hours: number, job = bot.reminders!) => job.run(new Date(meeting.startsAt.getTime() - hours * HOUR));
const stored = () => bot.db.appointment.findUniqueOrThrow({ where: { id: meeting.id } });

test("envia um lembrete 24 h antes e outro 2 h antes, uma vez cada", async () => {
  assert.equal(await run(24.5), 0);
  assert.equal(await run(24), 1);
  assert.equal(await run(23), 0);
  assert.equal(await run(2.1), 0);
  assert.equal(await run(2), 1);
  assert.equal(await run(1), 0);
  assert.equal(bot.evolution.sent.length, 2);
  const { number, text } = bot.evolution.sent[0]!;
  assert.equal(number, CLIENT);
  assert.match(text, /^Olá, Maria![^]*Consulta[^]*https:\/\/meet\.google\.com/);
});

test("não repete depois de reiniciar", async () => {
  await run(24);
  const next = await bot.restart();
  assert.equal(await run(23.9, next.reminders!), 0);
});

test("se ficou fora do ar, perto da reunião manda só o de 2 h", async () => {
  assert.equal(await run(1.5), 1);
  assert.equal(await run(1.4), 0);
});

test("quem marcou dentro do prazo não recebe aquele lembrete", async () => {
  await bot.db.appointment.update({
    where: { id: meeting.id },
    data: { createdAt: new Date(meeting.startsAt.getTime() - 5 * HOUR) },
  });
  assert.equal(await run(4.9), 0);
  assert.equal(await run(2), 1);
});

test("não lembra de reunião apagada na agenda", async () => {
  bot.google.cancel(meeting.googleEventId);
  assert.equal(await run(24), 0);
  assert.equal((await stored()).status, "CANCELLED");
});

test("reunião remarcada na agenda: espera o novo horário e lembra de novo", async () => {
  await run(24);
  const moved = new Date(meeting.startsAt.getTime() + 48 * HOUR);
  bot.google.move(meeting.googleEventId, moved, new Date(moved.getTime() + 45 * 60_000));
  assert.equal(await run(2), 0);
  assert.equal((await stored()).startsAt.getTime(), moved.getTime());
  assert.equal(await run(24 - 48), 1);
});

test("reunião distante antecipada na agenda também é lembrada", async () => {
  const later = new Date(meeting.startsAt.getTime() + 5 * 24 * HOUR);
  await bot.db.appointment.update({ where: { id: meeting.id }, data: { startsAt: later, slotKey: later.toISOString() } });
  assert.equal(await run(20), 1);
  assert.equal((await stored()).startsAt.getTime(), meeting.startsAt.getTime());
});

test("reunião adiada depois do último lembrete ganha lembretes novos", async () => {
  await run(2);
  const moved = new Date(meeting.startsAt.getTime() + 48 * HOUR);
  bot.google.move(meeting.googleEventId, moved, new Date(moved.getTime() + 45 * 60_000));
  assert.equal(await run(1.5), 0);
  assert.equal(await run(24 - 48), 1);
  assert.equal(await run(2 - 48), 1);
});

test("se o envio falhar, tenta na rodada seguinte", async () => {
  bot.evolution.failures = 1;
  assert.equal(await run(24), 0);
  assert.equal(await run(23.9), 1);
});

test("duas rodadas ao mesmo tempo não duplicam", async () => {
  const other = (await bot.restart()).reminders!;
  const counts = await Promise.all([run(24), run(24, other)]);
  assert.equal(counts[0]! + counts[1]!, 1);
});

test("o lembrete entra no histórico e sai mesmo com a IA pausada", async () => {
  await bot.db.contact.updateMany({ data: { pausedUntil: new Date(Date.now() + 100 * 24 * HOUR) } });
  assert.equal(await run(24), 1);
  await bot.post(upsert({ id: bot.evolution.sent[0]!.id, fromMe: true }));
  const messages = await bot.db.message.findMany();
  assert.deepEqual(messages.map((m) => m.role), ["BOT"]);
});

test("respeita ALLOWED_PHONES", async () => {
  bot.env.ALLOWED_PHONES = ["5511900000000"];
  try {
    assert.equal(await run(24), 0);
  } finally {
    bot.env.ALLOWED_PHONES = "*";
  }
  assert.equal(await run(24), 1);
});

/** O cliente escreve; devolve o que o bot respondeu a ele. */
async function answer(text: string): Promise<string[]> {
  const from = bot.evolution.sent.length;
  await settle(); // o lembrete precisa ter sido gravado antes da resposta
  await bot.post(upsert({ text }));
  await bot.conversation.idle();
  return bot.evolution.sent.slice(from).filter((m) => m.number === CLIENT).map((m) => m.text);
}
const alerts = () => bot.evolution.sent.filter((m) => m.number === ADMIN).map((m) => m.text);
const event = () => bot.google.events.get(meeting.googleEventId) as { colorId?: string | null };

test("o cliente confirma a presença respondendo sim ao lembrete", async () => {
  await run(24);
  assert.match(bot.evolution.sent[0]!.text, /Você confirma a presença\?/);
  const [reply] = await answer("sim, confirmo");
  assert.match(reply!, /^Presença confirmada![^]*meet\.google\.com/);
  assert.ok((await stored()).attendanceConfirmedAt);
  assert.equal(event().colorId, "10");
  assert.equal(alerts().length, 1);
  assert.match(alerts()[0]!, /confirmou a presença[^]*Consulta/);

  // O lembrete de 2 h não pergunta de novo.
  await run(2);
  assert.doesNotMatch(bot.evolution.sent.at(-1)!.text, /confirma a presença/);
  assert.match(bot.evolution.sent.at(-1)!.text, /remarcar ou cancelar/);
});

test("o lembrete diz hoje ou amanhã, com a data completa", async () => {
  await run(24);
  assert.match(bot.evolution.sent[0]!.text, /sua reunião é \*amanhã\*\.\n📅 \*\p{L}+-feira, \d\d\/\d\d, \d\d:\d\d\*/u);
  await run(2);
  assert.match(bot.evolution.sent.at(-1)!.text, /sua reunião é \*hoje\*/);
});

test("quem responde não ao lembrete pode remarcar ou cancelar, a não ser com o bot pausado", async () => {
  await run(24);
  assert.deepEqual(await answer("Não"), [ABSENCE_REPLY]);
  assert.equal((await stored()).status, "CONFIRMED");
  await bot.db.contact.updateMany({ data: { pausedUntil: new Date(Date.now() + 24 * HOUR), pauseReason: "HANDOFF_REQUESTED" } });
  await run(2);
  assert.deepEqual(await answer("não"), []);
});

test("quem não respondeu é perguntado de novo no lembrete de 2 horas", async () => {
  await run(24);
  await run(2);
  assert.match(bot.evolution.sent.at(-1)!.text, /Você confirma a presença\?/);
  await answer("👍");
  assert.ok((await stored()).attendanceConfirmedAt);
});

test("só um sim claro, dado ao lembrete, confirma a presença", async () => {
  await answer("sim");
  await run(24);
  for (const text of ["não", "quanto custa?", "sim"]) await answer(text); // o último responde a outra mensagem do bot
  assert.equal((await stored()).attendanceConfirmedAt, null);
  assert.equal(alerts().length, 0);
});

test("o sim ao lembrete vale com o bot pausado, mas não se a equipe estiver na conversa", async () => {
  await bot.db.contact.updateMany({ data: { pausedUntil: new Date(Date.now() + 24 * HOUR), pauseReason: "HANDOFF_REQUESTED" } });
  await run(24);
  await settle();
  await bot.post(upsert({ fromMe: true, text: "posso te ligar?" }));
  assert.deepEqual(await answer("sim"), []);
  assert.equal((await stored()).attendanceConfirmedAt, null);
  await run(2);
  assert.match((await answer("sim"))[0]!, /^Presença confirmada!/);
});

test("se a reunião muda de horário, a presença precisa ser confirmada de novo", async () => {
  await run(24);
  await answer("sim");
  const moved = new Date(meeting.startsAt.getTime() + 48 * HOUR);
  bot.google.move(meeting.googleEventId, moved, new Date(moved.getTime() + 45 * 60_000));
  await bot.booking.syncUpcoming();
  assert.equal((await stored()).attendanceConfirmedAt, null);
  assert.equal(event().colorId, null);
  assert.equal(await run(24 - 48), 1);
  assert.match(bot.evolution.sent.at(-1)!.text, /Você confirma a presença\?/);
});

test("um sim a um lembrete de horário que já mudou não confirma nada", async () => {
  await run(24);
  await settle();
  const moved = new Date(meeting.startsAt.getTime() + 48 * HOUR);
  bot.google.move(meeting.googleEventId, moved, new Date(moved.getTime() + 45 * 60_000));
  await answer("sim");
  assert.equal((await stored()).attendanceConfirmedAt, null);
});

test("se a agenda ou o aviso falharem, a presença fica registrada mesmo assim", async () => {
  await run(24);
  await settle();
  bot.google.failNextChange = "before";
  bot.evolution.failures = 1;
  assert.match((await answer("sim"))[0]!, /^Presença confirmada!/);
  assert.ok((await stored()).attendanceConfirmedAt);
});
