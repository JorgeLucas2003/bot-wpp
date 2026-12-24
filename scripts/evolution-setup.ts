// Cria a instância na Evolution (se ainda não existir) e aponta o webhook para o bot.
// Pode rodar quantas vezes quiser, por exemplo depois de trocar WEBHOOK_SECRET.
// Com --qr, mostra o QR code no terminal e espera a leitura.
import { setTimeout as sleep } from "node:timers/promises";
import qrcode from "qrcode-terminal";
import { z } from "zod";
import { loadEnv } from "../src/config/env.js";
import { EvolutionClient, EvolutionError } from "../src/modules/whatsapp/evolution.client.js";
import { SECRET_HEADER } from "../src/modules/whatsapp/webhook.route.js";

const connectSchema = z.object({
  code: z.string().nullish(),
  instance: z.object({ state: z.string().nullish() }).nullish(),
});

/** O WhatsApp troca o código a cada poucos segundos: mostra cada um até o celular ler. */
async function showQrCode(evolution: EvolutionClient, instance: string): Promise<void> {
  const deadline = Date.now() + 5 * 60 * 1000;
  let shown: string | null | undefined;
  while (Date.now() < deadline) {
    const { code, instance: current } = connectSchema.parse(await evolution.request("GET", `/instance/connect/${instance}`));
    if (current?.state === "open") {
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
  const instance = encodeURIComponent(env.EVOLUTION_INSTANCE);

  try {
    await evolution.request("GET", `/instance/connectionState/${instance}`);
    console.log(`Instância "${env.EVOLUTION_INSTANCE}" já existe.`);
  } catch (error) {
    if (!(error instanceof EvolutionError) || error.status !== 404) throw error;
    await evolution.request("POST", "/instance/create", {
      instanceName: env.EVOLUTION_INSTANCE,
      integration: "WHATSAPP-BAILEYS",
      groupsIgnore: true,
    });
    console.log(`Instância "${env.EVOLUTION_INSTANCE}" criada.`);
  }

  await evolution.request("POST", `/webhook/set/${instance}`, {
    webhook: {
      enabled: true,
      url: env.WEBHOOK_URL,
      headers: { [SECRET_HEADER]: env.WEBHOOK_SECRET },
      byEvents: false,
      base64: false,
      events: ["MESSAGES_UPSERT"],
    },
  });
  console.log(`Webhook apontado para ${env.WEBHOOK_URL}`);
  if (process.argv.includes("--qr")) return showQrCode(evolution, instance);
  console.log(`\nAgora abra ${env.EVOLUTION_API_URL}/manager, entre com a EVOLUTION_API_KEY e leia o QR code.`);
}

main().catch((error: Error) => {
  console.error(error.message === "fetch failed" ? "Não consegui falar com a Evolution. Ela está no ar?" : error.message);
  process.exit(1);
});
