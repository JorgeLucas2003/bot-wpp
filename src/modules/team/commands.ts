export type Command =
  | { kind: "ajuda" }
  | { kind: "agenda"; day: "hoje" | "amanhã" }
  /** `target`: parte do telefone ou do nome; vazio se a pessoa só escreveu "religar". */
  | { kind: "religar"; target: string };

export const plain = (text: string) => text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").trim();

/**
 * Lê um comando da equipe, ou null se for uma mensagem comum. A mensagem inteira tem de ser o comando:
 * o que o próprio bot manda também passa por aqui e não pode parecer um.
 */
export function parseCommand(text: string): Command | null {
  if (text.includes("\n") || text.length > 80) return null;
  const command = plain(text).replace(/[\s.!?]+$/, "");
  if (command === "ajuda" || command === "comandos") return { kind: "ajuda" };
  if (command === "hoje") return { kind: "agenda", day: "hoje" };
  if (command === "amanha") return { kind: "agenda", day: "amanhã" };
  const [, target] = command.match(/^religar(?:\s+(.+))?$/) ?? [null, undefined];
  return command.startsWith("religar") && (target || command === "religar") ? { kind: "religar", target: target ?? "" } : null;
}

/** O telefone do cliente, quando a pessoa respondeu a um aviso do bot. */
export function phoneInAlert(quoted: string | undefined): string | null {
  // A linha inteira: o nome e a mensagem do cliente também vão no aviso, e ele escolhe o que escreve.
  return quoted?.match(/^Conversa: https:\/\/wa\.me\/(\d+)$/m)?.[1] ?? null;
}
