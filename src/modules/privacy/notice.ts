import type { Env } from "../../config/env.js";

export const DEFAULT_PRIVACY_NOTICE =
  "_Sou uma assistente virtual e uso a inteligência artificial do Google, que processa suas mensagens, áudios, imagens e documentos. " +
  "Guardamos esta conversa e os dados que você informar para atender você e marcar reuniões{prazo}. Para pedir a exclusão dos seus dados, é só escrever aqui._";

/** O texto que o cliente recebe, uma vez só, junto da primeira resposta. Vazio: sem aviso. */
export function privacyNotice(env: Pick<Env, "PRIVACY_NOTICE" | "PRIVACY_POLICY_URL" | "DATA_RETENTION_DAYS">): string {
  if (!env.PRIVACY_NOTICE) return "";
  const days = env.DATA_RETENTION_DAYS;
  const text = env.PRIVACY_NOTICE.replaceAll("{prazo}", days > 0 ? `, por até ${days} dias` : "");
  return env.PRIVACY_POLICY_URL ? `${text}\nPolítica de privacidade: ${env.PRIVACY_POLICY_URL}` : text;
}
