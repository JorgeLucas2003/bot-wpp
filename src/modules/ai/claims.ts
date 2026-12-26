import { DateTime } from "luxon";

/** O que a IA pode afirmar nesta resposta sem estar inventando. */
export interface Facts {
  /** O cliente tem reunião marcada, e nenhuma nova esperando a confirmação dele. */
  booked: boolean;
  /** O bot mudou o horário de uma reunião nesta conversa. */
  rescheduled: boolean;
  /** O bot cancelou uma reunião nesta conversa. */
  cancelled: boolean;
  /** A equipe foi avisada, agora ou em um pedido que continua aberto. */
  teamNotified: boolean;
  /** A agenda mostrou, neste turno, que o horário pedido não está livre. */
  sawTaken: boolean;
  canSchedule: boolean;
  now: DateTime;
  /** Os textos de onde um horário pode ter vindo: a conversa, o que a agenda devolveu e os dados do escritório. */
  sources: string[];
  /** Amanhã há atendimento, ou o cliente já tem reunião nesse dia. */
  openTomorrow: boolean;
  /** As próximas reuniões do cliente, já escritas para ele ler. */
  meetings: string[];
}

interface Correction {
  /** O que dizer à IA, para ela refazer a resposta. */
  again: string;
  /** O que o cliente recebe se ela insistir. */
  safe: string;
}

// O modelo já disse que "outra pessoa pegou" um horário livre, e insistiu quando o cliente duvidou.
const SOMEONE_TOOK_IT =
  /\boutr[ao] (?:pessoa|cliente)\b(?! d[ao] (?:equipe|escritório))|\b(?:acabou (?:de ser|sendo)|foi|já foi) (?:preenchid|ocupad|reservad|agendad|pego)/i;

const BOOKED =
  /\b(?:marquei|agendei)\b|(?<!\p{L})(?:foi|está|ficou) (?:tudo )?(?:marcad|agendad|confirmad)[oa]\b|\breuni(?:ão|ao) (?:marcada|agendada)(?: com sucesso)?\s*[!✅]/iu;
const RESCHEDULED = /\bremarquei\b|(?<!\p{L})(?:foi|está|ficou) remarcad[oa]\b|\breuni(?:ão|ao) remarcada(?: com sucesso)?\s*[!✅]/iu;
const CANCELLED =
  /\b(?:cancelei|desmarquei)\b|(?<!\p{L})(?:foi|está|ficou) (?:cancelad|desmarcad)[oa]\b|\breuni(?:ão|ao) cancelada(?: com sucesso)?\s*[!✅]/iu;
const TEAM = "(?:equipe|atendente|alguém|uma pessoa|responsável|colega)";
const TEAM_NOTIFIED = new RegExp(
  [
    `\\b(?:avisei|chamei|acionei|notifiquei|informei|encaminhei|passei|repassei|transferi)\\b[^.!?\\n]{0,50}${TEAM}`,
    `\\bequipe (?:já )?(?:foi|está|esta) (?:avisada|informada|ciente)`,
    `\\bvou (?:avisar|chamar|acionar|notificar|encaminhar|passar|repassar|transferir)\\b[^.!?\\n]{0,50}${TEAM}`,
    `\\b${TEAM}(?: da equipe)? (?:já )?vai (?:assumir|entrar em contato|continuar)`,
  ].join("|"),
  "iu",
);

// "Ainda não foi marcada", "se quiser, vou chamar alguém" e "a reunião foi marcada por aqui?" não afirmam nada.
const NOT_A_CLAIM = /\?$|(?<!\p{L})(?:não|nao|nunca|se|caso|quando|assim que|depois que|antes)(?!\p{L})/iu;

const claims = (reply: string, pattern: RegExp) =>
  sentences(reply).some((sentence) => pattern.test(sentence) && !NOT_A_CLAIM.test(sentence.trim()));

const MIXED_UP = "Desculpe, me confundi com os horários. Pode me dizer de novo qual dia e horário você prefere?";
const NOT_SENT = "Essa resposta não foi enviada. Não mencione este aviso.";

const CLOCK = /(?<![\d/:])([01]?\d|2[0-3])(?::|h)([0-5]\d)(?!\d)/gi;
const FULL_HOUR = /(?<![\d/:])([01]?\d|2[0-3])(?:h(?!\d)|\s+horas?\b)/gi;
// "2 horas antes" e "24h" são prazos. Na resposta, a hora cheia só conta como horário depois de "às".
const AT_HOUR = /(?<!\p{L})[àa]s\s+([01]?\d|2[0-3])(?![\d:/]|h\d)/giu;

/** Os horários do texto, em minutos do dia. */
const times = (text: string, ...patterns: RegExp[]) =>
  patterns.flatMap((pattern) => [...text.matchAll(pattern)].map((m) => Number(m[1]) * 60 + Number(m[2] ?? 0)));

function hasUnknownTime(reply: string, sources: string[]): boolean {
  const known = new Set(sources.flatMap((text) => times(text, CLOCK, FULL_HOUR, AT_HOUR)));
  // "Às 2" pode ser 14:00.
  return times(reply, CLOCK, AT_HOUR).some((t) => !known.has(t) && !(t < 720 && known.has(t + 720)));
}

