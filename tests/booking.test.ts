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

test("cada cliente tem um limite de reuniões futuras, e as canceladas não contam", async () => {
  const slots = await free();
  const first = await booked(maria, slots[0]!.start);
  await booked(maria, slots[1]!.start);
  assert.deepEqual(await book(maria, slots[2]!.start), { ok: false, reason: "limite_de_reunioes" });
  await booked(joao, slots[2]!.start);

  bot.google.cancel(first.googleEventId);
  await bot.booking.syncUpcoming(maria);
  await booked(maria, slots[3]!.start);
});

test("respeita a antecedência mínima ao oferecer e ao marcar", async () => {
  const start = slot.start;
  bot.env.MIN_NOTICE_HOURS = (start.getTime() - Date.now()) / 3_600_000 + 0.1;
  try {
    assert.ok((await free()).every((s) => s.start > start));
    assert.deepEqual(await book(maria, start), { ok: false, reason: "pouca_antecedencia" });
  } finally {
    bot.env.MIN_NOTICE_HOURS = 2;
  }
});

test("evento transformado em dia inteiro fica na data certa", async () => {
  const appointment = await booked();
  const event = bot.google.events.get(appointment.googleEventId)! as any;
  event.start = event.end = { date: "2027-03-10" };
  assert.equal((await bot.booking.sync(appointment)).startsAt.toISOString(), "2027-03-10T03:00:00.000Z");
});

test("se o Google não responder, a reunião fica como estava", async () => {
  const appointment = await booked();
  bot.google.unavailable = true;
  try {
    await bot.booking.syncUpcoming();
  } finally {
    bot.google.unavailable = false;
  }
  assert.equal((await bot.db.appointment.findUnique({ where: { id: appointment.id } }))!.status, "CONFIRMED");
});

const stored = (id: string) => bot.db.appointment.findUniqueOrThrow({ where: { id } });
const move = (to: Date, from = slot.start, contactId = maria) => bot.booking.reschedule(contactId, from, to);

test("remarca: muda o mesmo evento, mantém o Meet e devolve o horário antigo", async () => {
  const first = await booked();
  const next = (await free())[3]!;
  const result = await move(next.start);
  assert.ok(result.ok);
  assert.equal(result.appointment.id, first.id);
  assert.equal(result.appointment.meetUrl, first.meetUrl);
  const [event, ...others] = bot.google.active();
  assert.equal(others.length, 0);
  assert.equal(new Date(event!.start.dateTime).getTime(), next.start.getTime());
  assert.equal(new Date(event!.end.dateTime).getTime(), next.end.getTime());
  assert.ok(await isFree(slot));
  assert.equal((await booked(joao)).startsAt.getTime(), slot.start.getTime());
});

test("remarcar recusa horário ocupado, fora da grade, em cima da hora e reunião de outro cliente", async () => {
  const slots = await free();
  await booked();
  await booked(joao, slots[1]!.start);
  bot.google.addEvent("Dentista", slots[2]!.start, slots[2]!.end);
  assert.deepEqual(await move(slots[1]!.start), { ok: false, reason: "horario_ocupado" });
  assert.deepEqual(await move(slots[2]!.start), { ok: false, reason: "horario_ocupado" });
  assert.deepEqual(await move(new Date(slots[3]!.start.getTime() + 60_000)), { ok: false, reason: "fora_do_horario_de_atendimento" });
  assert.deepEqual(await move(new Date("2026-01-05T09:00:00-03:00")), { ok: false, reason: "horario_passado" });
  assert.deepEqual(await move(slots[4]!.start, slots[1]!.start, maria), { ok: false, reason: "reuniao_nao_encontrada" });
  bot.env.MIN_NOTICE_HOURS = (slots[3]!.start.getTime() - Date.now()) / 3_600_000 + 0.1;
  try {
    assert.deepEqual(await move(slots[3]!.start), { ok: false, reason: "pouca_antecedencia" });
  } finally {
    bot.env.MIN_NOTICE_HOURS = 2;
  }
  assert.ok((await bot.booking.findUpcoming(maria, slot.start))!);
});

test("quem está no limite de reuniões ainda pode remarcar", async () => {
  const slots = await free();
  await booked(maria, slots[0]!.start);
  await booked(maria, slots[1]!.start);
  assert.ok((await move(slots[4]!.start)).ok);
});

