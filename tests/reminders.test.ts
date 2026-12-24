import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { Appointment } from "../src/generated/prisma/client.js";
import { CLIENT, createHarness, upsert, type Harness } from "./helpers.js";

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
