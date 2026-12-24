import { setTimeout as sleep } from "node:timers/promises";
import * as simulator from "../simulator/harness.js";
import * as webhook from "../simulator/webhook.js";

export { ADMIN } from "../simulator/harness.js";
export type { Harness } from "../simulator/harness.js";

export const CLIENT = "5581988887777";

const DEBOUNCE_MS = 150;

export function createHarness(overrides: Record<string, string> = {}, options?: simulator.HarnessOptions) {
  return simulator.createHarness({ DEBOUNCE_SECONDS: String(DEBOUNCE_MS / 1000), SEND_RETRY_SECONDS: "0.05", PRIVACY_NOTICE: "", ...overrides }, options);
}

export function upsert(options: Partial<Parameters<typeof webhook.upsert>[0]>) {
  return webhook.upsert({ jid: `${CLIENT}@s.whatsapp.net`, ...options });
}

export async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await condition()) return;
    await sleep(20);
  }
  throw new Error(`não aconteceu a tempo: ${what}`);
}

/** Tempo suficiente para o debounce disparar e a resposta sair, se fosse sair. */
export const settle = () => sleep(DEBOUNCE_MS * 3);
