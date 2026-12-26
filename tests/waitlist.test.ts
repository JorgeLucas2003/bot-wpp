import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { DateTime } from "luxon";
import { lastResult, say, use } from "../simulator/fake-gemini.js";
import { eraseClient } from "../src/modules/privacy/erase.js";
import { CLIENT, createHarness, settle, upsert, type Harness } from "./helpers.js";

const HOUR = 3_600_000;
const ZONE = "America/Recife";
const [ANA, BIA] = ["5581977770001", "5581977770002"];

let bot: Harness;
/** Um dia cheio: cada horário dele tem uma reunião. */
let starts: Date[];
let owner: string;
before(async () => {
  bot = await createHarness({ MAX_MEETINGS_PER_CLIENT: "50" }, { ai: "fake" });
});
beforeEach(async () => {
  bot.google.events.clear();
  bot.evolution.sent.length = 0;
  bot.evolution.failures = 0;
  bot.gemini.requests.length = 0;
  bot.gemini.brain = () => say("ok");
  await bot.db.appointment.deleteMany();
  await bot.db.contact.deleteMany();
  owner = (await bot.db.contact.create({ data: { phone: "5581900000055", name: "Dono" } })).id;
  let day = DateTime.now().setZone(ZONE).startOf("day").plus({ days: 3 });
  while (day.weekday > 5) day = day.plus({ days: 1 });
  starts = bot.booking.gridStarts(day.toJSDate(), day.endOf("day").toJSDate());
  // Um compromisso só cobre o dia; os horários testados viram reuniões à parte.
  for (const start of starts.slice(0, 3)) await book(owner, start);
  const rest = starts.slice(3);
  bot.google.addEvent("Ocupado", rest[0]!, new Date(rest.at(-1)!.getTime() + HOUR));
});
after(() => bot.close());

async function book(contactId: string, start: Date) {
  const result = await bot.booking.book({ contactId, name: "Dono Silva", email: "d@example.com", subject: "Consulta", start });
  assert.ok(result.ok);
  return result.appointment;
}
const person = async (phone: string, name: string) => (await bot.db.contact.create({ data: { phone, name } })).id;
const local = (date: Date) => DateTime.fromJSDate(date, { zone: ZONE }).toFormat("yyyy-MM-dd'T'HH:mm");
/** Meio-dia de hoje, mais `hours`: dentro do horário em que o bot pode mandar avisos. */
const noon = (hours = 0) => DateTime.now().setZone(ZONE).startOf("day").plus({ hours: 12 + hours }).toJSDate();
const run = (hours = 0) => bot.waitlist!.run(noon(hours));
const sentTo = (phone: string) => bot.evolution.sent.filter((m) => m.number === phone).map((m) => m.text);
async function send(text: string): Promise<string[]> {
  const from = bot.evolution.sent.length;
  await bot.post(upsert({ text }));
  await bot.conversation.idle();
  return bot.evolution.sent.slice(from).filter((m) => m.number === CLIENT).map((m) => m.text);
}

test("só entra na fila por um horário que existe e está cheio", async () => {
  const ana = await person(ANA, "Ana Souza");
  const [first, second, third] = starts as [Date, Date, Date];
  assert.deepEqual(await bot.waitlist!.join(ana, first, first), { ok: true });
  assert.deepEqual(await bot.waitlist!.join(ana, first, first), { ok: true }); // repetido: não duplica
  assert.equal((await bot.waitlist!.active(ana)).length, 1);

  const reason = async (from: Date, to: Date) => {
    const result = await bot.waitlist!.join(ana, from, to);
    return result.ok ? "ok" : result.reason;
  };
  assert.equal(await reason(new Date(first.getTime() + 60_000), new Date(first.getTime() + 60_000)), "sem_atendimento_no_periodo");
  assert.equal(await reason(first, new Date(first.getTime() + 40 * 24 * HOUR)), "periodo_longo");
  await bot.booking.cancel(owner, second);
  assert.deepEqual(await bot.waitlist!.join(ana, first, third), { ok: false, reason: "ha_horario_livre", free: [second] });
  assert.equal(await reason(third, third), "ok");
  assert.equal(await reason(starts[3]!, starts[3]!), "ok");
  assert.equal(await reason(starts[4]!, starts[4]!), "limite_da_fila");
});

test("quando vaga, avisa uma vez, por ordem de chegada, e passa ao próximo depois de 1 hora", async () => {
  const [slot] = starts as [Date];
  const ana = await person(ANA, "Ana Souza");
  const bia = await person(BIA, "Bia");
  await bot.waitlist!.join(ana, slot, slot);
  await bot.waitlist!.join(bia, slot, slot);
  assert.equal(await run(), 0);

  await bot.booking.cancel(owner, slot);
  assert.equal(await run(), 1);
  assert.match(sentTo(ANA)[0]!, /^Olá, Ana! Vagou[^]*📅 \*.*\*[^]*não está reservado/);
  assert.equal(await run(0.5), 0);
  assert.equal(await run(1.1), 1);
  assert.equal(sentTo(BIA).length, 1);
  assert.equal(await run(3), 0);
  assert.equal(sentTo(ANA).length, 1);
  assert.equal((await bot.waitlist!.recentOffer(ana))?.getTime(), slot.getTime());
});

