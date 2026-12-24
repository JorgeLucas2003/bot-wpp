import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { parseEnv as parseText } from "node:util";

/** O que está no arquivo, sem conferir. */
export function readEnvFile(path = ".env"): Record<string, string> {
  return existsSync(path) ? (parseText(readFileSync(path, "utf8")) as Record<string, string>) : {};
}

/** Troca só os campos pedidos: comentários, ordem e os outros valores continuam como estavam. */
export function updateEnvFile(changes: Record<string, string>, path = ".env"): void {
  let content = existsSync(path) ? readFileSync(path, "utf8") : "";
  for (const [name, value] of Object.entries(changes)) {
    // Um valor com quebra de linha criaria outros campos no arquivo.
    if (!/^[A-Z][A-Z0-9_]*$/.test(name) || /[\s"'`#\\]/.test(value)) throw new Error(`Valor inválido para ${name}.`);
    const line = `${name}=${value}`;
    const pattern = new RegExp(`^${name}=[^\\r\\n]*`, "m");
    content = pattern.test(content) ? content.replace(pattern, () => line) : `${content.trimEnd()}\n${line}\n`;
  }
  replaceFile(path, content);
}

/** Se o computador desligar no meio, fica o arquivo antigo ou o novo, nunca a metade. */
export function replaceFile(path: string, content: string): void {
  const mode = existsSync(path) ? statSync(path).mode : 0o600;
  const draft = `${path}.novo`;
  writeFileSync(draft, content, { mode });
  renameSync(draft, path);
}
