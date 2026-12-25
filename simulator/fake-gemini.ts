import type { Content, Part } from "@google/genai";
import { createServer, type Server } from "node:http";
import { listen, readJson } from "./http.js";

export interface GeminiRequest {
  model: string;
  system: string;
  contents: Content[];
  tools: string[];
}

/** Um passo da IA: as partes da resposta, ou um número para simular um erro HTTP. */
type Brain = (request: GeminiRequest) => Part[] | number | Promise<Part[] | number>;

export const say = (text: string): Part[] => [{ text }];
let calls = 0;
export const use = (name: string, args: Record<string, unknown>): Part[] => [
  { functionCall: { id: `chamada${++calls}`, name, args }, thoughtSignature: "YXNzaW5hdHVyYQ==" },
];

/** O último resultado de ferramenta, se for isso que a IA acabou de receber. */
export function lastResult(request: GeminiRequest): { name: string; response: any } | null {
  const part = request.contents.at(-1)?.parts?.at(-1)?.functionResponse;
  return part ? { name: part.name!, response: part.response } : null;
}

export function lastText(request: GeminiRequest): string {
  return request.contents.at(-1)?.parts?.map((p) => p.text ?? "").join("") ?? "";
}

/** Imita o endpoint generateContent do Gemini. Quem "pensa" é a função `brain`. */
export class FakeGemini {
  readonly requests: GeminiRequest[] = [];
  brain: Brain = () => say("ok");
  /** Quantas conexões seguidas ainda vão cair sem resposta. */
  drops = 0;
  private server!: Server;

  async start(): Promise<string> {
    this.server = createServer(async (req, res) => {
      const body = await readJson(req);
      if (this.drops > 0) {
        this.drops--;
        req.socket.destroy();
        return;
      }
      const request: GeminiRequest = {
        model: req.url!.match(/models\/([^:/]+):generateContent/)?.[1] ?? "",
        system: body.systemInstruction?.parts?.[0]?.text ?? "",
        contents: body.contents,
        tools: body.tools?.[0]?.functionDeclarations?.map((f: { name: string }) => f.name) ?? [],
      };
      this.requests.push(request);
      const problem = findProtocolError(request.contents);
      const result = problem ? 400 : await this.brain(request);
      const [status, answer] =
        typeof result === "number"
          ? [result, { error: { code: result, message: problem ?? "erro simulado", status: "SIMULADO" } }]
          : [200, { candidates: [{ content: { role: "model", parts: result }, finishReason: "STOP" }] }];
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer));
    });
    return listen(this.server);
  }

  stop(): void {
    this.server.close();
    this.server.closeAllConnections();
  }
}

/** Regras do Gemini que um simulador permissivo deixaria passar. */
function findProtocolError(contents: Content[]): string | null {
  if (contents[0]?.role !== "user" || contents.at(-1)?.role !== "user") return "deve começar e terminar com user";
  for (const [i, content] of contents.entries()) {
    if (i > 0 && content.role === contents[i - 1]!.role) return "papéis repetidos";
    for (const { functionCall, thoughtSignature } of content.parts ?? []) {
      if (!functionCall) continue;
      if (!thoughtSignature) return "faltou a assinatura";
      const answered = contents[i + 1]?.parts?.some((p) => p.functionResponse?.id === functionCall.id);
      if (!answered) return "chamada sem resposta";
    }
  }
  return null;
}
