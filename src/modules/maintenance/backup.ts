import { chmod, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Db } from "../../db/client.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const BACKUP_FILE = /^bot-.+\.db$/;

/** Grava uma cópia íntegra do banco, mesmo com o bot em uso, e devolve o caminho dela. */
export async function backup(db: Db, dir: string, label: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `bot-${label}.db`);
  // Com outro nome até ficar pronta: uma cópia pela metade não pode parecer boa.
  const partial = `${file}.parcial`;
  await rm(partial, { force: true });
  await db.$executeRawUnsafe("VACUUM INTO ?", partial);
  await chmod(partial, 0o600);
  await rename(partial, file);
  return file;
}

/** Apaga as cópias com mais de `keepDays` dias. */
export async function pruneBackups(dir: string, keepDays: number, now = new Date()): Promise<number> {
  let removed = 0;
  for (const name of await readdir(dir)) {
    const file = join(dir, name);
    if (!BACKUP_FILE.test(name) || now.getTime() - (await stat(file)).mtimeMs < keepDays * DAY_MS) continue;
    await rm(file);
    removed++;
  }
  return removed;
}
