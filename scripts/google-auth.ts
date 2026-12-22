// Abre o login do Google e grava o GOOGLE_REFRESH_TOKEN no .env.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { auth } from "@googleapis/calendar";
import { loadEnv } from "../src/config/env.js";
import { GOOGLE_SCOPES } from "../src/modules/calendar/google.client.js";

function saveToEnv(name: string, value: string): void {
  const content = existsSync(".env") ? readFileSync(".env", "utf8") : "";
  const line = `${name}=${value}`;
  const pattern = new RegExp(`^${name}=.*$`, "m");
  writeFileSync(".env", pattern.test(content) ? content.replace(pattern, () => line) : `${content.trimEnd()}\n${line}\n`);
}

async function main(): Promise<void> {
  const env = loadEnv();
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    throw new Error("Preencha GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET no .env antes.");
  }

  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = new auth.OAuth2({
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
    redirectUri,
  });
  const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();
  const state = randomBytes(16).toString("hex");
  const url = client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: GOOGLE_SCOPES,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256" as never,
  });
  console.log(`Abra este endereço no navegador e entre com a conta dona da agenda:\n\n${url}\n`);

  const code = await new Promise<string>((resolve, reject) => {
    server.on("request", (req, res) => {
      const params = new URL(req.url!, redirectUri).searchParams;
      const error = params.get("error");
      const received = params.get("code");
      const valid = params.get("state") === state && (error || received);
      res.writeHead(valid ? 200 : 404, { "content-type": "text/plain; charset=utf-8" });
      res.end(valid ? "Pronto. Pode fechar esta aba e voltar ao terminal." : "");
      if (!valid) return;
      if (error) reject(new Error(`O Google recusou: ${error}`));
      else resolve(received!);
    });
  }).finally(() => server.close());

  const { tokens } = await client.getToken({ code, codeVerifier });
  if (!tokens.refresh_token) throw new Error("O Google não devolveu o refresh token. Rode o comando de novo.");
  const granted = tokens.scope?.split(" ") ?? [];
  if (GOOGLE_SCOPES.some((scope) => !granted.includes(scope))) {
    throw new Error("Faltou uma permissão. Rode de novo e marque todas as caixas na tela do Google.");
  }
  saveToEnv("GOOGLE_REFRESH_TOKEN", tokens.refresh_token);
  console.log("Agenda conectada. Confira com: npm run google:check");
}

main().then(
  () => process.exit(0),
  (error: Error) => {
    console.error(error.message);
    process.exit(1);
  },
);
