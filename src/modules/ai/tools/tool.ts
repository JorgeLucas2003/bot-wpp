import type { FunctionDeclaration } from "@google/genai";
import { z } from "zod";
import type { Contact } from "../../../generated/prisma/client.js";

/** Uma vez que a IA é chamada para responder ao cliente. Pode ter vários usos de ferramenta. */
export interface Turn {
  /** O que o cliente acabou de escrever. */
  text: string;
  /** O que o bot já tinha entregado ao cliente quando ele escreveu. */
  delivered: string[];
  /** O que o cliente escreveu nas últimas mensagens, com a de agora. */
  said: string[];
  /** O que a resposta precisa dizer, se a IA esquecer. Vale só o da última ferramenta usada. */
  mustSay: MustSay[];
  /** A agenda mostrou, neste turno, que o horário pedido não está livre. */
  sawTaken: boolean;
  /** A equipe foi avisada neste turno, ou em um pedido que ainda está aberto. */
  teamNotified: boolean;
}

export interface MustSay {
  text: string;
  alreadyIn(reply: string): boolean;
}

/** Texto que vai direto para o cliente e encerra o turno, sem passar pela redação da IA. */
export class DirectReply {
  constructor(
    readonly text: string,
    /** O que registrar no log. */
    readonly outcome: Record<string, unknown> = { aguardando_cliente: true },
  ) {}
}

export type ToolResult = Record<string, unknown> | DirectReply;

export interface Tool {
  declaration: FunctionDeclaration;
  /** O que volta para a IA. Recusas também voltam por aqui, para ela explicar ao cliente. */
  run(args: unknown, contact: Contact, turn: Turn): Promise<ToolResult>;
}

/** O mesmo esquema descreve os parâmetros para a IA e confere o que ela mandou. */
export function defineTool<T extends z.ZodObject>(tool: {
  name: string;
  description: string;
  parameters: T;
  run(args: z.output<T>, contact: Contact, turn: Turn): Promise<ToolResult>;
}): Tool {
  const { $schema: _, ...parametersJsonSchema } = z.toJSONSchema(tool.parameters);
  return {
    declaration: { name: tool.name, description: tool.description, parametersJsonSchema },
    async run(args, contact, turn) {
      const parsed = tool.parameters.safeParse(args ?? {});
      if (!parsed.success) {
        const problems = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
        return { erro: "parametros_invalidos", detalhes: problems };
      }
      return tool.run(parsed.data, contact, turn);
    },
  };
}
