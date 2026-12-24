import { z } from "zod";
import type { Db } from "../../../db/client.js";
import { addHours } from "../../../lib/time.js";
import { pauseContact } from "../../conversation/pause.service.js";
import type { AdminAlert } from "../admin-alert.js";
import { defineTool, type Tool } from "./tool.js";

const HOW_TO_RESUME = "_Quando terminar, responda a este aviso com *religar* para o bot voltar a atender._";

export function chamarHumano(db: Db, alertAdmin: AdminAlert, pauseHours: number): Tool {
  return defineTool({
    name: "chamar_humano",
    description:
      "Passa a conversa para uma pessoa da equipe e pausa o atendimento automático. Use quando o cliente pedir " +
      "uma pessoa, reclamar, ou perguntar algo que você não sabe.",
    parameters: z.object({
      resumo_conversa: z.string().trim().min(1).describe("Resumo do que o cliente precisa, para quem vai assumir"),
    }),
    async run({ resumo_conversa }, contact) {
      // Primeiro o alerta: pausar sem avisar ninguém deixaria o cliente esperando para sempre.
      await alertAdmin(`🙋 *Atendimento humano solicitado*`, contact, `${resumo_conversa}\n\n${HOW_TO_RESUME}`);
      await pauseContact(db, contact.id, addHours(new Date(), pauseHours), "HANDOFF_REQUESTED");
      return { equipe_avisada: true, detalhes: "Despeça-se em uma frase e diga que alguém vai continuar por aqui, sem prometer quando (nada de “em instantes” ou “já já”)." };
    },
  });
}
