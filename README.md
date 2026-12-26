# Bot de atendimento e agendamento no WhatsApp

Assistente virtual que atende os clientes de um escritório pelo WhatsApp, tira dúvidas, marca reuniões no Google Calendar e lembra o cliente antes da hora.

## Para que serve

Em um escritório pequeno, responder mensagens e combinar horários toma tempo, e cliente que espera demais desiste. O bot cuida dessa parte repetitiva e passa a conversa para uma pessoa quando é preciso:

- **Atende a qualquer hora**, em português, por texto ou áudio, e entende fotos e PDFs que o cliente mandar.
- **Marca reuniões** de 45 minutos em horário comercial, com link do Google Meet e convite por e-mail.
- **Remarca e cancela** quando o cliente pede: a agenda muda, o convidado recebe o aviso por e-mail e a equipe fica sabendo.
- **Lembra o cliente** 24 horas e 2 horas antes e pergunta se ele vem. Quem confirma fica em verde na agenda, e a equipe recebe um aviso.
- **Tem fila de espera:** se o horário que o cliente queria está cheio, avisa quando vagar, um cliente por vez.
- **Retoma o contato** 1 hora depois da reunião e oferece marcar a próxima, se ela ainda não existe.
- **Sai de cena quando um humano assume:** se alguém responde pelo celular do escritório, o bot fica quieto naquela conversa por 2 horas.
- **Chama uma pessoa da equipe** quando o cliente pede ou quando não sabe responder, e avisa se ele continuar escrevendo. Enquanto ninguém responde, o cliente pode escrever "voltar" para seguir com o bot.
- **Obedece à equipe pelo WhatsApp:** manda de manhã as reuniões do dia, quem confirmou e quem espera uma pessoa, e volta a atender um cliente com o comando "religar".
- **Cuida dos dados:** avisa o cliente que é uma assistente virtual e o que guarda, e apaga sozinho o que passou do prazo.
- **Acompanha a agenda:** se você mudar ou apagar uma reunião no Google Calendar, os lembretes e as respostas seguem a mudança.

## Como funciona

```mermaid
flowchart LR
  C[Cliente no WhatsApp] <--> E[Evolution API]
  E -- webhook --> F[Filtros e pausa]
  F --> D[Junta mensagens<br/>por 6 s]
  D --> A[Agente de IA<br/>Gemini]
  A <--> T{{Ferramentas}}
  T <--> G[Google Calendar]
  T --> H[Alerta para o administrador]
  A --> E
  L[Job de lembretes] --> E
  L <--> G
  F & A & L --- B[(SQLite)]
```

A IA conversa, mas as regras ficam no código. Mesmo que ela erre, o bot não deixa:

- marcar um horário que não foi consultado na agenda;
- dizer que marcou, cancelou ou avisou a equipe sem ter feito isso;
- citar um horário que não veio da agenda, ou errar o dia da semana de uma data;
- marcar, remarcar ou cancelar antes de o cliente receber os dados e responder com um "sim" claro;
- um cliente mexer na reunião de outro;
- um cliente passar do limite de reuniões futuras, ou marcar em cima da hora;
- colocar dois clientes no mesmo horário, mesmo que peçam ao mesmo tempo;
- enviar o mesmo lembrete duas vezes.

## Tecnologias

Node.js, TypeScript, Fastify, Prisma com SQLite, Gemini (function calling), Google Calendar API, Evolution API, node-cron e Docker.

## Estado do projeto

Projeto de estudo, com um escritório fictício em `negocio.md`. Os testes automáticos simulam o WhatsApp, a agenda e a IA. O atendimento, a marcação de reuniões e o lembrete de 2 horas também foram testados de ponta a ponta com WhatsApp, Gemini e Google Calendar reais. O lembrete de 24 horas, a remarcação, o cancelamento, a confirmação de presença, a leitura de fotos e PDFs, os comandos da equipe, a fila de espera e a mensagem depois da reunião foram testados só em simulação.

