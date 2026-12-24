import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { DateTime } from "luxon";
import type { Appointment } from "../src/generated/prisma/client.js";
import { CLIENT, createHarness, type Harness } from "./helpers.js";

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
  // De manhã, para a mensagem cair no horário em que o bot pode mandar avisos.
  const slots = await bot.booking.available(new Date(Date.now() + 25 * HOUR), new Date(Date.now() + 9 * 24 * HOUR));
  meeting = await book(contact.id, slots.find((s) => hour(s.start) === 9)!.start);
});
after(() => bot.close());

const hour = (date: Date) => DateTime.fromJSDate(date, { zone: "America/Recife" }).hour;
async function book(contactId: string, start: Date): Promise<Appointment> {
  const result = await bot.booking.book({ contactId, name: "Maria Silva", email: "maria@example.com", subject: "Consulta", start });
  assert.ok(result.ok);
  return result.appointment;
}
/** Roda o job `hours` horas depois do fim da reunião. */
const run = (hours: number) => bot.followUp!.run(new Date(meeting.endsAt.getTime() + hours * HOUR));

test("uma mensagem só, 1 hora depois do fim", async () => {
  assert.equal(await run(-2), 0);
  assert.equal(await run(0.9), 0);
  assert.equal(await run(1), 1);
  assert.equal(await run(2), 0);
  assert.match(bot.evolution.sent[0]!.text, /^Olá, Maria! Ficou alguma dúvida[^]*Consulta[^]*marcar a próxima/);
});

test("não sai de noite nem um dia depois", async () => {
  assert.equal(await run(12), 0);
  assert.equal(await run(25), 0);
});

test("quem já tem a próxima reunião não é incomodado, nem depois", async () => {
  const next = await book(meeting.contactId, (await bot.booking.available(new Date(meeting.endsAt.getTime() + 24 * HOUR), new Date(meeting.endsAt.getTime() + 6 * 24 * HOUR)))[0]!.start);
  assert.equal(await run(1), 0);
  await bot.booking.cancel(meeting.contactId, next.startsAt);
  assert.equal(await run(2), 0);
});

test("espera se uma pessoa está na conversa", async () => {
  const pausedUntil = new Date(meeting.endsAt.getTime() + 2 * HOUR);
  await bot.db.contact.updateMany({ data: { pausedUntil, pauseReason: "HUMAN_REPLIED" } });
  assert.equal(await run(1), 0);
  assert.equal(await run(2.1), 1);
});

test("não fala de reunião apagada, e a adiada ganha a mensagem no dia novo", async () => {
  const moved = new Date(meeting.startsAt.getTime() + 24 * HOUR);
  await run(1);
  bot.google.move(meeting.googleEventId, moved, new Date(moved.getTime() + 45 * 60_000));
  await bot.booking.syncUpcoming();
  assert.equal(await run(3), 0);
  assert.equal(await run(25), 1);
  bot.google.move(meeting.googleEventId, meeting.startsAt, meeting.endsAt);
  await bot.booking.syncUpcoming();
  bot.google.cancel(meeting.googleEventId);
  assert.equal(await run(1), 0);
});

test("se o envio falhar, tenta na rodada seguinte", async () => {
  bot.evolution.failures = 1;
  assert.equal(await run(1), 0);
  assert.equal(await run(1.2), 1);
});
