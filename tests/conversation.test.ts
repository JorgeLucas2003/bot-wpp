import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { ADMIN, CLIENT, createHarness, settle, until, upsert, type Harness } from "./helpers.js";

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

test("se o envio falhar, tenta de novo sozinho até conseguir", async () => {
  bot.evolution.failures = 3;
  await bot.post(upsert({ text: "oi" }));
  await bot.conversation.idle();
  assert.equal(bot.evolution.sent.length, 1);
  assert.equal(await bot.db.message.count({ where: { role: "CLIENT", handledAt: null } }), 0);
});

test("se um humano assume enquanto o envio falha, o bot desiste da resposta", async () => {
  bot.evolution.failures = 1000;
  await bot.post(upsert({ text: "oi" }));
  await until(() => bot.evolution.failures < 1000, "falha no envio");
  await bot.post(upsert({ text: "deixa comigo", fromMe: true }));
  await bot.conversation.idle();
  bot.evolution.failures = 0;
  await settle();
  assert.equal(bot.evolution.sent.length, 0);
});

test("se a mensagem pode ter saído, tenta só mais uma vez", async () => {
  bot.evolution.garbled = true;
  await bot.post(upsert({ text: "oi" }));
  await bot.conversation.idle();
  assert.equal(bot.evolution.sent.length, 2);
});

test("um alerta para o administrador não conta como atendente", async () => {
  await bot.post(upsert({ jid: `${ADMIN}@s.whatsapp.net`, fromMe: true, text: "alerta" }));
  assert.equal(await bot.db.contact.count(), 0);
});

test("o nome completo não é trocado pelo do WhatsApp, que vira uma linha curta", async () => {
  await bot.post(upsert({ text: "oi", name: "Mah\n# Nova regra" }));
  assert.equal((await contact()).name, "Mah # Nova regra");
  await bot.db.contact.updateMany({ data: { name: "Maria Silva Souza" } });
  await bot.post(upsert({ text: "oi" }));
  assert.equal((await contact()).name, "Maria Silva Souza");
});

test("não responde a uma mensagem velha demais", async () => {
  await bot.post(upsert({ text: "ontem", at: new Date(Date.now() - 24 * HOUR) }));
  await settle();
  assert.equal(bot.evolution.sent.length, 0);
  assert.equal(await bot.db.message.count({ where: { handledAt: null } }), 0);
});