test("remarcar e marcar o mesmo horário ao mesmo tempo: só um consegue", async () => {
  await booked();
  const target = (await free())[2]!;
  const results = await Promise.all([move(target.start), book(joao, target.start)]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  const starts = bot.google.active().map((e) => e.start.dateTime);
  assert.equal(new Set(starts).size, starts.length);
});

test("uma conferência com o Google no meio da remarcação não a desfaz", async () => {
  const first = await booked();
  const next = (await free())[3]!;
  const [result] = await Promise.all([move(next.start), ...Array.from({ length: 10 }, () => bot.booking.syncUpcoming())]);
  assert.ok(result.ok);
  const { startsAt, slotKey } = await stored(first.id);
  assert.deepEqual([startsAt, slotKey], [next.start, next.start.toISOString()]);
});

test("se o Google falhar ao remarcar, a reunião continua onde estava e o novo horário fica livre", async () => {
  const first = await booked();
  const next = (await free())[3]!;
  bot.google.failNextChange = "before";
  await assert.rejects(move(next.start));
  const { startsAt, slotKey, status } = await stored(first.id);
  assert.deepEqual([startsAt, slotKey, status], [slot.start, slot.start.toISOString(), "CONFIRMED"]);
  assert.equal((await booked(joao, next.start)).contactId, joao);
});

test("se a mudança valeu mas a resposta se perdeu, a reunião fica no novo horário", async () => {
  await booked();
  const next = (await free())[3]!;
  bot.google.failNextChange = "after";
  const result = await move(next.start);
  assert.ok(result.ok);
  assert.equal(result.appointment.startsAt.getTime(), next.start.getTime());
});

test("se o bot cair no meio da remarcação, o horário guardado é devolvido", async () => {
  const first = await booked();
  const next = (await free())[3]!;
  await bot.db.appointment.update({ where: { id: first.id }, data: { slotKey: next.start.toISOString() } });
  await bot.booking.syncUpcoming();
  assert.equal((await stored(first.id)).slotKey, slot.start.toISOString());
});

test("remarcar recomeça os lembretes, menos os que já venceram", async () => {
  const slots = await bot.booking.available(new Date(), new Date(Date.now() + 14 * DAY));
  const far = slots.filter((s) => s.start.getTime() > Date.now() + 2 * DAY);
  const near = slots.find((s) => s.start.getTime() < Date.now() + DAY);
  const first = await booked(maria, far[0]!.start);
  await bot.db.appointment.update({ where: { id: first.id }, data: { reminder24hSentAt: new Date(), reminder2hSentAt: new Date() } });
  await move(far[5]!.start, far[0]!.start);
  const later = await stored(first.id);
  assert.deepEqual([later.reminder24hSentAt, later.reminder2hSentAt], [null, null]);
  // Na véspera de folga não há horário em menos de 24 horas para testar.
  if (!near) return;
  await move(near.start, far[5]!.start);
  const soon = await stored(first.id);
  assert.ok(soon.reminder24hSentAt);
  assert.equal(soon.reminder2hSentAt, null);
});

test("cancela no Google e no banco, e só a reunião do próprio cliente", async () => {
  const first = await booked();
  assert.deepEqual(await bot.booking.cancel(joao, slot.start), { ok: false, reason: "reuniao_nao_encontrada" });
  assert.equal(bot.google.active().length, 1);
  assert.deepEqual(await bot.booking.cancel(maria, slot.start), { ok: true });
  assert.equal(bot.google.active().length, 0);
  assert.equal((await stored(first.id)).status, "CANCELLED");
  assert.ok(await isFree(slot));
  assert.deepEqual(await bot.booking.cancel(maria, slot.start), { ok: false, reason: "reuniao_nao_encontrada" });
});

test("se o Google falhar ao cancelar, a reunião continua; se só a resposta se perdeu, vale", async () => {
  const first = await booked();
  bot.google.failNextChange = "before";
  await assert.rejects(bot.booking.cancel(maria, slot.start));
  assert.equal((await stored(first.id)).status, "CONFIRMED");
  bot.google.failNextChange = "after";
  assert.deepEqual(await bot.booking.cancel(maria, slot.start), { ok: true });
  assert.equal((await stored(first.id)).status, "CANCELLED");
});

test("se a equipe mudou a reunião enquanto o cliente decidia, nada muda", async () => {
  const first = await booked();
  const slots = await free();
  bot.google.move(first.googleEventId, slots[2]!.start, slots[2]!.end);
  assert.deepEqual(await bot.booking.cancel(maria, slot.start), { ok: false, reason: "reuniao_nao_encontrada" });
  assert.equal(bot.google.active().length, 1);
});

/** Muda a regra para que faltem `minutes` minutos além (ou aquém, se negativo) do prazo. */
async function withDeadline(startsAt: Date, minutes: number, run: () => Promise<void>) {
  bot.env.CHANGE_NOTICE_MINUTES = (startsAt.getTime() - Date.now()) / 60_000 - minutes;
  try {
    await run();
  } finally {
    bot.env.CHANGE_NOTICE_MINUTES = 30;
  }
}

test("depois do prazo, o cliente não cancela nem remarca sozinho", async () => {
  assert.equal(bot.env.CHANGE_NOTICE_MINUTES, 30);
  await booked();
  const next = (await free())[3]!;
  await withDeadline(slot.start, -1, async () => {
    assert.deepEqual(await bot.booking.cancel(maria, slot.start), { ok: false, reason: "prazo_encerrado" });
    assert.deepEqual(await move(next.start), { ok: false, reason: "prazo_encerrado" });
  });
  assert.equal(new Date(bot.google.active()[0]!.start.dateTime).getTime(), slot.start.getTime());
  await withDeadline(slot.start, 1, async () => assert.deepEqual(await bot.booking.cancel(maria, slot.start), { ok: true }));
});
