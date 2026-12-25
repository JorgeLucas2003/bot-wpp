import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, type App } from "../src/app.js";
import { parseEnv, type Env } from "../src/config/env.js";
import { createDb, type Db } from "../src/db/client.js";
import { createLogger } from "../src/lib/logger.js";
import { GeminiClient } from "../src/modules/ai/gemini.client.js";
import { BookingService } from "../src/modules/calendar/booking.service.js";
import { GoogleCalendarClient } from "../src/modules/calendar/google.client.js";
import { FakeEvolution } from "./fake-evolution.js";
import { FakeGemini } from "./fake-gemini.js";
import { FakeGoogle } from "./fake-google.js";

const PRISMA_CLI = join(import.meta.dirname, "../node_modules/prisma/build/index.js");
const SECRET = "segredo-de-teste-123";

export interface Harness extends App {
  env: Env;
  db: Db;
  evolution: FakeEvolution;
  google: FakeGoogle;
  gemini: FakeGemini;
  booking: BookingService;
  /** Novo processo do bot sobre o mesmo banco, para simular um reinício. */
  restart(): Promise<App>;
  post(body: unknown, secret?: string): Promise<number>;
  close(): Promise<void>;
}

export const ADMIN = "5581900000099";

export interface HarnessOptions {
  /** "none": resposta fixa. "fake": IA simulada. "real": o Gemini de verdade, com a chave em `env`. */
  ai?: "none" | "fake" | "real";
  /** false simula o bot antes de a agenda ser conectada. */
  calendar?: boolean;
  businessInfo?: string;
  logLevel?: string;
}

/** O bot de verdade, com banco temporário e as APIs externas simuladas. */
export async function createHarness(
  overrides: Record<string, string> = {},
  { ai = "none", calendar = true, businessInfo = "", logLevel = "silent" }: HarnessOptions = {},
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "bot-wpp-"));
  const url = `file:${join(dir, "test.db")}`;
  execFileSync(process.execPath, [PRISMA_CLI, "migrate", "deploy"], {
    env: { ...process.env, DATABASE_URL: url },
    stdio: "pipe",
  });

  const evolution = new FakeEvolution();
  const google = new FakeGoogle();
  const fakeGemini = new FakeGemini();
  const env = parseEnv({
    DATABASE_URL: url,
    EVOLUTION_API_URL: await evolution.start(),
    EVOLUTION_API_KEY: "chave",
    EVOLUTION_INSTANCE: "escritorio",
    WEBHOOK_SECRET: SECRET,
    ALLOWED_PHONES: "*",
    ADMIN_WHATSAPP: ADMIN,
    ...(ai === "fake" && { GEMINI_API_KEY: "simulado" }),
    GOOGLE_CLIENT_ID: "simulado",
    GOOGLE_CLIENT_SECRET: "simulado",
    GOOGLE_REFRESH_TOKEN: "simulado",
    ...overrides,
  });
  const log = createLogger(logLevel);
  const db = createDb(url);
  const booking = new BookingService(db, new GoogleCalendarClient(env, await google.start()), env, log);
  const geminiUrl = await fakeGemini.start();
  const gemini = ai === "none" ? null : ai === "fake" ? new GeminiClient(env, geminiUrl, [10, 10, 10]) : new GeminiClient(env);
  const start = () => createApp({ env, db, log, gemini, booking: calendar ? booking : null, businessInfo });
  const apps = [start()];
  const app = apps[0]!;

  return {
    ...app,
    env,
    db,
    evolution,
    google,
    gemini: fakeGemini,
    booking,
    async restart() {
      await apps.at(-1)!.conversation.stop();
      const next = start();
      apps.push(next);
      return next;
    },
    async post(body, secret = SECRET) {
      const response = await app.server.inject({
        method: "POST",
        url: "/webhook/evolution",
        headers: { "x-webhook-secret": secret },
        payload: body as object,
      });
      return response.statusCode;
    },
    async close() {
      for (const a of apps) {
        await a.server.close();
        await a.conversation.stop();
      }
      evolution.stop();
      google.stop();
      fakeGemini.stop();
      await db.$disconnect();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