| Pasta | O que tem |
|---|---|
| `src/modules/whatsapp` | webhook, filtros, envio e espera de mensagens picadas |
| `src/modules/conversation` | histórico e pausa do atendimento |
| `src/modules/ai` | agente, instruções e ferramentas da IA |
| `src/modules/calendar` | horários livres e reservas |
| `src/modules/reminders` | lembretes, presença e mensagem depois da reunião |
| `src/modules/waitlist` | fila de espera |
| `src/modules/team` | comandos da equipe e resumo do dia |
| `src/modules/privacy` | aviso ao cliente e exclusão de dados |
| `src/modules/maintenance` | limpeza e cópia diárias do banco |
| `src/panel` e `painel` | painel de configuração, no computador do bot |
| `servidor` | instalação em um servidor Linux, uma por escritório |
| `simulator` | WhatsApp, Google e Gemini simulados |
| `tests` | testes automáticos |

---

# Como rodar

Estas instruções são para testar no seu computador. Para deixar o bot sempre no ar, veja [Colocar em um servidor](docs/servidor.md).

**Para conversar com a IA sem WhatsApp e sem agenda real**, faça o passo 1 e depois o "Conversar com a IA", no passo 2.

## O que você precisa

- [Node.js](https://nodejs.org) 22.18 ou mais novo da linha 22, ou 24.11 ou mais novo
- Só para o WhatsApp real: [Docker Desktop](https://www.docker.com/products/docker-desktop/) aberto e dois números, um para o bot e outro para fazer o papel de cliente

## 1. Instalar

No terminal, dentro da pasta do projeto (no PowerShell do Windows):

```powershell
copy .env.example .env
npm install
```

No Mac ou Linux, use `cp` no lugar de `copy`. Se o `npm install` avisar de vulnerabilidades, não rode `npm audit fix --force`: ele troca o Prisma por uma versão antiga. Em 22/12/2026 os avisos eram só da ferramenta de linha de comando do Prisma, usada no desenvolvimento.

Abra o `.env` e preencha três campos. O resto pode ficar como está.

| Campo | O que colocar |
|---|---|
| `EVOLUTION_API_KEY` | uma senha inventada por você |
| `WEBHOOK_SECRET` | outra senha, com 16 caracteres ou mais |
| `ALLOWED_PHONES` | o número que fará o papel de cliente, com 55 e DDD |

Em vez de editar o arquivo, você pode usar o [painel](#painel-de-configuração), que cria as duas senhas sozinho.

Depois crie o banco:

```powershell
npm run db:deploy
```

### Painel de configuração

```powershell
npm run painel
```

Abra <http://127.0.0.1:3100> no navegador do mesmo computador. A página guia as cinco etapas: dados do escritório, horários e telefones, chave da IA, QR code do WhatsApp e agenda do Google. Ela grava no `.env` e no `negocio.md`, e o bot usa o que mudou depois de reiniciar.

- O painel não tem senha e só atende o próprio computador. Não o exponha na internet.
- As chaves entram, mas não aparecem de novo na página.
- Para o QR code, a Evolution precisa estar ligada (`npm run evolution:up`).
- Atender todos os números (`ALLOWED_PHONES=*`) continua só no `.env`, para não acontecer por engano.

## 2. Testar com dados simulados

```powershell
npm run simular
npm test
```

O primeiro mostra uma conversa e agendamentos passo a passo e termina com "Tudo certo". O segundo roda todos os testes automáticos e deve terminar com `fail 0`. Os dois usam um banco temporário e não precisam de internet.

### Conversar com a IA

1. Crie uma chave no [Google AI Studio](https://aistudio.google.com/apikey).
2. No `.env`, cole a chave em `GEMINI_API_KEY=` e ponha em `ADMIN_WHATSAPP=` o número que recebe os pedidos de atendimento humano. Não mostre a chave a ninguém.
3. Se quiser, troque em `negocio.md` o escritório fictício pelo seu. O que não estiver lá, a IA não afirma.
4. Rode:

```powershell
npm run conversar
```

Você faz o papel do cliente no terminal. A IA é a de verdade, mas o WhatsApp e a agenda são simulados: nada é enviado a ninguém. Experimente pedir um horário, remarcar, cancelar, pedir um domingo, mandar um e-mail errado e pedir para falar com uma pessoa. Escreva `/lembrete` para receber na hora o lembrete da reunião marcada, ou `/arquivo` e o caminho de uma foto ou PDF para mandá-lo à IA. Há dois exemplos fictícios em `simulator/exemplos`. Para a fila de espera, use `/lotar 2026-12-28`, que enche um dia, e depois `/vagar`. Para a mensagem depois da reunião, `/depois`.

O modelo padrão é o `gemini-3.5-flash-lite`. O `gemini-3.8-flash` escreve um pouco melhor, mas no plano gratuito levou de 16 a 94 segundos por resposta e só aceitou 20 pedidos por dia. Para trocar, mude `GEMINI_MODEL` no `.env`.

No plano gratuito, o Google pode usar as conversas para melhorar os produtos dele. Com clientes de verdade, use o plano pago.

## 3. Ligar com o WhatsApp real

```powershell
npm run evolution:up
```

Na primeira vez, espere cerca de um minuto. Depois:

```powershell
npm run evolution:setup
npm run dev
```

O `npm run dev` fica rodando. Se o Windows perguntar sobre o firewall, permita em redes privadas: sem isso a Evolution, que está no Docker, não alcança o bot.

Leia o QR code na etapa WhatsApp do [painel](#painel-de-configuração). Ou abra <http://localhost:8080/manager>, entre com a sua `EVOLUTION_API_KEY`, abra a instância `escritorio` e leia o QR code com o WhatsApp do bot (Aparelhos conectados → Conectar aparelho).

## 4. Testar com WhatsApp

| Faça isto | Deve acontecer |
|---|---|
| Do número cliente, mande 3 mensagens seguidas | Uns 6 segundos depois da última, chega **uma** resposta com as 3 |
| Mande um áudio | Com a IA ligada, ela responde ao que foi dito |
| Mande uma foto ou um PDF de até 10 MB | Ela diz o que recebeu e segue o atendimento. O arquivo não é guardado, só um resumo |
| Do celular do bot, responda ao cliente à mão | O terminal mostra "humano respondeu; bot pausado" |
| Do cliente, mande outra mensagem | O bot fica quieto por 2 horas |
| Mande mensagem de um número fora de `ALLOWED_PHONES`, ou em um grupo | Nada acontece e nada é gravado |

Para ver as mensagens gravadas, rode `npm run db:studio` em outro terminal.

### Comandos da equipe

Escreva do WhatsApp que está em `ADMIN_WHATSAPP`, na conversa com o bot. Se ele for o próprio número do bot, use a conversa com você mesmo.

| Escreva | O que acontece |
|---|---|
| `hoje` ou `amanhã` | Chegam as reuniões do dia, quem confirmou e quem espera a equipe |
| `religar Maria` ou `religar 7777` | O bot volta a atender o cliente, achado pelo nome ou pelo fim do telefone |
| `religar`, respondendo a um aviso | Vale para o cliente do aviso |
| `ajuda` | Chega a lista dos comandos |

O resumo de `hoje` também chega sozinho às 08:00, nos dias de atendimento. Se um dia ele não chegar, confira se o bot está no ar. Para mudar a hora, use `TEAM_SUMMARY_TIME` no `.env`. Só entram as reuniões marcadas pelo bot.

Para fazer o papel de cliente nos testes, use outro número.

## 5. Conectar a agenda real

1. No [Google Cloud](https://console.cloud.google.com/), crie um projeto e ative a **Google Calendar API**.
2. Configure a tela de login (Google Auth Platform) com a conta dona da agenda. O tipo de usuário depende da conta:
   - **Gmail comum:** use [Personal](https://console.cloud.google.com/auth/overview/personal). A escolha não pode ser mudada depois.
   - **Google Workspace:** use **Internal**.
   - Evite **External** em modo de teste: o acesso expira a cada 7 dias.
3. Crie um cliente OAuth do tipo **Desktop app** e copie o ID e a senha para `GOOGLE_CLIENT_ID` e `GOOGLE_CLIENT_SECRET`, no `.env`.
4. Rode os dois comandos:

```powershell
npm run google:auth
npm run google:check
```

O primeiro mostra um endereço para você entrar com a conta e grava o acesso no `.env`. O segundo lista horários livres, cria um evento de teste com Meet e o apaga em seguida.

Com a agenda conectada, os lembretes começam sozinhos. Para desligá-los, use `REMINDERS_ENABLED=false` no `.env`. Quem marca com menos de 24 horas de antecedência recebe só o de 2 horas.

Cada cliente pode ter até 2 reuniões futuras e precisa marcar com 2 horas de antecedência. Pode cancelar ou remarcar sozinho até 30 minutos antes da reunião; depois disso, o bot chama a equipe. Para mudar, use `MAX_MEETINGS_PER_CLIENT`, `MIN_NOTICE_HOURS` e `CHANGE_NOTICE_MINUTES` no `.env`.

**Fila de espera:** a cada 10 minutos, das 8h às 20h, o bot procura horários que vagaram, também os que você apagar ou mudar direto na agenda. Cada horário é oferecido a um cliente por vez, por ordem de chegada, e passa ao próximo depois de 1 hora. Ele não fica reservado: outro cliente pode marcar antes.

**Depois da reunião:** a mensagem sai 1 hora depois do fim, das 8h às 20h, só para quem não tem outra reunião marcada. Para desligar, use `FOLLOW_UP_ENABLED=false`.

Eventos de dia inteiro, como feriados, só bloqueiam a agenda se estiverem marcados como **Ocupado** no Google Calendar.

## Se algo não funcionar

- **"tive um problema técnico":** a IA falhou. O motivo aparece no terminal: chave errada, limite do plano gratuito ou Gemini fora do ar.
- **O bot não responde e o terminal não mostra nada:** troque `LOG_LEVEL` para `debug` e reinicie. Se nada aparecer quando chega mensagem, a Evolution não está alcançando o bot: confira o firewall e rode `npm run evolution:setup` de novo.
- **"webhook ignorado: sem telefone (lid)":** o WhatsApp mandou um id anônimo no lugar do número, e o bot não teve como identificar o cliente.
- **`Connection Closed` ao responder:** o WhatsApp foi desconectado. Leia o QR code de novo.
- **Trocou o `WEBHOOK_SECRET`:** rode `npm run evolution:setup` de novo e reinicie o bot.

## Privacidade

Na primeira resposta a cada cliente, o bot junta um aviso curto: que é uma assistente virtual com a IA do Google, o que guarda, por quanto tempo e como pedir a exclusão. Mensagens e reuniões passadas são apagadas depois de 180 dias. Os dois se mudam no `.env`, em `PRIVACY_NOTICE` e `DATA_RETENTION_DAYS`.

Para apagar os dados de um cliente que pediu:

```powershell
npm run cliente:apagar -- 5581999999999
```

Antes de atender clientes de verdade, leia [Privacidade e LGPD](docs/privacidade.md): há decisões que são do escritório e de um advogado.

O WhatsApp conectado entrega todas as conversas daquele número à Evolution, que roda no seu computador. Com o `docker-compose.yml` deste projeto, ela não guarda mensagens, contatos nem logs. O bot descarta, sem gravar, quem está fora de `ALLOWED_PHONES`. Mesmo assim, prefira um número só do escritório: a Evolution não é um serviço oficial do WhatsApp, e o número conectado corre risco de bloqueio.

## Atualizar uma instalação antiga

Baixe a versão nova, rode `npm install` e `npm run db:deploy`, e reinicie o bot.

## Desligar

`Ctrl+C` no bot e `docker compose down` para a Evolution. A conexão com o WhatsApp fica guardada.

Para o bot parar de responder sem desligar nada, use `AI_ENABLED=false` no `.env` e reinicie. As mensagens continuam sendo gravadas.

## Autor

Desenvolvido por **Lucas** ([@JorgeLucas2003](https://github.com/JorgeLucas2003)).
