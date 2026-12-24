import { createServer, type Server, type ServerResponse } from "node:http";
import { listen, readJson } from "./http.js";

/** Imita os endpoints de envio e de download de mídia da Evolution. */
export class FakeEvolution {
  sent: { number: string; text: string; id: string }[] = [];
  /** Quantos envios seguidos ainda vão falhar. */
  failures = 0;
  /** Envia, mas devolve uma resposta que o bot não entende. */
  garbled = false;
  /** Roda depois de "enviar", antes de responder ao bot. */
  beforeResponse: (id: string) => Promise<void> = async () => {};
  /** O que o download de mídia devolve; null simula uma falha. */
  media: { base64: string; mimetype: string } | null = null;
  readonly downloads: any[] = [];
  /** null: a instância ainda não foi criada. "open": alguém leu o QR code. */
  state: "close" | "connecting" | "open" | null = null;
  webhook: any = null;
  private server!: Server;

  async start(): Promise<string> {
    this.server = createServer(async (req, res) => {
      const body = await readJson(req);
      if (req.url!.startsWith("/chat/getBase64FromMediaMessage/")) {
        this.downloads.push(body.message);
        res.writeHead(this.media ? 201 : 400, { "content-type": "application/json" });
        res.end(JSON.stringify(this.media ?? {}));
        return;
      }
      if (/^\/(instance|webhook)\//.test(req.url!)) return this.setup(req.url!, body, res);
      const { number, text } = body;
      if (this.failures > 0) {
        this.failures--;
        res.writeHead(500).end("{}");
        return;
      }
      const id = `BOT${this.sent.length + 1}`;
      this.sent.push({ number, text, id });
      await this.beforeResponse(id);
      res.writeHead(201, { "content-type": "application/json" });
      if (this.garbled) return res.end("{}");
      res.end(JSON.stringify({ key: { id, fromMe: true }, messageTimestamp: Math.floor(Date.now() / 1000) }));
    });
    return listen(this.server);
  }

  /** A criação da instância, o webhook e o QR code. */
  private setup(url: string, body: any, res: ServerResponse): void {
    const send = (status: number, answer: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer));
    };
    if (url === "/instance/create") {
      this.state = "close";
      return send(201, {});
    }
    if (this.state === null) return send(404, {});
    if (url.startsWith("/webhook/set/")) {
      this.webhook = body.webhook;
      return send(201, {});
    }
    if (url.startsWith("/instance/connect/") && this.state !== "open") {
      this.state = "connecting";
      return send(200, { code: "2@codigo-simulado,abc,def" });
    }
    send(200, { instance: { state: this.state } });
  }

  stop(): void {
    this.server.close();
    this.server.closeAllConnections();
  }
}
