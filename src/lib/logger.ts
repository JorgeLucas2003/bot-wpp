import { pino, type Logger } from "pino";

export type { Logger };

export function createLogger(level: string): Logger {
  const pretty = process.stdout.isTTY ? { transport: { target: "pino-pretty" } } : {};
  return pino({ level, ...pretty });
}

/** Para os logs não guardarem o telefone inteiro do cliente. */
export function maskPhone(phone: string): string {
  return `${phone.slice(0, 4)}*****${phone.slice(-4)}`;
}
