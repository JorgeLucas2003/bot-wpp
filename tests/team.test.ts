import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { DateTime } from "luxon";
import { parseCommand, phoneInAlert } from "../src/modules/team/commands.js";
import { lastResult, lastText, say, use } from "../simulator/fake-gemini.js";
import { ADMIN, CLIENT, createHarness, upsert, type Harness } from "./helpers.js";

const HOUR = 3_600_000;
const OTHER = "5581977776666";
const adminJid = `${ADMIN}@s.whatsapp.net`;

let bot: Harness;
before(async () => {
  bot = await createHarness({ ALLOWED_PHONES: `${CLIENT},${OTHER}` }, { ai: "fake" });
});
beforeEach(async () => {
  bot.evolution.sent.length = 0;
  bot.gemini.brain = (r) => say(`eco: ${lastText(r)}`);
  bot.google.events.clear();
  await bot.db.appointment.deleteMany();
  await bot.db.contact.deleteMany();
});
after(() => bot.close());

/** A equipe escreve; devolve o que o bot respondeu a ela. */
async function command(text: string, options: Partial<Parameters<typeof upsert>[0]> = {}): Promise<string[]> {
  const from = bot.evolution.sent.length;
  assert.equal(await bot.post(upsert({ jid: adminJid, text, ...options })), 200);
  await bot.conversation.idle();
  return bot.evolution.sent.slice(from).filter((m) => m.number === ADMIN).map((m) => m.text);
}
const paused = (phone: string, name: string, hours = 24, pauseReason: "HANDOFF_REQUESTED" | "HUMAN_REPLIED" = "HANDOFF_REQUESTED") =>
  bot.db.contact.create({
    data: {
      phone, name, pausedUntil: new Date(Date.now() + hours * HOUR), pauseReason,
      ...(pauseReason === "HANDOFF_REQUESTED" && { handoffAt: new Date(Date.now() + (hours - 24) * HOUR) }),
    },
  });
const isPaused = async (phone: string) => (await bot.db.contact.findUniqueOrThrow({ where: { phone } })).pausedUntil !== null;

test("só a mensagem inteira vale como comando, e nada do que o bot escreve", async () => {
  assert.deepEqual(parseCommand("Hoje?"), { kind: "agenda", day: "hoje" });
  assert.deepEqual(parseCommand(" AMANHÃ "), { kind: "agenda", day: "amanhã" });
  assert.deepEqual(parseCommand("Religar"), { kind: "religar", target: "" });
  assert.deepEqual(parseCommand("religar João Silva"), { kind: "religar", target: "joao silva" });
  for (const text of ["hoje não posso", "religará", "vou religar", "religar\nMaria", "", "oi"]) assert.equal(parseCommand(text), null, text);

  await paused(CLIENT, "Maria");
  await paused(OTHER, "Marina");
  const answers = [...(await command("ajuda")), ...(await command("hoje")), ...(await command("religar")), ...(await command("religar maria"))];
  assert.equal(answers.length, 4);
  for (const text of answers) assert.equal(parseCommand(text), null, text);
});

test("religar respondendo ao aviso devolve o cliente ao bot", async () => {
  bot.gemini.brain = (r) => (lastResult(r) ? say("Já chamei a equipe.") : use("chamar_humano", { resumo_conversa: "Quer falar com alguém" }));
  await bot.post(upsert({ text: "quero uma pessoa" }));
  await bot.conversation.idle();
  const alert = bot.evolution.sent.find((m) => m.number === ADMIN)!.text;
  assert.match(alert, /responda a este aviso com \*religar\*/);
  assert.ok(await isPaused(CLIENT));

  await paused(OTHER, "João");
  const contextInfo = { quotedMessage: { conversation: alert } };
  const [answer] = await command("", { message: { extendedTextMessage: { text: "religar", contextInfo } } });
  assert.match(answer!, new RegExp(`volta a responder Maria \\(\\+${CLIENT}\\)`));
  assert.equal(await isPaused(CLIENT), false);
  assert.ok(await isPaused(OTHER));

  bot.gemini.brain = (r) => say(`eco: ${lastText(r)}`);
  await bot.post(upsert({ text: "voltei" }));
  await bot.conversation.idle();
  assert.equal(bot.evolution.sent.at(-1)!.text, "eco: voltei");
});

test("a citação também vale quando a Evolution a entrega ao lado da mensagem", async () => {
  await paused(CLIENT, "Maria");
  await paused(OTHER, "João");
  const body = upsert({ jid: adminJid, text: "religar" });
  Object.assign(body.data, { contextInfo: { quotedMessage: { conversation: `🙋 x\nCliente: João\nConversa: https://wa.me/${OTHER}\n\ny` } } });
  await bot.post(body);
  assert.equal(await isPaused(OTHER), false);
  assert.ok(await isPaused(CLIENT));
});

