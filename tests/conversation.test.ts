import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { CLIENT, createHarness, settle, until, upsert, type Harness } from "./helpers.js";

const HOUR = 3_600_000;
let bot: Harness;

beforeEach(async () => {
  bot = await createHarness();
});
afterEach(() => bot.close());

const contact = () => bot.db.contact.findUniqueOrThrow({ where: { phone: CLIENT } });

test("recusa webhook sem o segredo certo", async () => {
  assert.equal(await bot.post(upsert({}), "errado"), 401);
  assert.equal(await bot.db.message.count(), 0);
});

test("junta mensagens picadas em uma resposta só", async () => {
  await bot.post(upsert({ text: "oi" }));
  await bot.post(upsert({ text: "tudo bem?" }));
  await bot.post(upsert({ text: "queria marcar" }));
  await until(() => bot.evolution.sent.length > 0, "resposta");
  await settle();

  assert.equal(bot.evolution.sent.length, 1);
  assert.equal(bot.evolution.sent[0]!.number, CLIENT);
  assert.match(bot.evolution.sent[0]!.text, /oi\ntudo bem\?\nqueria marcar$/);
  const history = await bot.conversation.history((await contact()).id);
  assert.deepEqual(history.map((m) => m.role), ["CLIENT", "CLIENT", "CLIENT", "BOT"]);
});

test("não responde duas vezes ao mesmo webhook", async () => {
  const body = upsert({ text: "oi" });
  await bot.post(body);
  await until(() => bot.evolution.sent.length === 1, "resposta");
  await settle();
  assert.equal(await bot.post(body), 200);
  await settle();
  assert.equal(bot.evolution.sent.length, 1);
});

test("humano respondendo pelo celular pausa por 2 horas", async () => {
  await bot.post(upsert({ text: "oi" }));
  await bot.post(upsert({ text: "Aqui é o Lucas, já te ajudo", fromMe: true }));
  await settle();
  await bot.post(upsert({ text: "obrigada" }));
  await settle();

  assert.equal(bot.evolution.sent.length, 0);
  const { pausedUntil, pauseReason, name } = await contact();
  assert.equal(pauseReason, "HUMAN_REPLIED");
  assert.ok(Math.abs(pausedUntil!.getTime() - (Date.now() + 2 * HOUR)) < 5000);
  assert.equal(name, "Maria");
  assert.equal(await bot.db.message.count({ where: { role: "HUMAN" } }), 1);
});

test("volta a responder quando a pausa termina", async () => {
  await bot.post(upsert({ text: "já resolvi", fromMe: true, at: new Date(Date.now() - 2 * HOUR - 60_000) }));
  await bot.post(upsert({ text: "oi de novo" }));
  await until(() => bot.evolution.sent.length === 1, "resposta");
});

test("não encurta uma pausa maior", async () => {
  await bot.post(upsert({ text: "oi" }));
  const until24h = new Date(Date.now() + 24 * HOUR);
  await bot.db.contact.updateMany({ data: { pausedUntil: until24h, pauseReason: "HANDOFF_REQUESTED" } });
  await bot.post(upsert({ text: "olá", fromMe: true }));
  assert.equal((await contact()).pausedUntil!.getTime(), until24h.getTime());
});

test("o eco da mensagem do próprio bot não pausa, nem chegando antes da resposta do envio", async () => {
  let echo: Promise<number> | undefined;
  bot.evolution.beforeResponse = async (id) => {
    echo = bot.post(upsert({ id, fromMe: true, text: "eco" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
  };
  await bot.post(upsert({ text: "oi" }));
  await until(() => echo !== undefined, "eco");
  await echo;
  assert.equal((await contact()).pausedUntil, null);

  await bot.post(upsert({ id: "BOT1", fromMe: true, text: "eco atrasado" }));
  assert.equal((await contact()).pausedUntil, null);
});

test("retoma depois de reiniciar o que ficou sem resposta", async () => {
  await bot.post(upsert({ text: "tem alguém aí?" }));
  const next = await bot.restart();
  await settle();
  assert.equal(bot.evolution.sent.length, 0);
  assert.equal(await next.conversation.resumePending(), 1);
  await until(() => bot.evolution.sent.length === 1, "resposta após reinício");
});

test("se o envio falhar, a mensagem entra na próxima resposta", async () => {
  bot.evolution.failNext = true;
  await bot.post(upsert({ text: "primeira" }));
  await until(() => !bot.evolution.failNext, "falha no envio");
  await settle();
  await bot.post(upsert({ text: "segunda" }));
  await until(() => bot.evolution.sent.length === 1, "resposta");
  assert.match(bot.evolution.sent[0]!.text, /primeira\nsegunda$/);
});

test("não responde a uma mensagem velha demais", async () => {
  await bot.post(upsert({ text: "ontem", at: new Date(Date.now() - 24 * HOUR) }));
  await settle();
  assert.equal(bot.evolution.sent.length, 0);
  assert.equal(await bot.db.message.count({ where: { handledAt: null } }), 0);
});
