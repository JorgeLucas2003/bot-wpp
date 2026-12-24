import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { FakeEvolution } from "../simulator/fake-evolution.js";
import { FakeGoogle } from "../simulator/fake-google.js";
import { parseEnv } from "../src/config/env.js";
import { readEnvFile, updateEnvFile } from "../src/config/env-file.js";
import { GOOGLE_SCOPES } from "../src/modules/calendar/google.client.js";
import { parseBusiness, writeBusiness } from "../src/panel/business-file.js";
import { createPanel } from "../src/panel/server.js";

const PORT = 3199;
const evolution = new FakeEvolution();
const google = new FakeGoogle();
let urls: { evolution: string; google: string };
let dir: string;
let panel: FastifyInstance;

before(async () => {
  urls = { evolution: await evolution.start(), google: await google.start() };
});
beforeEach(async () => {
  await close();
  evolution.state = null;
  google.grantedScopes = GOOGLE_SCOPES;
  dir = mkdtempSync(join(tmpdir(), "painel-"));
  for (const file of [".env.example", "negocio.md"]) copyFileSync(file, join(dir, file));
  panel = createPanel({ dir, port: PORT, googleUrl: urls.google });
  updateEnvFile({ EVOLUTION_API_URL: urls.evolution, PORT: "1" }, envPath());
});
after(async () => {
  await close();
  evolution.stop();
  google.stop();
});

async function close() {
  if (!panel) return;
  await panel.close();
  rmSync(dir, { recursive: true, force: true });
}
const envPath = () => join(dir, ".env");
const env = () => readEnvFile(envPath());

async function call(method: "GET" | "POST", url: string, payload?: object, headers: Record<string, string> = {}) {
  const response = await panel.inject({ method, url, payload, headers: { host: `127.0.0.1:${PORT}`, "x-painel": "1", ...headers } });
  return { status: response.statusCode, body: response.headers["content-type"]?.toString().includes("json") ? response.json() : response.body, headers: response.headers };
}
const save = (changes: Record<string, string>) => call("POST", "/api/configuracao", changes);

test("na primeira vez, cria o .env com as senhas internas e sem o telefone do exemplo", async () => {
  assert.match(env().EVOLUTION_API_KEY!, /^[0-9a-f]{64}$/);
  assert.match(env().WEBHOOK_SECRET!, /^[0-9a-f]{64}$/);
  assert.equal(env().ALLOWED_PHONES, "");
  const { body } = await call("GET", "/api/estado");
  assert.equal(body.values.BUSINESS_START, "09:00");
  assert.equal(body.business.name, "Escritório Modelo (fictício, só para testes)");
  assert.deepEqual(body.issues.map((i: any) => i.field), ["ALLOWED_PHONES"]);
  assert.equal(body.botRunning, false);

  // Abrir de novo não troca as senhas: a Evolution já está usando uma delas.
  const { EVOLUTION_API_KEY } = env();
  await createPanel({ dir, port: PORT }).close();
  assert.equal(env().EVOLUTION_API_KEY, EVOLUTION_API_KEY);
});

test("salva só o que mudou, mantém os comentários, e o bot aceita o resultado", async () => {
  const before = readFileSync(envPath(), "utf8");
  const { status } = await save({
    BUSINESS_DAYS: "1,3,6",
    BUSINESS_START: "08:00",
    ALLOWED_PHONES: "+55 (81) 98888-7777\n5511977776666\n",
    ADMIN_WHATSAPP: "55 81 97777-0000",
    FOLLOW_UP_ENABLED: "false",
  });
  assert.equal(status, 200);
  const saved = parseEnv(env());
  assert.deepEqual(saved.BUSINESS_DAYS, [1, 3, 6]);
  assert.deepEqual(saved.ALLOWED_PHONES, ["5581988887777", "5511977776666"]);
  assert.equal(saved.ADMIN_WHATSAPP, "5581977770000");
  assert.equal(saved.FOLLOW_UP_ENABLED, false);
  const lines = readFileSync(envPath(), "utf8").split("\n");
  assert.equal(lines.filter((line, i) => line !== before.split("\n")[i]).length, 5);
});

test("não salva o que está errado, e diz qual campo é", async () => {
  const before = readFileSync(envPath(), "utf8");
  const fields = async (changes: Record<string, string>) => {
    const { status, body } = await save(changes);
    assert.equal(status, 422);
    return body.issues.map((i: any) => i.field);
  };
  assert.deepEqual(await fields({ BUSINESS_START: "19:00", BUSINESS_END: "18:00" }), ["BUSINESS_END"]);
  assert.deepEqual(await fields({ ALLOWED_PHONES: "999" }), ["ALLOWED_PHONES"]);
  assert.deepEqual(await fields({ ALLOWED_PHONES: "*" }), ["ALLOWED_PHONES"]);
  assert.deepEqual(await fields({ BUSINESS_DAYS: "" }), ["BUSINESS_DAYS"]);
  assert.deepEqual(await fields({ GEMINI_API_KEY: "abc\nPORT=1" }), ["GEMINI_API_KEY"]);
  assert.equal((await save({ DATABASE_URL: "file:./outro.db" })).status, 500);
  assert.equal(readFileSync(envPath(), "utf8"), before);
});

