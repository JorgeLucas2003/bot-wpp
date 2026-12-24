import { existsSync } from "node:fs";
import { IANAZone } from "luxon";
import { validate as isValidCron } from "node-cron";
import { z } from "zod";
import { DEFAULT_PRIVACY_NOTICE } from "../modules/privacy/notice.js";

const digits = /^\d{10,15}$/;

const allowedPhones = z
  .string()
  .trim()
  .min(1, "informe seus números de teste, ou * para atender todos")
  .transform((value, ctx) => {
    if (value === "*") return "*" as const;
    const phones = value.split(",").map((p) => p.trim()).filter(Boolean);
    const invalid = phones.find((p) => !digits.test(p));
    if (invalid !== undefined || phones.length === 0) {
      ctx.addIssue({ code: "custom", message: `número inválido: "${invalid ?? value}" (só dígitos, com DDI)` });
      return z.NEVER;
    }
    return phones;
  });

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "use o formato HH:MM");

const weekdays = z
  .string()
  .regex(/^[1-7](,[1-7])*$/, "use números de 1 (segunda) a 7 (domingo), separados por vírgula")
  .transform((value) => value.split(",").map(Number));

const schema = z
  .object({
    PORT: z.coerce.number().int().positive().default(3000),
    LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal", "silent"]).default("info"),

    DATABASE_URL: z.string().startsWith("file:", 'deve começar com "file:"'),

    EVOLUTION_API_URL: z.url().transform((url) => url.replace(/\/+$/, "")),
    EVOLUTION_API_KEY: z.string().min(1, "obrigatório"),
    EVOLUTION_INSTANCE: z.string().min(1, "obrigatório"),
    WEBHOOK_SECRET: z.string().min(16, "use pelo menos 16 caracteres"),
    WEBHOOK_URL: z.url().default("http://host.docker.internal:3000/webhook/evolution"),

    AI_ENABLED: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
    ALLOWED_PHONES: allowedPhones,
    DEBOUNCE_SECONDS: z.coerce.number().min(0).default(6),
    SEND_RETRY_SECONDS: z.coerce.number().positive().default(15),
    HISTORY_LIMIT: z.coerce.number().int().positive().default(15),
    HUMAN_REPLY_PAUSE_HOURS: z.coerce.number().positive().default(2),
    HANDOFF_PAUSE_HOURS: z.coerce.number().positive().default(24),
    ADMIN_WHATSAPP: z
      .string()
      .regex(/^(\d{10,15})?$/, "só dígitos, com DDI")
      // Valor de exemplo das primeiras versões do .env: o alerta iria para um desconhecido.
      .refine((phone) => phone !== "5581999999999", "troque o número de exemplo pelo do administrador")
      .default(""),

    // Quando a equipe recebe o resumo do dia, nos dias de atendimento. Vazio: não recebe.
    TEAM_SUMMARY_TIME: z.union([z.literal(""), clock]).default("08:00"),

    // Vazia: o bot devolve um texto fixo, sem IA.
    GEMINI_API_KEY: z.string().default(""),
    GEMINI_MODEL: z.string().min(1).default("gemini-3.5-flash-lite"),
    GEMINI_TRANSCRIBE_MODEL: z.string().min(1).default("gemini-3.5-flash-lite"),

    // Imagens e PDFs que o cliente manda são resumidos pela IA. false: o bot pede para escrever.
    READ_FILES: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),

    TIMEZONE: z.string().default("America/Recife").refine((zone) => IANAZone.isValidZone(zone), "fuso desconhecido"),
    BUSINESS_START: clock.default("09:00"),
    BUSINESS_END: clock.default("18:00"),
    BUSINESS_DAYS: weekdays.default([1, 2, 3, 4, 5]),
    MEETING_MINUTES: z.coerce.number().int().min(5).default(45),
    MIN_NOTICE_HOURS: z.coerce.number().min(0).default(2),
    // Prazo para o cliente cancelar ou remarcar sozinho. Depois dele, quem resolve é a equipe.
    CHANGE_NOTICE_MINUTES: z.coerce.number().min(0).default(30),
    MAX_MEETINGS_PER_CLIENT: z.coerce.number().int().positive().default(2),

    // Vazios até a agenda ser conectada (npm run google:auth).
    GOOGLE_CLIENT_ID: z.string().default(""),
    GOOGLE_CLIENT_SECRET: z.string().default(""),
    GOOGLE_REFRESH_TOKEN: z.string().default(""),
    GOOGLE_CALENDAR_ID: z.string().min(1).default("primary"),

    // Vazio: o cliente não recebe aviso.
    PRIVACY_NOTICE: z.string().trim().default(DEFAULT_PRIVACY_NOTICE),
    PRIVACY_POLICY_URL: z.union([z.literal(""), z.url()]).default(""),
    // Prazo total, contando as cópias de segurança. 0: guarda para sempre.
    DATA_RETENTION_DAYS: z.coerce.number().int().min(0).default(180),
    // Vazia: sem cópias automáticas.
    BACKUP_DIR: z.string().trim().default(""),
    BACKUP_KEEP_DAYS: z.coerce.number().int().positive().default(7),

    REMINDERS_ENABLED: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
    // A mensagem uma hora depois da reunião, para quem não tem a próxima marcada.
    FOLLOW_UP_ENABLED: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
    REMINDER_CRON: z.string().default("*/10 * * * *").refine((cron) => isValidCron(cron), "expressão cron inválida"),
  })
  .refine((env) => env.BUSINESS_START < env.BUSINESS_END, {
    path: ["BUSINESS_END"],
    message: "deve ser depois de BUSINESS_START",
  })
  .refine((env) => env.DATA_RETENTION_DAYS === 0 || env.DATA_RETENTION_DAYS > env.BACKUP_KEEP_DAYS + 1, {
    path: ["DATA_RETENTION_DAYS"],
    message: "deve passar de BACKUP_KEEP_DAYS em pelo menos 2 dias, ou ser 0 para guardar para sempre",
  })
  .refine((env) => !env.GEMINI_API_KEY || env.ADMIN_WHATSAPP, {
    path: ["ADMIN_WHATSAPP"],
    message: "obrigatório com a IA ligada: é quem recebe os pedidos de atendimento humano",
  });

export type Env = z.output<typeof schema>;

export interface EnvIssue {
  field: string;
  message: string;
}

/** `env` é null se houver algum problema. */
export function checkEnv(source: Record<string, string | undefined>): { env: Env | null; issues: EnvIssue[] } {
  const result = schema.safeParse(source);
  if (result.success) return { env: result.data, issues: [] };
  return { env: null, issues: result.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })) };
}

export function parseEnv(source: Record<string, string | undefined>): Env {
  const { env, issues } = checkEnv(source);
  if (env) return env;
  const lines = issues.map((i) => `  - ${i.field}: ${i.message}`);
  throw new Error(`Configuração inválida no .env:\n${lines.join("\n")}`);
}

export function loadEnv(): Env {
  if (existsSync(".env")) process.loadEnvFile(".env");
  return parseEnv(process.env);
}
