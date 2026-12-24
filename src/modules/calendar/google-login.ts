import { randomBytes } from "node:crypto";
import { auth } from "@googleapis/calendar";
import type { Env } from "../../config/env.js";
import { GOOGLE_SCOPES } from "./google.client.js";

type LoginConfig = Pick<Env, "GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET">;

export interface GoogleLogin {
  /** Onde a pessoa entra com a conta dona da agenda. */
  url: string;
  /** Confere se o endereço de volta é a resposta deste login. Lança um erro se o Google recusou. */
  readCode(address: string): string | null;
  /** Troca o código pelo acesso permanente, o GOOGLE_REFRESH_TOKEN. */
  finish(code: string): Promise<string>;
}

/** `simulatorUrl` troca o Google pelo simulador. */
export async function startGoogleLogin(config: LoginConfig, redirectUri: string, simulatorUrl?: string): Promise<GoogleLogin> {
  const client = new auth.OAuth2({
    clientId: config.GOOGLE_CLIENT_ID,
    clientSecret: config.GOOGLE_CLIENT_SECRET,
    redirectUri,
    ...(simulatorUrl && { endpoints: { oauth2TokenUrl: `${simulatorUrl}/token` } }),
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
  return {
    url,
    readCode(address) {
      const params = URL.canParse(address, redirectUri) ? new URL(address, redirectUri).searchParams : null;
      if (params?.get("state") !== state) return null;
      if (params.get("error")) throw new Error(`O Google recusou: ${params.get("error")}`);
      return params.get("code");
    },
    async finish(code) {
      const { tokens } = await client.getToken({ code, codeVerifier });
      if (!tokens.refresh_token) throw new Error("O Google não devolveu o acesso permanente. Tente de novo.");
      const granted = tokens.scope?.split(" ") ?? [];
      if (GOOGLE_SCOPES.some((scope) => !granted.includes(scope))) {
        throw new Error("Faltou uma permissão. Tente de novo e marque todas as caixas na tela do Google.");
      }
      return tokens.refresh_token;
    },
  };
}
