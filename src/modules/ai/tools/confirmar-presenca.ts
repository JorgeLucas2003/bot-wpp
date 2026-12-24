import { z } from "zod";
import { parseLocal } from "../../../lib/time.js";
import type { Attendance } from "../../reminders/attendance.js";
import { INVALID_DATE, refuse, reuniao } from "./mudar-reuniao.js";
import { defineTool, type Tool } from "./tool.js";

export function confirmarPresenca(attendance: Attendance, timezone: string): Tool {
  return defineTool({
    name: "confirmar_presenca",
    description:
      "Registra que o cliente vai comparecer a uma reunião que já está marcada. Use só quando ele disser que vem. " +
      "Não use para marcar, remarcar ou cancelar, nem se ele estiver em dúvida.",
    parameters: z.object({ reuniao }),
    async run({ reuniao }, contact, turn) {
      const start = parseLocal(reuniao, timezone)?.toJSDate();
      if (!start) return INVALID_DATE;
      if (!(await attendance.confirm(contact, start, turn.text))) return refuse("reuniao_nao_encontrada");
      return { presenca_confirmada: true, detalhes: "Agradeça, diga que a presença está confirmada e responda ao que mais ele tiver escrito." };
    },
  });
}
