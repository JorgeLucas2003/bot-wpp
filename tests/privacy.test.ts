import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createDb } from "../src/db/client.js";
import { parseEnv } from "../src/config/env.js";
import { eraseClient, findClient } from "../src/modules/privacy/erase.js";
import { DEFAULT_PRIVACY_NOTICE, privacyNotice } from "../src/modules/privacy/notice.js";
import { say } from "../simulator/fake-gemini.js";
import { CLIENT, createHarness, until, upsert, type Harness } from "./helpers.js";

const DAY = 24 * 3_600_000;
const NOTICE = "Aviso de teste{prazo}.";
const OTHER = "5581977776666";
let bot: Harness;
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "bot-wpp-copias-"));
  bot = await createHarness({ PRIVACY_NOTICE: NOTICE, BACKUP_DIR: dir }, { ai: "fake" });
});
afterEach(async () => {
  await bot.close();
  rmSync(dir, { recursive: true, force: true });
});

const contact = () => bot.db.contact.findUniqueOrThrow({ where: { phone: CLIENT } });
async function talk(text: string): Promise<string> {
  const before = bot.evolution.sent.length;
  await bot.post(upsert({ text }));
  await until(() => bot.evolution.sent.length > before, "resposta");
  await bot.conversation.idle();
  return bot.evolution.sent.at(-1)!.text;
}
/** Grava um cliente com uma mensagem de `days` dias atrás. */
async function clientFrom(days: number, phone: string) {
  const at = new Date(Date.now() - days * DAY);
  return bot.db.contact.create({
    data: {
      phone,
      createdAt: at,
      messages: { create: { waMessageId: `${phone}-${days}`, role: "CLIENT", content: "segredo-do-cliente", sentAt: at, handledAt: at } },
    },
  });
}
const meetingAt = (contactId: string, startsAt: Date) => ({
  contactId, attendeeName: "Maria", attendeeEmail: "maria@example.com", subject: "Consulta", startsAt,
  endsAt: new Date(startsAt.getTime() + 45 * 60_000), status: "CONFIRMED" as const, googleEventId: `evento${startsAt.getTime()}`,
});

test("o aviso vai uma vez só, no fim da primeira resposta, e a IA não o vê no histórico", async () => {
  bot.gemini.brain = () => say("Olá!");
  assert.equal(await talk("oi"), "Olá!\n\nAviso de teste, por até 180 dias.");
  assert.ok((await contact()).privacyNoticeAt);
  assert.equal(await talk("tudo bem?"), "Olá!");
  const history = JSON.stringify(bot.gemini.requests.at(-1)!.contents);
  assert.match(history, /Olá!/);
  assert.doesNotMatch(history, /Aviso de teste/);
});

test("se o envio falhar, o aviso vai na nova tentativa", async () => {
  bot.evolution.failures = 2;
  assert.match(await talk("oi"), /Aviso de teste/);
  assert.equal(bot.evolution.sent.length, 1);
});

test("monta o aviso com o prazo e o endereço da política", () => {
  const env = { PRIVACY_NOTICE: NOTICE, PRIVACY_POLICY_URL: "", DATA_RETENTION_DAYS: 90 };
  assert.equal(privacyNotice(env), "Aviso de teste, por até 90 dias.");
  assert.equal(privacyNotice({ ...env, DATA_RETENTION_DAYS: 0 }), "Aviso de teste.");
  assert.match(privacyNotice({ ...env, PRIVACY_POLICY_URL: "https://exemplo.com/p" }), /\nPolítica de privacidade: https:\/\/exemplo\.com\/p$/);
  assert.equal(privacyNotice({ ...env, PRIVACY_NOTICE: "", PRIVACY_POLICY_URL: "https://exemplo.com/p" }), "");
});

test("o aviso padrão diz que a IA do Google processa também imagens e documentos", () => {
  const text = privacyNotice({ PRIVACY_NOTICE: DEFAULT_PRIVACY_NOTICE, PRIVACY_POLICY_URL: "", DATA_RETENTION_DAYS: 180 });
  assert.match(text, /Google, que processa suas mensagens, áudios, imagens e documentos/);
  assert.match(text, /por até 180 dias\. Para pedir a exclusão/);
});

