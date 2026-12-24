import { z } from "zod";
import type { Env } from "../../config/env.js";
import { EvolutionError, type EvolutionClient } from "./evolution.client.js";
import { SECRET_HEADER } from "./webhook.route.js";

type SetupConfig = Pick<Env, "EVOLUTION_INSTANCE" | "WEBHOOK_SECRET" | "WEBHOOK_URL">;

const stateSchema = z.object({ instance: z.object({ state: z.string().nullish() }).nullish() });
const connectSchema = stateSchema.extend({ code: z.string().nullish() });

const path = (action: string, { EVOLUTION_INSTANCE }: SetupConfig) => `${action}/${encodeURIComponent(EVOLUTION_INSTANCE)}`;

/** "open" é conectado; null, se a instância ainda não foi criada. */
export async function connectionState(evolution: EvolutionClient, config: SetupConfig): Promise<string | null> {
  try {
    const body = await evolution.request("GET", path("/instance/connectionState", config));
    return stateSchema.parse(body).instance?.state ?? "close";
  } catch (error) {
    if (error instanceof EvolutionError && error.status === 404) return null;
    throw error;
  }
}

/** Cria a instância, se ela não existir, e aponta o webhook para o bot. Devolve se ela foi criada agora. */
export async function prepareInstance(evolution: EvolutionClient, config: SetupConfig): Promise<boolean> {
  const isNew = (await connectionState(evolution, config)) === null;
  if (isNew) {
    await evolution.request("POST", "/instance/create", {
      instanceName: config.EVOLUTION_INSTANCE,
      integration: "WHATSAPP-BAILEYS",
      groupsIgnore: true,
    });
  }
  await evolution.request("POST", path("/webhook/set", config), {
    webhook: {
      enabled: true,
      url: config.WEBHOOK_URL,
      headers: { [SECRET_HEADER]: config.WEBHOOK_SECRET },
      byEvents: false,
      base64: false,
      events: ["MESSAGES_UPSERT"],
    },
  });
  return isNew;
}

/** O texto do QR code, que o WhatsApp troca a cada poucos segundos, ou `connected` se alguém já leu. */
export async function requestQrCode(evolution: EvolutionClient, config: SetupConfig): Promise<{ connected: boolean; code: string | null }> {
  const { code, instance } = connectSchema.parse(await evolution.request("GET", path("/instance/connect", config)));
  return { connected: instance?.state === "open", code: code ?? null };
}
