// Cria a instância na Evolution (se ainda não existir) e aponta o webhook para o bot.
// Pode rodar quantas vezes quiser, por exemplo depois de trocar WEBHOOK_SECRET.
import { loadEnv } from "../src/config/env.js";
import { EvolutionClient, EvolutionError } from "../src/modules/whatsapp/evolution.client.js";
import { SECRET_HEADER } from "../src/modules/whatsapp/webhook.route.js";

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
  console.log(`\nAgora abra ${env.EVOLUTION_API_URL}/manager, entre com a EVOLUTION_API_KEY e leia o QR code.`);
}

main().catch((error: Error) => {
  console.error(error.message === "fetch failed" ? "Não consegui falar com a Evolution. Ela está no ar?" : error.message);
  process.exit(1);
});
