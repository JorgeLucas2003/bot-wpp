import { DateTime } from "luxon";
import { schedule } from "node-cron";

/** Agenda um trabalho repetido e devolve a função que o para. */
export function repeat(cron: string, run: () => Promise<unknown>): () => Promise<void> {
  const task = schedule(cron, () => run());
  return async () => {
    await task.destroy();
  };
}

/** Mensagens que o cliente não está esperando só saem das 8h às 20h. */
export function isPoliteHour(now: Date, timezone: string): boolean {
  const { hour } = DateTime.fromJSDate(now, { zone: timezone });
  return hour >= 8 && hour < 20;
}

/** Quando uma mensagem falhou, mas pode ter saído, é melhor faltar do que repetir. */
export const maybeSent = (error: unknown) => (error as Error).name === "TimeoutError";
