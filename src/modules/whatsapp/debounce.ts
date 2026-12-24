import type { Logger } from "../../lib/logger.js";

/**
 * Espera a pessoa parar de digitar: cada mensagem reinicia a contagem.
 * Para a mesma chave, `run` nunca executa duas vezes ao mesmo tempo.
 */
export class Debouncer {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly running = new Map<string, Promise<void>>();

  constructor(
    private readonly delayMs: number,
    private readonly run: (key: string) => Promise<void>,
    private readonly log: Logger,
  ) {}

  schedule(key: string, delayMs = this.delayMs): void {
    clearTimeout(this.timers.get(key));
    this.timers.set(key, setTimeout(() => this.fire(key), delayMs));
  }

  isScheduled(key: string): boolean {
    return this.timers.has(key);
  }

  /** Espera até não haver nada agendado nem em andamento. */
  async idle(): Promise<void> {
    while (this.timers.size > 0 || this.running.size > 0) {
      await Promise.all(this.running.values());
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  /** Cancela o que ainda não começou e espera o que está em andamento. */
  async stop(): Promise<void> {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.all(this.running.values());
  }

  private fire(key: string): void {
    this.timers.delete(key);
    const previous = this.running.get(key) ?? Promise.resolve();
    const current = previous
      .then(() => this.run(key))
      .catch((err) => this.log.error({ err }, "falha ao responder; tento de novo na próxima mensagem ou ao reiniciar"))
      .finally(() => {
        if (this.running.get(key) === current) this.running.delete(key);
      });
    this.running.set(key, current);
  }
}