test("apaga tudo de um cliente, achado sem o nono dígito, e nada dos outros", async () => {
  const target = await clientFrom(1, CLIENT);
  const other = await clientFrom(1, OTHER);
  await bot.db.appointment.create({ data: meetingAt(target.id, new Date(Date.now() + DAY)) });

  const [found, ...extra] = await findClient(bot.db, "558188887777");
  assert.equal(extra.length, 0);
  assert.equal(found!.contact.id, target.id);
  assert.equal(found!.messages, 1);
  assert.equal(found!.appointments.length, 1);

  await eraseClient(bot.db, target.id);
  assert.deepEqual((await bot.db.contact.findMany()).map((c) => c.id), [other.id]);
  assert.deepEqual((await bot.db.message.findMany()).map((m) => m.contactId), [other.id]);
  assert.equal(await bot.db.appointment.count(), 0);
});

test("o prazo apaga o que é velho e mantém o recente e as reuniões futuras", async () => {
  // Com cópias por 7 dias, o banco apaga 8 dias antes, para o total não passar de 180.
  await clientFrom(173, "5581911111111");
  const recent = await clientFrom(171, "5581922222222");
  const waiting = await clientFrom(300, "5581933333333");
  await bot.db.appointment.create({ data: meetingAt(waiting.id, new Date(Date.now() + DAY)) });
  await bot.db.appointment.create({ data: meetingAt(waiting.id, new Date(Date.now() - 200 * DAY)) });

  await bot.maintenance.run();
  assert.deepEqual((await bot.db.contact.findMany()).map((c) => c.id).sort(), [recent.id, waiting.id].sort());
  assert.equal(await bot.db.message.count(), 1);
  assert.equal(await bot.db.appointment.count(), 1);
});

test("o que foi apagado não sobra dentro do arquivo do banco", async () => {
  const file = bot.env.DATABASE_URL.replace("file:", "");
  const { id } = await clientFrom(1, CLIENT);
  assert.ok(readFileSync(file).includes("segredo-do-cliente"));
  await eraseClient(bot.db, id);
  assert.ok(!readFileSync(file).includes("segredo-do-cliente"));
});

test("uma cópia por dia, que abre com os dados, e as antigas saem", async () => {
  await clientFrom(1, CLIENT);
  await bot.maintenance.run();
  const [first] = readdirSync(dir);
  await clientFrom(1, OTHER);
  await bot.maintenance.run(); // mesmo dia: não refaz
  assert.deepEqual(readdirSync(dir), [first]);

  const copy = createDb(`file:${join(dir, first!)}`);
  assert.deepEqual((await copy.contact.findMany()).map((c) => c.phone), [CLIENT]);
  await copy.$disconnect();

  const old = new Date(Date.now() - 8 * DAY);
  utimesSync(join(dir, first!), old, old);
  await bot.maintenance.run(new Date(Date.now() + DAY));
  assert.equal(readdirSync(dir).length, 1);
  assert.notEqual(readdirSync(dir)[0], first);
});

test("o prazo de guarda precisa ser maior que o das cópias", () => {
  const base = {
    DATABASE_URL: "file:./x.db", EVOLUTION_API_URL: "http://localhost:8080", EVOLUTION_API_KEY: "x",
    EVOLUTION_INSTANCE: "x", WEBHOOK_SECRET: "1234567890abcdef", ALLOWED_PHONES: "*",
  };
  assert.throws(() => parseEnv({ ...base, DATA_RETENTION_DAYS: "8" }), /DATA_RETENTION_DAYS/);
  assert.equal(parseEnv({ ...base, DATA_RETENTION_DAYS: "9" }).DATA_RETENTION_DAYS, 9);
  assert.equal(parseEnv({ ...base, DATA_RETENTION_DAYS: "0" }).DATA_RETENTION_DAYS, 0);
});
