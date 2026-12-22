import assert from "node:assert/strict";
import { test } from "node:test";
import { samePhone } from "../src/lib/phone.js";
import { filterWebhook } from "../src/modules/whatsapp/webhook.filter.js";
import { CLIENT, upsert } from "./helpers.js";

const run = (body: unknown) => filterWebhook(body, "escritorio");
const ignored = (body: unknown) => {
  const result = run(body);
  return "ignored" in result ? result.ignored : null;
};
const accepted = (message: Record<string, unknown>) => {
  const result = run(upsert({ message }));
  assert.ok("message" in result, JSON.stringify(result));
  return { type: result.message.type, content: result.message.content };
};

test("lê uma mensagem de texto", () => {
  const result = run(upsert({ text: " Olá ", id: "A1", at: new Date("2026-12-22T15:00:00Z") }));
  assert.deepEqual(result, {
    message: {
      waMessageId: "A1",
      phone: CLIENT,
      fromMe: false,
      name: "Maria",
      type: "TEXT",
      content: "Olá",
      sentAt: new Date("2026-12-22T15:00:00Z"),
    },
  });
});

test("ignora grupo, status, canal e lid", () => {
  assert.equal(ignored(upsert({ jid: "120363000000000000@g.us" })), "grupo");
  assert.equal(ignored(upsert({ jid: "status@broadcast" })), "status ou lista de transmissão");
  assert.equal(ignored(upsert({ jid: "1203@newsletter" })), "canal");
  assert.equal(ignored(upsert({ jid: "99887766@lid" })), "sem telefone (lid)");
});

test("ignora outros eventos, outras instâncias e corpo inválido", () => {
  assert.equal(ignored(upsert({ event: "send.message" })), "outro evento");
  assert.equal(ignored({ ...upsert({}), instance: "outra" }), "outra instância");
  assert.equal(ignored({ event: "messages.upsert" }), "formato inesperado");
  assert.equal(ignored(null), "outro evento");
});

test("ignora o que não é fala: reação, edição e texto vazio", () => {
  assert.equal(ignored(upsert({ message: { reactionMessage: { text: "👍" } } })), "sem conteúdo");
  assert.equal(ignored(upsert({ message: { protocolMessage: {} } })), "sem conteúdo");
  assert.equal(ignored(upsert({ text: "   " })), "sem conteúdo");
});

test("reconhece áudio, mídia, legenda e mensagem temporária", () => {
  assert.deepEqual(accepted({ audioMessage: { seconds: 3 } }), { type: "AUDIO", content: "[áudio não transcrito]" });
  assert.deepEqual(accepted({ messageContextInfo: {}, imageMessage: { caption: "meu RG" } }), {
    type: "OTHER",
    content: "[imagem] meu RG",
  });
  assert.deepEqual(accepted({ ephemeralMessage: { message: { extendedTextMessage: { text: "oi" } } } }), {
    type: "TEXT",
    content: "oi",
  });
});

test("compara celular brasileiro com e sem o nono dígito", () => {
  assert.ok(samePhone("5581999998888", "558199998888"));
  assert.ok(!samePhone("5581999998888", "5581999998889"));
});
