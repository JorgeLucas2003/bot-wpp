// Apaga do banco do bot tudo de um cliente: npm run cliente:apagar -- 5581999999999
import { createInterface } from "node:readline/promises";
import { loadEnv } from "../src/config/env.js";
import { createDb } from "../src/db/client.js";
import { formatDateTime } from "../src/lib/time.js";
import { eraseClient, findClient } from "../src/modules/privacy/erase.js";

async function main(): Promise<void> {
  const phone = (process.argv[2] ?? "").replace(/\D/g, "");
  if (!/^\d{10,15}$/.test(phone)) throw new Error("Informe o telefone com 55 e DDD. Exemplo: 5581999999999");

  const env = loadEnv();
  const db = createDb(env.DATABASE_URL);
  try {
    const found = await findClient(db, phone);
    if (found.length === 0) {
      console.log("Não há nada desse telefone no banco do bot.");
      return;
    }
    for (const { contact, messages, appointments } of found) {
      console.log(`\n${contact.name ?? "Sem nome"} (+${contact.phone}): ${messages} mensagem(ns), ${appointments.length} reunião(ões)`);
      for (const a of appointments) {
        const cancelled = a.status === "CANCELLED" ? " [cancelada]" : "";
        console.log(`  - ${formatDateTime(a.startsAt, env.TIMEZONE)}/${a.startsAt.getUTCFullYear()}: ${a.subject}${cancelled}`);
      }
    }
    if (found.some(({ appointments }) => appointments.some((a) => a.status !== "CANCELLED" && a.startsAt > new Date()))) {
      console.log("\nATENÇÃO: há reunião futura. O cliente não receberá mais os lembretes dela.");
    }

    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await terminal.question("\nIsto não pode ser desfeito. Para apagar, digite APAGAR: ");
    terminal.close();
    if (answer.trim() !== "APAGAR") {
      console.log("Nada foi apagado.");
      return;
    }
    for (const { contact } of found) await eraseClient(db, contact.id);
    console.log(
      "\nApagado do banco do bot. Falta fazer à mão:\n" +
        "  - apagar os eventos acima no Google Calendar;\n" +
        "  - apagar a conversa no celular do escritório.\n" +
        `As cópias de segurança que já existem ainda têm esses dados e somem sozinhas em até ${env.BACKUP_KEEP_DAYS + 1} dias.`,
    );
  } finally {
    await db.$disconnect();
  }
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
