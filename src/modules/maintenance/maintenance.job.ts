import { existsSync } from "node:fs";
import { join } from "node:path";
import { DateTime } from "luxon";
import { schedule } from "node-cron";
import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import type { Logger } from "../../lib/logger.js";
import { purgeOld } from "../privacy/erase.js";
import { backup, pruneBackups } from "./backup.js";

const EVERY_NIGHT = "30 3 * * *";

type MaintenanceConfig = Pick<Env, "BACKUP_DIR" | "BACKUP_KEEP_DAYS" | "DATA_RETENTION_DAYS" | "TIMEZONE">;

/** Uma vez por dia, apaga os dados vencidos e guarda uma cópia do banco. */
export class MaintenanceJob {
  constructor(
    private readonly db: Db,
    private readonly config: MaintenanceConfig,
    private readonly log: Logger,
  ) {}

  /** Devolve a função que para o agendamento. */
  start(): () => Promise<void> {
    const task = schedule(EVERY_NIGHT, () => this.run(), { timezone: this.config.TIMEZONE });
    return async () => {
      await task.destroy();
    };
  }

  /** Pode rodar várias vezes no mesmo dia: a cópia diária só é feita uma vez. */
  async run(now = new Date()): Promise<void> {
    const { BACKUP_DIR: dir, BACKUP_KEEP_DAYS: keepDays, DATA_RETENTION_DAYS: retention, TIMEZONE: zone } = this.config;
    // O dado apagado do banco ainda vive nas cópias por alguns dias: sai antes, para o prazo prometido valer no total.
    const days = retention > 0 && dir ? retention - keepDays - 1 : retention;

    // Primeiro a limpeza, para a cópia nova já sair sem os dados vencidos.
    try {
      const deleted = await purgeOld(this.db, days, now);
      if (deleted > 0) this.log.info({ registros: deleted }, "dados fora do prazo apagados");
    } catch (err) {
      this.log.error({ err }, "não consegui apagar os dados fora do prazo");
    }

    if (!dir) return;
    try {
      const today = DateTime.fromJSDate(now, { zone }).toISODate()!;
      if (!existsSync(join(dir, `bot-${today}.db`))) {
        await backup(this.db, dir, today);
        this.log.info("cópia de segurança do dia gravada");
      }
      // Só depois da cópia nova: se ela falhar, as antigas ficam.
      await pruneBackups(dir, keepDays, now);
    } catch (err) {
      this.log.error({ err }, "a cópia de segurança falhou");
    }
  }
}
