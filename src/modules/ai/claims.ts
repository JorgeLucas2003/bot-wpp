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
  reply.split(/(?<=[.!?])\s+|\n+/).some((sentence) => pattern.test(sentence) && !NOT_A_CLAIM.test(sentence.trim()));

const NOT_SENT = "Essa resposta não foi enviada. Não mencione este aviso.";

/** Procura na resposta algo que não aconteceu. Só o prompt não bastava: o modelo leve às vezes afirma o que ainda não fez. */
export function findFalseClaim(reply: string, facts: Facts): Correction | null {
  if (facts.canSchedule && !facts.sawTaken && SOMEONE_TOOK_IT.test(reply)) {
    return {
      again:
        "[Sistema] Você escreveu que o horário foi ocupado, mas a agenda não mostrou isso agora. " +
        `Chame consultar_agenda com horario_pedido e responda ao cliente só com o que ela devolver. ${NOT_SENT}`,
      safe: "Desculpe, me confundi com os horários. Pode me dizer de novo qual dia e horário você prefere?",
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