test("as chaves entram, mas nunca voltam para a página", async () => {
  await save({ GEMINI_API_KEY: "segredo-do-gemini" });
  const { body } = await call("GET", "/api/estado");
  assert.equal(env().GEMINI_API_KEY, "segredo-do-gemini");
  assert.equal(body.filled.GEMINI_API_KEY, true);
  assert.doesNotMatch(JSON.stringify(body), new RegExp(`segredo-do-gemini|${env().EVOLUTION_API_KEY}|${env().WEBHOOK_SECRET}`));
});

test("outro site não consegue ler nem mudar nada", async () => {
  assert.equal((await call("GET", "/api/estado", undefined, { host: "site-malicioso.com" })).status, 403);
  assert.equal((await call("POST", "/api/configuracao", { READ_FILES: "false" }, { "x-painel": "" })).status, 403);
  const { headers } = await call("GET", "/");
  assert.match(String(headers["content-security-policy"]), /frame-ancestors 'none'/);
  assert.equal(headers["access-control-allow-origin"], undefined);
});

test("edita o negocio.md por partes, sem perder as instruções do começo", async () => {
  const original = readFileSync("negocio.md", "utf8");
  const business = parseBusiness(original);
  assert.deepEqual(business.sections.map((s) => s.title), ["Serviços", "Preços", "Para a reunião"]);
  assert.deepEqual(parseBusiness(writeBusiness(business, original)), business);

  const sections = [{ title: "Preços", text: "## Consulta\nR$ 100" }, { title: "", text: "" }];
  assert.equal((await call("POST", "/api/escritorio", { name: "Silva", about: "Contabilidade.", sections })).status, 200);
  const written = readFileSync(join(dir, "negocio.md"), "utf8");
  assert.ok(written.startsWith("<!--\nO que a IA sabe"));
  assert.ok(written.endsWith("# Silva\nContabilidade.\n\n## Preços\n### Consulta\nR$ 100\n"));
  assert.equal((await call("POST", "/api/escritorio", { name: " ", about: "", sections: [] })).status, 400);
});

test("conecta o WhatsApp pelo QR code, mesmo antes das outras etapas", async () => {
  assert.deepEqual((await call("GET", "/api/whatsapp")).body, { connected: false });
  assert.equal((await call("POST", "/api/whatsapp/preparar")).status, 200);
  assert.equal(evolution.webhook.headers["x-webhook-secret"], env().WEBHOOK_SECRET);
  const { body } = await call("POST", "/api/whatsapp/qr");
  assert.match(body.svg, /^<svg [^]*<path d="M4 4h1v1h-1z/);
  evolution.state = "open";
  assert.deepEqual((await call("POST", "/api/whatsapp/qr")).body, { connected: true, svg: null });
  assert.deepEqual((await call("GET", "/api/whatsapp")).body, { connected: true });

  updateEnvFile({ EVOLUTION_API_URL: "http://127.0.0.1:1" }, envPath());
  assert.match((await call("GET", "/api/whatsapp")).body.error, /Docker Desktop/);
});

test("conecta a agenda pelo login do Google", async () => {
  assert.match((await call("POST", "/api/agenda/entrar")).body.error, /Preencha antes/);
  await save({ GOOGLE_CLIENT_ID: "id-simulado", GOOGLE_CLIENT_SECRET: "senha-simulada" });
  const enter = async () => new URL((await call("POST", "/api/agenda/entrar")).body.url).searchParams;
  let params = await enter();
  assert.equal(params.get("redirect_uri"), `http://127.0.0.1:${PORT}`);

  // Um endereço que não é a resposta deste login não vale.
  assert.equal((await call("GET", "/?state=outro&code=abc")).headers.location, "/?agenda=erro#agenda");
  assert.equal(env().GOOGLE_REFRESH_TOKEN, "");

  google.grantedScopes = GOOGLE_SCOPES.slice(0, 1);
  await call("GET", `/?state=${params.get("state")}&code=abc`);
  assert.match((await call("GET", "/api/agenda")).body.error, /marque todas as caixas/);

  google.grantedScopes = GOOGLE_SCOPES;
  params = await enter();
  assert.equal((await call("GET", `/?state=${params.get("state")}&code=abc`)).headers.location, "/?agenda=ok#agenda");
  assert.equal(env().GOOGLE_REFRESH_TOKEN, "acesso-simulado");
  assert.deepEqual((await call("GET", "/api/agenda")).body, { connected: true, error: "" });
});

test("um .env com quebras de linha do Windows continua certo", () => {
  const path = envPath();
  writeFileSync(path, "# teste\r\nA=1\r\nB=2\r\n");
  updateEnvFile({ A: "3", C: "4" }, path);
  assert.equal(readFileSync(path, "utf8"), "# teste\r\nA=3\r\nB=2\nC=4\n");
  assert.throws(() => updateEnvFile({ A: "1\nB=9" }, path));
});
