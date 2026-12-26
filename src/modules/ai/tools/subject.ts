import type { Turn } from "./tool.js";

// O que aparece em qualquer pedido de reunião e não diz do que ela trata.
const NOISE = new Set(
  (
    "a o as os e de da do das dos em na no nas nos um uma pra para por com que se me eu meu minha voce voces ai la isso esse essa este esta " +
    "oi ola bom boa dia tarde noite manha hoje amanha semana mes proxima proximo segunda terca quarta quinta sexta sabado domingo feira " +
    "h hs hora horas horario horarios min minutos favor pf pfv obrigado obrigada sim nao ok pode posso ser tem ter teria queria quero gostaria preciso " +
    "sobre falar tratar marcar marca marque agendar agenda agende reuniao consulta outra outro vaga vagar vagou avisa avise avisar esperar prefiro"
  ).split(" "),
);

const plain = (text: string) =>
  text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^\p{L}\d]+/gu, " ").trim();

/**
 * O assunto veio do cliente, e não da imaginação da IA: o trecho citado está no que ele escreveu
 * e diz algo além do pedido de reunião. Se o bot já perguntou uma vez, aceita, para não insistir.
 */
export function subjectIsFromClient(quote: string, turn: Turn): boolean {
  if (turn.delivered.slice(-6).some((text) => /\bassunto\b[^]*\?/i.test(text) && !text.includes("*Assunto:*"))) return true;
  return isQuoted(quote, turn);
}

/** O assunto da IA, se ela só usou palavras do cliente. Se acrescentou alguma ("alvará" virou "Alvará e abertura de empresa"), o trecho dele. */
export function clientSubject(subject: string, quote: string, turn: Turn): string {
  const said = new Set(turn.said.flatMap((text) => plain(text).split(" ")));
  if (meaningful(subject).every((word) => said.has(word)) || !isQuoted(quote, turn)) return subject;
  const own = quote.trim().replace(/\s+/g, " ").slice(0, 200);
  return own.charAt(0).toUpperCase() + own.slice(1);
}

function isQuoted(quote: string, turn: Turn): boolean {
  const words = plain(quote);
  return words !== "" && turn.said.some((text) => plain(text).includes(words)) && meaningful(quote).length > 0;
}

const meaningful = (text: string) => plain(text).split(" ").filter((word) => word.length > 1 && !/\d/.test(word) && !NOISE.has(word));
