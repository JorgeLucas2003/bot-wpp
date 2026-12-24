import { createServer, type Server } from "node:http";
import { GOOGLE_SCOPES } from "../src/modules/calendar/google.client.js";
import { listen, readJson, readText } from "./http.js";

interface StoredEvent {
  id: string;
  status: "confirmed" | "cancelled";
  summary: string;
  start: { dateTime: string };
  end: { dateTime: string };
  attendees?: { email: string }[];
  hangoutLink?: string;
}

/** Imita as partes do Google Calendar que o bot usa: token, freeBusy e eventos. */
export class FakeGoogle {
  readonly events = new Map<string, StoredEvent>();
  /** Próxima criação: "before" falha sem criar; "after" cria, mas a resposta se perde. */
  failNextCreate: "before" | "after" | null = null;
  /** Próxima mudança ou exclusão: "before" falha sem fazer; "after" faz, mas a resposta se perde. */
  failNextChange: "before" | "after" | null = null;
  /** Recusa a leitura de eventos. */
  unavailable = false;
  calendarError: string | null = null;
  /** As caixas que a pessoa marcou na tela de login. */
  grantedScopes = GOOGLE_SCOPES;
  private server!: Server;

  async start(): Promise<string> {
    this.server = createServer(async (req, res) => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const fail = (status: number, reason: string) =>
        send(status, { error: { code: status, message: reason, errors: [{ reason }] } });

      const url = new URL(req.url!, "http://localhost");
      if (url.pathname === "/token") {
        const login = new URLSearchParams(await readText(req)).get("grant_type") === "authorization_code";
        return send(200, {
          access_token: "simulado",
          expires_in: 3600,
          token_type: "Bearer",
          ...(login && { refresh_token: "acesso-simulado", scope: this.grantedScopes.join(" ") }),
        });
      }
      if (req.headers.authorization !== "Bearer simulado") return fail(401, "authError");

      if (url.pathname === "/calendar/v3/freeBusy") {
        const { timeMin, timeMax, items } = await readJson(req);
        const result = this.calendarError
          ? { errors: [{ reason: this.calendarError }], busy: [] }
          : { busy: this.busyBetween(timeMin, timeMax) };
        return send(200, { calendars: { [items[0].id]: result } });
      }

      const match = url.pathname.match(/^\/calendar\/v3\/calendars\/[^/]+\/events(?:\/([^/]+))?$/);
      if (!match) return fail(404, "notFound");

      if (req.method === "POST") {
        const body = await readJson(req);
        if (this.failNextCreate === "before") {
          this.failNextCreate = null;
          return fail(500, "backendError");
        }
        if (!/^[a-v0-9]{5,1024}$/.test(body.id)) return fail(400, "invalid");
        if (this.events.has(body.id)) return fail(409, "duplicate");
        const wantsMeet = url.searchParams.get("conferenceDataVersion") === "1" && body.conferenceData?.createRequest;
        const event: StoredEvent = {
          ...body,
          status: "confirmed",
          ...(wantsMeet && { hangoutLink: `https://meet.google.com/sim-${body.id.slice(0, 4)}-ado` }),
        };
        this.events.set(event.id, event);
        if (this.failNextCreate === "after") {
          this.failNextCreate = null;
          return fail(500, "backendError");
        }
        return send(200, event);
      }

      if (this.unavailable) return fail(403, "forbidden");
      const event = this.events.get(match[1] ?? "");
      if (!event) return fail(404, "notFound");
      if (req.method === "DELETE" || req.method === "PATCH") {
        const changes = req.method === "PATCH" ? await readJson(req) : { status: "cancelled" };
        if (event.status === "cancelled") return fail(410, "deleted");
        const failure = this.failNextChange;
        this.failNextChange = null;
        if (failure === "before") return fail(403, "forbidden");
        Object.assign(event, changes);
        if (failure === "after") return fail(403, "forbidden");
        if (req.method === "PATCH") return send(200, event);
        res.writeHead(204).end();
        return;
      }
      return send(200, event);
    });
    return listen(this.server);
  }

  /** Um compromisso criado à mão na agenda. */
  addEvent(summary: string, start: Date, end: Date): void {
    const id = `manual${this.events.size}`;
    this.events.set(id, {
      id,
      summary,
      status: "confirmed",
      start: { dateTime: start.toISOString() },
      end: { dateTime: end.toISOString() },
    });
  }

  move(id: string, start: Date, end: Date): void {
    Object.assign(this.events.get(id)!, {
      start: { dateTime: start.toISOString() },
      end: { dateTime: end.toISOString() },
    });
  }

  cancel(id: string): void {
    this.events.get(id)!.status = "cancelled";
  }

  active(): StoredEvent[] {
    return [...this.events.values()].filter((e) => e.status === "confirmed");
  }

  stop(): void {
    this.server.close();
    this.server.closeAllConnections();
  }

  private busyBetween(timeMin: string, timeMax: string) {
    return this.active()
      .map((e) => ({ start: e.start.dateTime, end: e.end.dateTime }))
      .filter((e) => new Date(e.start) < new Date(timeMax) && new Date(e.end) > new Date(timeMin));
  }
}
