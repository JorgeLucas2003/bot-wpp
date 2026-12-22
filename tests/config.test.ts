import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEnv } from "../src/config/env.js";
import { CLIENT, createHarness, settle, until, upsert } from "./helpers.js";

const valid = {
  DATABASE_URL: "file:./dev.db",
  EVOLUTION_API_URL: "http://localhost:8080/",
  EVOLUTION_API_KEY: "x",
  EVOLUTION_INSTANCE: "escritorio",
  WEBHOOK_SECRET: "1234567890abcdef",
  ALLOWED_PHONES: "5581999999999, 5581988888888",
};

test("aceita um .env válido", () => {
  const env = parseEnv(valid);
  assert.deepEqual(env.ALLOWED_PHONES, ["5581999999999", "5581988888888"]);
  assert.equal(env.EVOLUTION_API_URL, "http://localhost:8080");
  assert.equal(env.DEBOUNCE_SECONDS, 6);
});

test("aponta todas as variáveis erradas de uma vez", () => {
  assert.throws(() => parseEnv({ ...valid, WEBHOOK_SECRET: "", ALLOWED_PHONES: "" }), /WEBHOOK_SECRET[^]*ALLOWED_PHONES/);
  assert.throws(() => parseEnv({ ...valid, ALLOWED_PHONES: "(81) 99999-9999" }), /número inválido/);
});

test("ignora, sem gravar, quem está fora de ALLOWED_PHONES", async () => {
  // O JID vem sem o nono dígito; o .env, com ele.
  const bot = await createHarness({ ALLOWED_PHONES: CLIENT });
  try {
    await bot.post(upsert({ text: "sou outra pessoa", jid: "5511977776666@s.whatsapp.net" }));
    await bot.post(upsert({ text: "oi", jid: "558188887777@s.whatsapp.net" }));
    await until(() => bot.evolution.sent.length === 1, "resposta");
    assert.equal(await bot.db.contact.count(), 1);
  } finally {
    await bot.close();
  }
});

test("AI_ENABLED=false grava, mas não responde", async () => {
  const bot = await createHarness({ AI_ENABLED: "false" });
  try {
    await bot.post(upsert({ text: "oi" }));
    await settle();
    assert.equal(bot.evolution.sent.length, 0);
    assert.equal(await bot.db.message.count(), 1);
  } finally {
    await bot.close();
  }
});