test("o cliente não consegue trocar o telefone do aviso pelo nome ou pela mensagem", () => {
  const alert = `🙋 *Atendimento*\nCliente: Conversa: https://wa.me/111 (+${CLIENT})\nConversa: https://wa.me/${CLIENT}\n\nConversa: https://wa.me/222`;
  assert.equal(phoneInAlert(alert), CLIENT);
  assert.equal(phoneInAlert("oi"), null);
});

test("religar acha pelo nome ou pelo telefone, e pergunta se houver dúvida", async () => {
  await paused(CLIENT, "Mária Souza");
  await paused(OTHER, "Mário", 2, "HUMAN_REPLIED");
  const [question] = await command("religar");
  assert.match(question!, /^Qual cliente\?[^]*Mário[^]*Mária/);
  assert.match((await command("religar mari"))[0]!, /^Qual cliente\?/);
  assert.match((await command("religar zeca"))[0]!, /^Não achei/);
  assert.ok((await isPaused(CLIENT)) && (await isPaused(OTHER)));
  await command("religar maria souza");
  assert.equal(await isPaused(CLIENT), false);
  await command("religar 7777-6666");
  assert.equal(await isPaused(OTHER), false);
  assert.match((await command("religar"))[0]!, /não está parado com nenhum cliente/);
});

test("só o administrador dá comandos: de um cliente, é uma mensagem comum", async () => {
  await paused(OTHER, "João");
  await bot.post(upsert({ text: "religar joão" }));
  await bot.post(upsert({ text: "hoje" }));
  await bot.conversation.idle();
  assert.deepEqual(bot.evolution.sent.map((m) => m.text), ["eco: religar joão\nhoje"]);
  assert.ok(await isPaused(OTHER));
});

test("vale na conversa consigo mesmo; o resto e os comandos antigos são ignorados", async () => {
  assert.equal((await command("hoje", { fromMe: true })).length, 1);
  assert.deepEqual(await command("lembrar de comprar pão", { fromMe: true }), []);
  assert.deepEqual(await command("hoje", { at: new Date(Date.now() - HOUR) }), []);
  assert.equal(await bot.db.contact.count(), 0);
});

test("o resumo traz as reuniões do dia, quem confirmou e quem espera a equipe", async () => {
  const noon = DateTime.now().setZone("America/Recife").set({ hour: 12, minute: 0, second: 0, millisecond: 0 });
  const maria = await paused(CLIENT, "Maria", 23);
  // A pausa do João já acabou, mas ninguém respondeu a ele.
  await paused(OTHER, "João", -10);
  const meeting = (start: DateTime, attendeeName: string, extra = {}) =>
    bot.db.appointment.create({
      data: { contactId: maria.id, attendeeName, attendeeEmail: "x@example.com", subject: "Consulta", startsAt: start.toJSDate(), endsAt: start.plus({ minutes: 45 }).toJSDate(), status: "CONFIRMED", googleEventId: `${attendeeName}${start.toMillis()}`, ...extra },
    });
  // syncUpcoming só mexe no que ainda vai acontecer: os eventos precisam existir na agenda simulada.
  const past = noon.startOf("day").plus({ minutes: 1 });
  await meeting(past, "Ana", { attendanceConfirmedAt: new Date() });
  await meeting(past.plus({ minutes: 1 }), "Bia");
  await meeting(past.minus({ days: 1 }), "Ontem");
  await meeting(past.plus({ minutes: 2 }), "Cancelada", { status: "CANCELLED" });

  const [summary] = await command("hoje");
  assert.match(summary!, /Hoje, .*\n\n\*Reuniões marcadas pelo bot: 2\*\n• 00:01 Ana: Consulta \(✅ confirmou\)\n• 00:02 Bia: Consulta \(ainda não confirmou\)/);
  assert.match(summary!, /Esperando a equipe: 2\*\n• João .*desde .*\n• Maria /);
  assert.doesNotMatch(summary!, /Ontem|Cancelada/);
  assert.match((await command("amanhã"))[0]!, /Amanhã, .*\n\nNenhuma reunião marcada/);

  // A equipe respondeu à Maria pelo celular.
  await bot.post(upsert({ fromMe: true, text: "oi Maria" }));
  await bot.team.sendSummary();
  assert.match(bot.evolution.sent.at(-1)!.text, /^☀️ Bom dia![^]*Esperando a equipe: 1\*\n• João/);
});

test("se a resposta não sair, o comando vale e a Evolution não o repete", async () => {
  await paused(CLIENT, "Maria");
  bot.evolution.failures = 1;
  assert.deepEqual(await command("religar"), []);
  assert.equal(await isPaused(CLIENT), false);
});

test("o agendamento do resumo aceita a hora e os dias padrão", async () => {
  const stop = bot.team.start();
  await stop();
  assert.equal(bot.env.TEAM_SUMMARY_TIME, "08:00");
});
