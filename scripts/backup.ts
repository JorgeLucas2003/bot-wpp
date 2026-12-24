// Grava uma cópia do banco agora, em BACKUP_DIR (ou na pasta backups).
import { DateTime } from "luxon";
import { loadEnv } from "../src/config/env.js";
import { createDb } from "../src/db/client.js";
import { backup } from "../src/modules/maintenance/backup.js";

async function main(): Promise<void> {
  const env = loadEnv();
  const db = createDb(env.DATABASE_URL);
  try {
    const label = DateTime.now().setZone(env.TIMEZONE).toFormat("yyyy-MM-dd-HHmmss");
    console.log(`Cópia gravada em ${await backup(db, env.BACKUP_DIR || "backups", label)}`);
  } finally {
    await db.$disconnect();
  }
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
