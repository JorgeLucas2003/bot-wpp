import { readFileSync } from "node:fs";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import { checkEnv, type Env } from "../config/env.js";
import { startGoogleLogin, type GoogleLogin } from "../modules/calendar/google-login.js";
import { GoogleCalendarClient, isGoogleConfigured } from "../modules/calendar/google.client.js";
import { EvolutionClient, EvolutionError } from "../modules/whatsapp/evolution.client.js";
import { connectionState, prepareInstance, requestQrCode } from "../modules/whatsapp/setup.js";
import { qrCodeSvg } from "./qr-code.js";
import { Settings, withPhones } from "./settings.js";

interface PanelOptions {
  /** Onde estão o .env e o negocio.md. */
  dir: string;
  port: number;
  /** Troca o Google pelo simulador. */
  googleUrl?: string;
}

const PAGES = join(import.meta.dirname, "../../painel");
const FILES: Record<string, string> = { "index.html": "text/html", "painel.css": "text/css", "painel.js": "text/javascript" };

const changesSchema = z.record(z.string(), z.string().max(2000));
const businessSchema = z.object({
  name: z.string().trim().min(1).max(120),
  about: z.string().max(4000),
  sections: z.array(z.object({ title: z.string().max(120), text: z.string().max(8000) })).max(20),
});

/**
 * O painel de configuração. Não tem senha: só atende este computador, e as travas abaixo
 * impedem que outro site aberto no mesmo navegador fale com ele.
 */
export function createPanel({ dir, port, googleUrl }: PanelOptions): FastifyInstance {
  const settings = new Settings(dir);
  const server = Fastify({ bodyLimit: 512 * 1024 });
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  let login: GoogleLogin | null = null;
  /** Por que o último login não deu certo. A página mostra uma vez. */
  let loginError = "";

  server.addHook("onRequest", async (request, reply) => {
    reply.headers({
      "content-security-policy": "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    });
    // Um site pode apontar o próprio domínio para 127.0.0.1; o cabeçalho Host o denuncia.
    if (!hosts.includes(request.headers.host ?? "")) return reply.code(403).send({ error: "Abra pelo endereço mostrado no terminal." });
    // Outro site não consegue mandar este cabeçalho sem a permissão que o painel nunca dá.
    if (request.method !== "GET" && request.headers["x-painel"] !== "1") return reply.code(403).send({ error: "Pedido recusado." });
  });

  server.setErrorHandler((error, _, reply) => {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: "Confira os campos: algum está vazio ou grande demais." });
    return reply.code(500).send({ error: explain(error) });
  });

  /** O .env completo e certo, ou um erro que diz o que falta. */
  const ready = (fields: (keyof Env)[]): Env => {
    const raw = settings.raw();
    const { env, issues } = checkEnv(raw);
    if (env) return env;
    const blocking = issues.find((i) => fields.includes(i.field as keyof Env));
    // Os telefones são de outra etapa e não impedem esta.
    const partial = checkEnv(withPhones(raw)).env;
    if (blocking || !partial) throw new Error(`Confira ${(blocking ?? issues[0]!).field} no arquivo .env: ${(blocking ?? issues[0]!).message}.`);
    return partial;
  };

  for (const [file, type] of Object.entries(FILES)) {
    server.get(file === "index.html" ? "/" : `/${file}`, async (request, reply) => {
      if (file === "index.html" && new URL(request.url, "http://painel").searchParams.has("state")) return finishLogin(request.url, reply);
      return reply.type(`${type}; charset=utf-8`).send(readFileSync(join(PAGES, file)));
    });
  }

  /** O Google devolve a pessoa para a página inicial, com o código no endereço. */
  async function finishLogin(address: string, reply: { redirect(url: string): unknown }): Promise<unknown> {
    let result = "erro";
    loginError = "Este login já não vale. Clique em conectar outra vez.";
    try {
      const code = login?.readCode(address);
      if (code) {
        settings.saveGoogleToken(await login!.finish(code));
        login = null;
        loginError = "";
        result = "ok";
      }
    } catch (error) {
      loginError = explain(error);
    }
    return reply.redirect(`/?agenda=${result}#agenda`);
  }

  server.get("/api/estado", async () => ({ ...settings.view(), botRunning: await isBotRunning(settings.raw().PORT || "3000") }));

  server.post("/api/configuracao", async (request, reply) => {
    const issues = settings.save(changesSchema.parse(request.body));
    return issues.length > 0 ? reply.code(422).send({ issues }) : { saved: true };
  });

  server.post("/api/escritorio", async (request) => {
    settings.saveBusiness(businessSchema.parse(request.body));
    return { saved: true };
  });

  server.get("/api/whatsapp", async () => {
    const env = ready(["EVOLUTION_API_URL", "EVOLUTION_API_KEY", "EVOLUTION_INSTANCE"]);
    return { connected: (await connectionState(new EvolutionClient(env), env)) === "open" };
  });

  server.post("/api/whatsapp/preparar", async () => {
    const env = ready(["EVOLUTION_API_URL", "EVOLUTION_API_KEY", "EVOLUTION_INSTANCE", "WEBHOOK_URL", "WEBHOOK_SECRET"]);
    await prepareInstance(new EvolutionClient(env), env);
    return { ready: true };
  });

  server.post("/api/whatsapp/qr", async () => {
    const env = ready(["EVOLUTION_API_URL", "EVOLUTION_API_KEY", "EVOLUTION_INSTANCE"]);
    const { connected, code } = await requestQrCode(new EvolutionClient(env), env);
    return { connected, svg: !connected && code ? qrCodeSvg(code) : null };
  });

  server.get("/api/agenda", async () => {
    const error = loginError;
    loginError = "";
    const raw = settings.raw();
    if (!raw.GOOGLE_REFRESH_TOKEN) return { connected: false, error };
    const env = ready(["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_CALENDAR_ID", "TIMEZONE"]);
    if (!isGoogleConfigured(env)) return { connected: false, error };
    const now = new Date();
    try {
      await new GoogleCalendarClient(env, googleUrl).busy({ start: now, end: new Date(now.getTime() + 3_600_000) });
      return { connected: true, error };
    } catch (err) {
      return { connected: false, error: `O Google não deixou ler a agenda (${explain(err)}). Conecte de novo.` };
    }
  });

  server.post("/api/agenda/entrar", async () => {
    const env = ready(["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]);
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) throw new Error("Preencha antes o ID e a senha do cliente do Google.");
    login = await startGoogleLogin(env, `http://127.0.0.1:${port}`, googleUrl);
    return { url: login.url };
  });

  return server;
}

async function isBotRunning(port: string): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}

function explain(error: unknown): string {
  if (error instanceof EvolutionError) {
    return error.status === 401 ? "A Evolution recusou a senha. Ela foi ligada com outra EVOLUTION_API_KEY: rode npm run evolution:up de novo." : `A Evolution respondeu com o erro ${error.status}.`;
  }
  const message = error instanceof Error ? error.message : String(error);
  return message === "fetch failed" ? "A Evolution não está no ar. Abra o Docker Desktop e rode npm run evolution:up." : message;
}
