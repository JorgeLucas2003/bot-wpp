let counter = 0;

/** Monta um webhook igual ao que a Evolution manda para cada mensagem. */
export function upsert(options: {
  jid: string;
  text?: string;
  message?: Record<string, unknown>;
  fromMe?: boolean;
  id?: string;
  at?: Date;
  event?: string;
  name?: string;
}) {
  return {
    event: options.event ?? "messages.upsert",
    instance: "escritorio",
    data: {
      key: {
        id: options.id ?? `MSG${++counter}`,
        remoteJid: options.jid,
        fromMe: options.fromMe ?? false,
      },
      pushName: options.fromMe ? "Você" : (options.name ?? "Maria"),
      message: options.message ?? { conversation: options.text ?? "oi" },
      messageType: "conversation",
      messageTimestamp: Math.floor((options.at ?? new Date()).getTime() / 1000),
    },
  };
}
