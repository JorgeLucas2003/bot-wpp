/** O negocio.md em partes, para editar em um formulário. */
export interface Business {
  name: string;
  about: string;
  sections: { title: string; text: string }[];
}

const COMMENT = /^\s*<!--[^]*?-->\s*/;

export function parseBusiness(markdown: string): Business {
  const text = markdown.replace(/\r\n/g, "\n").replace(COMMENT, "");
  const [intro = "", ...parts] = text.split(/^## +/m);
  const name = intro.match(/^# +(.*)$/m)?.[1]?.trim() ?? "";
  return {
    name,
    about: intro.replace(/^# +.*$/m, "").trim(),
    sections: parts.map((part) => {
      const [title = "", ...rest] = part.split("\n");
      return { title: title.trim(), text: rest.join("\n").trim() };
    }),
  };
}

/** Mantém o comentário de instruções do começo do arquivo. */
export function writeBusiness(business: Business, previous: string): string {
  const comment = previous.match(COMMENT)?.[0].trim();
  const line = (text: string) => text.replace(/\s+/g, " ").trim();
  // Um título digitado no texto viraria outra seção na próxima leitura.
  const body = (text: string) => text.replace(/\r\n/g, "\n").replace(/^#{1,2} +/gm, "### ").trim();
  const parts = [
    comment,
    `# ${line(business.name)}\n${body(business.about)}`.trim(),
    ...business.sections.filter((s) => line(s.title) || s.text.trim()).map((s) => `## ${line(s.title) || "Outras informações"}\n${body(s.text)}`.trim()),
  ];
  return `${parts.filter(Boolean).join("\n\n")}\n`;
}
