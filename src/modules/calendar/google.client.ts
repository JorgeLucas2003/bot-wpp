import { auth, calendar, type calendar_v3 } from "@googleapis/calendar";
import { DateTime } from "luxon";
import type { Env } from "../../config/env.js";
import type { Interval } from "./slots.js";

// O mínimo necessário: criar, mudar e ler eventos, e saber o que está ocupado.
export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.freebusy",
];

type GoogleConfig = Pick<
  Env,
  "GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET" | "GOOGLE_REFRESH_TOKEN" | "GOOGLE_CALENDAR_ID" | "TIMEZONE"
>;

interface NewEvent extends Interval {
  id: string;
  subject: string;
  attendeeName: string;
  attendeeEmail: string;
}

export interface CalendarEvent extends Interval {
  meetUrl: string | null;
}

export function isGoogleConfigured(config: GoogleConfig): boolean {
  return Boolean(config.GOOGLE_CLIENT_ID && config.GOOGLE_CLIENT_SECRET && config.GOOGLE_REFRESH_TOKEN);
}

const GREEN = "10"; // "Manjericão", na paleta de eventos do Google

const isGone = (error: unknown) => [404, 410].includes((error as { status?: number }).status ?? 0);

export class GoogleCalendarClient {
  private readonly api: calendar_v3.Calendar;
  private readonly calendarId: string;
  private readonly timezone: string;

  /** `simulatorUrl` troca o Google pelo simulador. */
  constructor(config: GoogleConfig, simulatorUrl?: string) {
    const oauth = new auth.OAuth2({
      clientId: config.GOOGLE_CLIENT_ID,
      clientSecret: config.GOOGLE_CLIENT_SECRET,
      ...(simulatorUrl && { endpoints: { oauth2TokenUrl: `${simulatorUrl}/token` } }),
    });
    oauth.setCredentials({ refresh_token: config.GOOGLE_REFRESH_TOKEN });
    this.api = calendar({
      version: "v3",
      auth: oauth,
      timeout: 20_000,
      ...(simulatorUrl && { rootUrl: `${simulatorUrl}/` }),
    });
    this.calendarId = config.GOOGLE_CALENDAR_ID;
    this.timezone = config.TIMEZONE;
  }

  async busy(range: Interval): Promise<Interval[]> {
    const { data } = await this.api.freebusy.query({
      requestBody: {
        timeMin: range.start.toISOString(),
        timeMax: range.end.toISOString(),
        items: [{ id: this.calendarId }],
      },
    });
    const result = data.calendars?.[this.calendarId];
    // Sem isto, uma agenda inacessível pareceria uma agenda toda livre.
    if (!result || result.errors?.length) {
      throw new Error(`Não consegui ler a agenda: ${result?.errors?.[0]?.reason ?? "sem resposta"}`);
    }
    return (result.busy ?? []).map((b) => ({ start: new Date(b.start!), end: new Date(b.end!) }));
  }

  async create(event: NewEvent): Promise<CalendarEvent> {
    const { data } = await this.api.events.insert({
      calendarId: this.calendarId,
      conferenceDataVersion: 1,
      sendUpdates: "all", // o cliente recebe o convite por e-mail
      requestBody: {
        id: event.id,
        summary: event.subject,
        start: { dateTime: event.start.toISOString(), timeZone: this.timezone },
        end: { dateTime: event.end.toISOString(), timeZone: this.timezone },
        attendees: [{ email: event.attendeeEmail, displayName: event.attendeeName }],
        conferenceData: {
          createRequest: { requestId: event.id, conferenceSolutionKey: { type: "hangoutsMeet" } },
        },
      },
    });
    return this.toEvent(data);
  }

  /** Devolve null se o evento não existe ou foi apagado. */
  async get(eventId: string): Promise<CalendarEvent | null> {
    try {
      const { data } = await this.api.events.get({ calendarId: this.calendarId, eventId });
      return data.status === "cancelled" ? null : this.toEvent(data);
    } catch (error) {
      if (isGone(error)) return null;
      throw error;
    }
  }

  /** Muda o horário. O link do Meet continua o mesmo, e o convidado é avisado por e-mail. */
  async move(eventId: string, { start, end }: Interval): Promise<CalendarEvent> {
    // `date: null` desfaz um evento que alguém tenha transformado em dia inteiro.
    const time = (at: Date) => ({ dateTime: at.toISOString(), timeZone: this.timezone, date: null });
    const { data } = await this.api.events.patch({
      calendarId: this.calendarId,
      eventId,
      sendUpdates: "all",
      requestBody: { start: time(start), end: time(end) },
    });
    return this.toEvent(data);
  }

  /** Pinta de verde na agenda do escritório a reunião de quem confirmou a presença. O convidado não é avisado. */
  async markAttendance(eventId: string, confirmed: boolean): Promise<void> {
    await this.api.events.patch({
      calendarId: this.calendarId,
      eventId,
      sendUpdates: "none",
      requestBody: { colorId: confirmed ? GREEN : null },
    });
  }

  /** Apaga o evento, e o convidado é avisado por e-mail. Se ele já não existe, não há o que fazer. */
  async remove(eventId: string): Promise<void> {
    try {
      await this.api.events.delete({ calendarId: this.calendarId, eventId, sendUpdates: "all" });
    } catch (error) {
      if (!isGone(error)) throw error;
    }
  }

  private toEvent(data: calendar_v3.Schema$Event): CalendarEvent {
    // Se alguém transformar a reunião em evento de dia inteiro, vem `date`, sem fuso, em vez de `dateTime`.
    const read = (time?: calendar_v3.Schema$EventDateTime) =>
      DateTime.fromISO((time?.dateTime ?? time?.date)!, { zone: this.timezone }).toJSDate();
    return { start: read(data.start), end: read(data.end), meetUrl: data.hangoutLink ?? null };
  }
}
