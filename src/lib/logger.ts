import { pino, type Logger } from "pino";

export type { Logger };

export function createLogger(level: string): Logger {
  const pretty = process.stdout.isTTY ? { transport: { target: "pino-pretty" } } : {};
  return pino({ level, ...pretty, serializers: { err: serializeError } });
}

/**
 * Os erros das APIs trazem o pedido inteiro, com e-mail, telefone e assunto do cliente.
 * Fica só o que ajuda a entender a falha.
 */
export function serializeError(err: unknown): unknown {
  if (!(err instanceof Error)) return err;
  const { code, status } = err as { code?: unknown; status?: unknown };
  return { type: err.name, message: redact(err.message), stack: redact(err.stack ?? ""), code, status };
}

function redact(text: string): string {
  return text.replace(/[^\s"'<>:,]+@[^\s"'<>,]+/g, "[e-mail]").replace(/(?<!\d)\d{10,15}(?!\d)/g, "[número]");
}

/** Para os logs não guardarem o telefone inteiro do cliente. */
export function maskPhone(phone: string): string {
  return `${phone.slice(0, 4)}*****${phone.slice(-4)}`;
}
