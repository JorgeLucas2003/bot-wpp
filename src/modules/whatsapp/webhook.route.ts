import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Env } from "../../config/env.js";
import { isAllowed } from "../../lib/phone.js";
import type { ConversationService } from "../conversation/conversation.service.js";
import { filterWebhook } from "./webhook.filter.js";

export const SECRET_HEADER = "x-webhook-secret";

function secretMatches(received: unknown, expected: string): boolean {
  if (typeof received !== "string") return false;
  const hash = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(hash(received), hash(expected));
}

export function registerWebhook(
  app: FastifyInstance,
  env: Pick<Env, "WEBHOOK_SECRET" | "EVOLUTION_INSTANCE" | "ALLOWED_PHONES">,
  conversation: ConversationService,
): void {
  app.post("/webhook/evolution", { bodyLimit: 10 * 1024 * 1024 }, async (request, reply) => {
    if (!secretMatches(request.headers[SECRET_HEADER], env.WEBHOOK_SECRET)) {
      return reply.code(401).send({ error: "não autorizado" });
    }

    const result = filterWebhook(request.body, env.EVOLUTION_INSTANCE);
    if ("ignored" in result) {
      const important = ["formato inesperado", "sem telefone (lid)", "outra instância"].includes(result.ignored);
      request.log[important ? "warn" : "debug"]({ motivo: result.ignored }, "webhook ignorado");
      return { status: "ignored" };
    }

    const { message } = result;
    if (!isAllowed(message.phone, env.ALLOWED_PHONES)) {
      request.log.debug("número fora de ALLOWED_PHONES");
      return { status: "ignored" };
    }

    // Se gravar falhar, a resposta é 500 e a Evolution tenta de novo.
    // A resposta ao cliente é montada depois do debounce, fora desta requisição.
    await conversation.receive(message);
    return { status: "ok" };
  });
}
