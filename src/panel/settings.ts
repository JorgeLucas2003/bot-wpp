import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkEnv, type EnvIssue } from "../config/env.js";
import { readEnvFile, replaceFile, updateEnvFile } from "../config/env-file.js";
import { parseBusiness, writeBusiness, type Business } from "./business-file.js";

/** O que o painel mostra e deixa mudar. O resto continua só no .env. */
const VISIBLE = [
  "BUSINESS_DAYS",
  "BUSINESS_START",
  "BUSINESS_END",
  "MEETING_MINUTES",
  "MIN_NOTICE_HOURS",
  "CHANGE_NOTICE_MINUTES",
  "MAX_MEETINGS_PER_CLIENT",
  "ALLOWED_PHONES",
  "ADMIN_WHATSAPP",
  "TEAM_SUMMARY_TIME",
  "REMINDERS_ENABLED",
  "FOLLOW_UP_ENABLED",
  "READ_FILES",
];
/** Nunca voltam para a página: ela só sabe se estão preenchidos. */
const SECRET = ["GEMINI_API_KEY", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"];
/** Senhas entre as peças do bot: ninguém precisa inventar nem ver. */
const GENERATED = ["EVOLUTION_API_KEY", "WEBHOOK_SECRET"];

const PHONES = ["ALLOWED_PHONES", "ADMIN_WHATSAPP"];
/** Sem os telefones, as outras regras nem são conferidas. Põe um de mentira no lugar do que falta, só para conferir. */
export function withPhones(raw: Record<string, string>): Record<string, string> {
  const missing = PHONES.filter((name) => !raw[name]);
  return { ...raw, ...Object.fromEntries(missing.map((name) => [name, "550000000000"])) };
}

const EXAMPLE_PHONE = "5581999999999";

export class Settings {
  private readonly env: string;
  private readonly business: string;

  constructor(dir: string) {
    this.env = join(dir, ".env");
    this.business = join(dir, "negocio.md");
    if (!existsSync(this.env)) {
      copyFileSync(join(dir, ".env.example"), this.env);
      // O número do exemplo pode ser de alguém.
      if (this.raw().ALLOWED_PHONES === EXAMPLE_PHONE) updateEnvFile({ ALLOWED_PHONES: "" }, this.env);
    }
    const missing = GENERATED.filter((name) => !this.raw()[name]);
    if (missing.length > 0) updateEnvFile(Object.fromEntries(missing.map((name) => [name, randomBytes(32).toString("hex")])), this.env);
  }

  raw(): Record<string, string> {
    return readEnvFile(this.env);
  }

  view() {
    const raw = this.raw();
    const { env, issues } = checkEnv(raw);
    // Sem uma linha no .env, vale o padrão: mostra o que o bot usaria.
    const effective = env ?? checkEnv(withPhones(raw)).env;
    const values = VISIBLE.map((name) => [name, raw[name] ?? (PHONES.includes(name) ? "" : String(effective?.[name as keyof typeof effective] ?? ""))]);
    return {
      values: Object.fromEntries(values) as Record<string, string>,
      filled: Object.fromEntries(SECRET.map((name) => [name, Boolean(raw[name])])) as Record<string, boolean>,
      issues,
      business: this.readBusiness(),
    };
  }

  /** Grava só se os campos mudados estiverem certos. O que falta nos outros não impede: a pessoa está no meio do caminho. */
  save(changes: Record<string, string>): EnvIssue[] {
    const allowed = [...VISIBLE, ...SECRET];
    const clean: Record<string, string> = {};
    const issues: EnvIssue[] = [];
    for (const [name, value] of Object.entries(changes)) {
      if (!allowed.includes(name)) throw new Error(`O painel não muda ${name}.`);
      const text = name === "ALLOWED_PHONES" ? value.split(/[,;\n]/).map(digits).filter(Boolean).join(",") : name === "ADMIN_WHATSAPP" ? digits(value) : value.trim();
      if (/[\s"'`#\\]/.test(text)) issues.push({ field: name, message: "não pode ter espaços nem aspas" });
      clean[name] = text;
    }
    const raw = this.raw();
    // Liberar o bot para qualquer pessoa é um passo do lançamento, não um descuido em um formulário.
    if (clean.ALLOWED_PHONES === "*" && raw.ALLOWED_PHONES !== "*") {
      issues.push({ field: "ALLOWED_PHONES", message: "informe números: liberar para todos só pelo arquivo .env" });
    }
    const { issues: found } = checkEnv({ ...withPhones(raw), ...clean });
    issues.push(...found.filter((i) => i.field in clean && !issues.some((known) => known.field === i.field)));
    if (issues.length === 0) updateEnvFile(clean, this.env);
    return issues;
  }

  saveGoogleToken(token: string): void {
    updateEnvFile({ GOOGLE_REFRESH_TOKEN: token }, this.env);
  }

  saveBusiness(business: Business): void {
    replaceFile(this.business, writeBusiness(business, this.businessText()));
  }

  private readBusiness(): Business {
    return parseBusiness(this.businessText());
  }

  private businessText(): string {
    return existsSync(this.business) ? readFileSync(this.business, "utf8") : "";
  }
}

/** Aceita "+55 (81) 99999-9999". */
function digits(phone: string): string {
  return phone.trim() === "*" ? "*" : phone.replace(/[\s()+.-]/g, "");
}
