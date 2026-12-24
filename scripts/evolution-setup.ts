// Cria a instância na Evolution (se ainda não existir) e aponta o webhook para o bot.
// Pode rodar quantas vezes quiser, por exemplo depois de trocar WEBHOOK_SECRET.
// Com --qr, mostra o QR code no terminal e espera a leitura.
import { setTimeout as sleep } from "node:timers/promises";
import qrcode from "qrcode-terminal";
import { loadEnv, type Env } from "../src/config/env.js";
import { EvolutionClient } from "../src/modules/whatsapp/evolution.client.js";
import { prepareInstance, requestQrCode } from "../src/modules/whatsapp/setup.js";

/** O WhatsApp troca o código a cada poucos segundos: mostra cada um até o celular ler. */
async function showQrCode(evolution: EvolutionClient, env: Env): Promise<void> {
  const deadline = Date.now() + 5 * 60 * 1000;
  let shown: string | null | undefined;
  while (Date.now() < deadline) {
    const { connected, code } = await requestQrCode(evolution, env);
    if (connected) {
      console.log("\nWhatsApp conectado.");
      return;
    }
    if (code && code !== shown) {
      shown = code;
      qrcode.generate(code, { small: true });
      console.log("No celular do bot: Aparelhos conectados → Conectar aparelho. O código muda sozinho; leia o último.");
    } else if (shown === undefined) {
      shown = null;
      console.log("Esperando o QR code...");
    }
    await sleep(2000);
  }
  throw new Error("Ninguém leu o QR code em 5 minutos. Rode o comando de novo.");
}

async function main(): Promise<void> {
  const env = loadEnv();
  const evolution = new EvolutionClient(env);
  const isNew = await prepareInstance(evolution, env);
  console.log(`Instância "${env.EVOLUTION_INSTANCE}" ${isNew ? "criada" : "já existe"}.`);
  console.log(`Webhook apontado para ${env.WEBHOOK_URL}`);
  if (process.argv.includes("--qr")) return showQrCode(evolution, env);
  console.log(`\nAgora abra ${env.EVOLUTION_API_URL}/manager, entre com a EVOLUTION_API_KEY e leia o QR code.`);
}

main().catch((error: Error) => {
  console.error(error.message === "fetch failed" ? "Não consegui falar com a Evolution. Ela está no ar?" : error.message);
  process.exit(1);
});