test("vale também o que a equipe apaga na agenda, e dois horários vão para duas pessoas", async () => {
  const [first, second] = starts as [Date, Date];
  const ana = await person(ANA, "Ana");
  const bia = await person(BIA, "Bia");
  await bot.waitlist!.join(ana, first, second);
  await bot.waitlist!.join(bia, first, second);
  for (const m of await bot.db.appointment.findMany({ where: { startsAt: { in: [first, second] } } })) bot.google.cancel(m.googleEventId);
  assert.equal(await run(), 2);
  assert.notEqual(sentTo(ANA)[0]!.split("\n")[1], sentTo(BIA)[0]!.split("\n")[1]);
});

test("não avisa de noite, nem quem está com uma pessoa da equipe, nem quem já marcou no período", async () => {
  const [first, second] = starts as [Date, Date];
  const ana = await person(ANA, "Ana");
  const bia = await person(BIA, "Bia");
  await bot.waitlist!.join(ana, first, first);
  await bot.waitlist!.join(bia, first, second);
  await bot.booking.cancel(owner, first);
  await bot.booking.cancel(owner, second);
  await book(bia, second);
  await bot.db.contact.update({ where: { id: ana }, data: { pausedUntil: new Date(Date.now() + 48 * HOUR), pauseReason: "HUMAN_REPLIED" } });
  assert.equal(await run(10), 0);
  assert.equal(await run(-5), 0);
  assert.equal(await run(), 0);
  assert.equal((await bot.waitlist!.active(bia)).length, 0);
  await bot.db.contact.update({ where: { id: ana }, data: { pausedUntil: null } });
  assert.equal(await run(), 1);
});

test("se o envio falhar, avisa na rodada seguinte", async () => {
  const [slot] = starts as [Date];
  await bot.waitlist!.join(await person(ANA, "Ana"), slot, slot);
  await bot.booking.cancel(owner, slot);
  bot.evolution.failures = 1;
  assert.equal(await run(), 0);
  assert.equal(await run(0.2), 1);
});

test("pedido vencido sai do banco, e apagar o cliente leva a fila junto", async () => {
  const ana = await person(ANA, "Ana");
  await bot.db.waitlistEntry.create({ data: { contactId: ana, startsFrom: new Date(0), startsTo: new Date(1) } });
  await run();
  assert.equal(await bot.db.waitlistEntry.count(), 0);
  await bot.waitlist!.join(ana, starts[0]!, starts[0]!);
  await eraseClient(bot.db, ana);
  assert.equal(await bot.db.waitlistEntry.count(), 0);
});

test("pela conversa: a IA vê que está cheio, põe na fila, e depois do aviso marca com o sim", async () => {
  const slot = starts[0]!;
  const day = local(slot).slice(0, 10);
  const consult = () => use("consultar_agenda", { data_inicio: day, data_fim: day, horario_pedido: local(slot) });
  let result: any;
  bot.gemini.brain = (r) => {
    if (!lastResult(r)) return consult();
    result = lastResult(r)!.response;
    return say("Está cheio. Quer que eu avise se vagar?");
  };
  await send("quero o primeiro horário, sobre imposto");
  assert.match(result.fila_de_espera, /entrar_na_fila/);

  bot.gemini.brain = (r) => (lastResult(r) ? say("Você está na fila.") : use("entrar_na_fila", { data_inicio: local(slot), data_fim: local(slot) }));
  assert.deepEqual(await send("quero sim"), ["Você está na fila."]);
  bot.gemini.brain = () => say("ok");
  await send("obrigada");
  assert.ok(bot.gemini.requests.at(-1)!.system.includes(`na fila de espera por um horário de ${local(slot)}`));

  await bot.booking.cancel(owner, slot);
  assert.equal(await run(), 1);
  await settle();
  bot.gemini.requests.length = 0;
  const args = { nome: "Maria Silva", email: "maria@example.com", data_hora_inicio: local(slot), assunto: "Consulta", trecho_do_assunto: "imposto" };
  bot.gemini.brain = (r) => (lastResult(r)?.name === "consultar_agenda" ? use("agendar_reuniao", args) : consult());
  assert.match((await send("quero!"))[0]!, /me diga o que corrigir\.$/);
  assert.ok(bot.gemini.requests[0]!.system.includes(`O sistema avisou que vagou`));
  bot.gemini.brain = () => use("agendar_reuniao", args);
  assert.match((await send("sim"))[0]!, /^Reunião marcada!/);

  bot.gemini.brain = (r) => (lastResult(r) ? say(JSON.stringify(lastResult(r)!.response)) : use("sair_da_fila", {}));
  assert.match((await send("me tira da fila"))[0]!, /nao_estava_na_fila/);
});

test("um sim ao aviso da fila não confirma uma pergunta antiga", async () => {
  const slot = starts[0]!;
  await bot.booking.cancel(owner, starts[1]!);
  const day = local(slot).slice(0, 10);
  const old = { nome: "Maria Silva", email: "maria@example.com", data_hora_inicio: local(starts[1]!), assunto: "Consulta", trecho_do_assunto: "imposto" };
  bot.gemini.brain = (r) => (lastResult(r) ? use("agendar_reuniao", old) : use("consultar_agenda", { data_inicio: day, data_fim: day }));
  assert.match((await send("quero marcar, é sobre imposto"))[0]!, /me diga o que corrigir\.$/);
  const { id } = await bot.db.contact.findUniqueOrThrow({ where: { phone: CLIENT } });
  await bot.waitlist!.join(id, slot, slot);
  await bot.booking.cancel(owner, slot);
  assert.equal(await run(), 1);
  await settle();
  bot.gemini.brain = () => use("agendar_reuniao", old);
  assert.match((await send("sim"))[0]!, /me diga o que corrigir\.$/);
  assert.equal(await bot.db.appointment.count({ where: { contactId: id } }), 0);
});
