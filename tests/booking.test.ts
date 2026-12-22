import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { Interval } from "../src/modules/calendar/slots.js";
import { createHarness, type Harness } from "./helpers.js";

const DAY = 86_400_000;
let bot: Harness;
let slot: Interval;
let maria: string;
let joao: string;

before(async () => {
  bot = await createHarness();
  maria = (await bot.db.contact.create({ data: { phone: "5581911111111" } })).id;
  joao = (await bot.db.contact.create({ data: { phone: "5581922222222" } })).id;
});
beforeEach(async () => {
  bot.google.events.clear();
  await bot.db.appointment.deleteMany();
  slot = (await free())[0]!;
});
after(() => bot.close());

const free = () => bot.booking.available(new Date(), new Date(Date.now() + 7 * DAY));
const book = (contactId = maria, start = slot.start) =>
  bot.booking.book({ contactId, name: "Maria", email: "maria@example.com", subject: "Consulta", start });
const isFree = async (s: Interval) => (await free()).some((f) => f.start.getTime() === s.start.getTime());

async function booked(contactId = maria, start = slot.start) {
  const result = await book(contactId, start);
  assert.ok(result.ok, JSON.stringify(result));
  return result.appointment;
}

test("agenda, cria o Meet, convida o cliente e tira o horário da lista", async () => {
  const appointment = await booked();
  assert.equal(appointment.status, "CONFIRMED");
  assert.match(appointment.meetUrl!, /^https:\/\/meet\.google\.com\//);
  const [event] = bot.google.active();
  assert.equal(event!.attendees![0]!.email, "maria@example.com");
  assert.equal(new Date(event!.start.dateTime).getTime(), slot.start.getTime());
  assert.equal(await isFree(slot), false);
});

test("dois clientes ao mesmo tempo: só um consegue", async () => {
  const results = await Promise.all([book(maria), book(joao)]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(bot.google.active().length, 1);
});

test("recusa horário ocupado por um compromisso criado à mão", async () => {
  bot.google.addEvent("Dentista", slot.start, new Date(slot.start.getTime() + 600_000));
  assert.deepEqual(await book(), { ok: false, reason: "horario_ocupado" });
});

test("recusa horário fora da grade e horário passado", async () => {
  const offGrid = new Date(slot.start.getTime() + 60_000);
  assert.deepEqual(await book(maria, offGrid), { ok: false, reason: "fora_do_horario_de_atendimento" });
  const past = new Date("2026-01-05T09:00:00-03:00");
  assert.deepEqual(await book(maria, past), { ok: false, reason: "horario_passado" });
});

test("repetir o mesmo pedido não cria outra reunião", async () => {
  const first = await booked();
  assert.equal((await booked()).id, first.id);
  assert.equal(bot.google.active().length, 1);
});

test("se alguém apagar o evento no Google, o horário volta a ficar disponível", async () => {
  const first = await booked();
  bot.google.cancel(first.googleEventId);
  assert.ok(await isFree(slot));
  assert.equal((await booked(joao)).contactId, joao);
  assert.equal((await bot.db.appointment.findUnique({ where: { id: first.id } }))!.status, "CANCELLED");
});

test("se alguém mudar o evento de horário, a reunião acompanha e os lembretes recomeçam", async () => {
  const first = await booked();
  await bot.db.appointment.update({ where: { id: first.id }, data: { reminder24hSentAt: new Date() } });
  const next = (await free())[3]!;
  bot.google.move(first.googleEventId, next.start, next.end);
  const synced = await bot.booking.sync((await bot.db.appointment.findUnique({ where: { id: first.id } }))!);
  assert.equal(synced.startsAt.getTime(), next.start.getTime());
  assert.equal(synced.reminder24hSentAt, null);
  assert.equal((await booked(joao)).startsAt.getTime(), slot.start.getTime());
});

test("se o Google falhar ao criar, o horário não fica preso", async () => {
  bot.google.failNextCreate = "before";
  await assert.rejects(book());
  assert.ok(await isFree(slot));
  await booked();
});

test("se o evento foi criado mas a resposta se perdeu, a reunião vale", async () => {
  bot.google.failNextCreate = "after";
  assert.equal((await booked()).status, "CONFIRMED");
  assert.equal(bot.google.active().length, 1);
});

test("resolve reservas que ficaram pela metade quando o bot caiu", async () => {
  await bot.db.appointment.create({
    data: {
      contactId: maria,
      attendeeName: "Maria",
      attendeeEmail: "maria@example.com",
      subject: "Consulta",
      startsAt: slot.start,
      endsAt: slot.end,
      slotKey: slot.start.toISOString(),
      googleEventId: "a".repeat(32),
      createdAt: new Date(Date.now() - 10 * 60_000),
    },
  });
  await bot.booking.recoverPending();
  assert.equal(await bot.db.appointment.count({ where: { status: "PENDING" } }), 0);
  await booked(joao);
});

test("agenda inacessível dá erro, em vez de parecer toda livre", async () => {
  bot.google.calendarError = "notFound";
  try {
    await assert.rejects(free(), /Não consegui ler a agenda: notFound/);
  } finally {
    bot.google.calendarError = null;
  }
});
