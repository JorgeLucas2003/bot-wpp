// Abre o login do Google e grava o GOOGLE_REFRESH_TOKEN no .env.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { updateEnvFile } from "../src/config/env-file.js";
import { loadEnv } from "../src/config/env.js";
import { startGoogleLogin } from "../src/modules/calendar/google-login.js";

async function main(): Promise<void> {
  const env = loadEnv();
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    throw new Error("Preencha GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET no .env antes.");
  }

  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const login = await startGoogleLogin(env, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  console.log(`Abra este endereço no navegador e entre com a conta dona da agenda:\n\n${login.url}\n`);
  console.log(
    "Se o bot está em outro computador, a última página vai dar erro. É esperado:\n" +
      "copie o endereço dela, que começa com http://127.0.0.1, cole aqui e aperte Enter.\n",
  );

  const code = await new Promise<string>((resolve, reject) => {
    /** Devolve false se o endereço não é a resposta deste login. */
    const finish = (address: string): boolean => {
      try {
        const received = login.readCode(address);
        if (!received) return false;
        resolve(received);
      } catch (error) {
        reject(error);
      }
      return true;
    };
    createInterface({ input: process.stdin }).on("line", (line) => {
      if (line.trim() && !finish(line.trim())) console.log("Esse endereço não serve. Copie o endereço inteiro da última página.");
    });
    server.on("request", (req, res) => {
      const valid = finish(req.url!);
      res.writeHead(valid ? 200 : 404, { "content-type": "text/plain; charset=utf-8" });
      res.end(valid ? "Pronto. Pode fechar esta aba e voltar ao terminal." : "");
    });
  }).finally(() => server.close());

  updateEnvFile({ GOOGLE_REFRESH_TOKEN: await login.finish(code) });
  console.log("Agenda conectada. Confira com: npm run google:check");
}

main().then(
  () => process.exit(0),
  (error: Error) => {
    console.error(error.message);
    process.exit(1);
  },
);