const WEEKDAYS = ["segunda", "terça", "quarta", "quinta", "sexta", "sábado", "domingo"];
const DAY = `(${WEEKDAYS.join("|")})(?:-feira)?`;
const RELATIVE_DAY = new RegExp(`(?<!\\p{L})(?<!depois de )(hoje|amanhã)[\\s,(*]{1,4}${DAY}(?!\\p{L})`, "giu");
const DATED_DAY = new RegExp(`(?<!\\p{L})${DAY}[\\s,(*]{1,4}(?:dia )?(\\d{1,2})/(\\d{1,2})(?!\\d)`, "giu");

/** "Amanhã, terça" em um sábado, ou "segunda, 29/12" quando 29/12 é terça. */
function hasWrongDay(reply: string, now: DateTime): boolean {
  const isDay = (date: DateTime, weekday: string) => WEEKDAYS[date.weekday - 1] === weekday.toLowerCase();
  const relative = [...reply.matchAll(RELATIVE_DAY)].some(([, word, weekday]) => !isDay(now.plus({ days: word!.toLowerCase() === "hoje" ? 0 : 1 }), weekday!));
  return relative || [...reply.matchAll(DATED_DAY)].some(([, weekday, day, month]) => {
    const [closest] = [-1, 0, 1]
      .map((years) => DateTime.fromObject({ year: now.year + years, month: Number(month), day: Number(day) }, { zone: now.zone }))
      .filter((date) => date.isValid)
      .sort((a, b) => Math.abs(a.diff(now).toMillis()) - Math.abs(b.diff(now).toMillis()));
    return closest === undefined || !isDay(closest, weekday!);
  });
}

const sentences = (text: string) => text.split(/(?<=[.!?])\s+|\n+/);

// "Amanhã é domingo, e só atendemos de segunda a sexta." explica, não oferece.
const offersTomorrow = (reply: string) =>
  sentences(reply).some((s) => /(?<!\p{L})(?<!depois de )amanhã(?!\p{L})/iu.test(s) && !/(?<!\p{L})(?:não|nem|fechad[oa]|sem)(?!\p{L})/iu.test(s) && !/(?<!\p{L})(?:só (?:atende|temos|há)|amanhã (?:já )?é (?:sábado|domingo))[^?]*$/iu.test(s));

const saysTwoMeetings = (reply: string) =>
  sentences(reply).some((s) => /(?<!\p{L})(?:você (?:já )?tem|suas?)(?!\p{L})/iu.test(s) && /\bduas reuniões|\be outra\b[^.!?\n]*\d{1,2}[:h]\d{2}/iu.test(s));

/** Procura na resposta algo que não aconteceu. Só o prompt não bastava: o modelo leve às vezes afirma o que ainda não fez. */
export function findFalseClaim(reply: string, facts: Facts): Correction | null {
  if (facts.canSchedule && !facts.sawTaken && SOMEONE_TOOK_IT.test(reply)) {
    return {
      again:
        "[Sistema] Você escreveu que o horário foi ocupado, mas a agenda não mostrou isso agora. " +
        `Chame consultar_agenda com horario_pedido e responda ao cliente só com o que ela devolver. ${NOT_SENT}`,
      safe: MIXED_UP,
    };
  }
  if (facts.canSchedule && (hasUnknownTime(reply, facts.sources) || hasWrongDay(reply, facts.now) || (!facts.openTomorrow && offersTomorrow(reply)))) {
    return {
      again:
        "[Sistema] Você escreveu um horário que a agenda não mostrou agora, um dia sem atendimento, ou um dia da semana que não bate com a data. " +
        `Chame consultar_agenda e ofereça só o que ela devolver. Confira "hoje" e "amanhã" pela data atual. ${NOT_SENT}`,
      safe: MIXED_UP,
    };
  }
  if (facts.meetings.length < 2 && saysTwoMeetings(reply)) {
    const only = facts.meetings[0];
    return {
      again: `[Sistema] Você escreveu que o cliente tem mais de uma reunião, mas ${only ? `só existe esta: ${only}` : "não há nenhuma"}. Responda de novo. ${NOT_SENT}`,
      safe: only ? `Sua próxima reunião é *${only}*.` : "Não encontrei nenhuma reunião marcada para você. Quer marcar uma?",
    };
  }
  if (
    (!facts.booked && claims(reply, BOOKED)) ||
    (!facts.rescheduled && claims(reply, RESCHEDULED)) ||
    (!facts.cancelled && claims(reply, CANCELLED))
  ) {
    return {
      again:
        "[Sistema] Você escreveu que uma reunião foi marcada, remarcada ou cancelada, mas nada mudou na agenda. " +
        `Se o cliente pediu isso, use a ferramenta certa agora. Se faltar algum dado, pergunte. ${NOT_SENT}`,
      safe: facts.canSchedule
        ? "Desculpe, me confundi: ainda não mudei nada na agenda. Você quer marcar, remarcar ou cancelar uma reunião?"
        : "Desculpe, me confundi: ainda não há nada marcado. Quer que eu chame alguém da equipe para combinar o horário?",
    };
  }
  if (!facts.teamNotified && claims(reply, TEAM_NOTIFIED)) {
    return {
      again:
        "[Sistema] Você escreveu que avisou ou vai chamar a equipe, mas ninguém foi avisado. " +
        `Se o cliente precisa de uma pessoa, chame chamar_humano agora. Se não precisa, responda sem dizer isso. ${NOT_SENT}`,
      safe: "Desculpe, me confundi: ainda não chamei ninguém da equipe. Quer que eu chame?",
    };
  }
  return null;
}
