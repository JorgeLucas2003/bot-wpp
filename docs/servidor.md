# Colocar em um servidor

Para o bot atender com o seu computador desligado, ele precisa de um servidor sempre ligado. Estas instruções servem para qualquer servidor com **Ubuntu 24.04**, de qualquer provedor.

- **Memória:** cada escritório usa cerca de 450 MB parado. Com 2 GB dá para um ou dois.
- **Disco:** 20 GB ou mais.
- **Endereço ou domínio:** não precisa. O bot só faz conexões para fora, e nenhuma porta dele fica aberta na internet.

Cada escritório tem a própria instalação, com WhatsApp, agenda, chaves e banco separados. O código é um só, e os dados ficam fora dele:

```
/opt/bot-wpp                  o código (este repositório)
/srv/bot-wpp/silva/           tudo do escritório "silva"
  .env                        senhas e configurações
  negocio.md                  o que a IA sabe do escritório
  dados/                      o banco do bot
  backups/                    as cópias diárias do banco
```

## 1. Preparar o servidor (uma vez)

Entre no servidor por SSH e rode:

```bash
sudo apt update && sudo apt install -y docker.io docker-compose-v2 git openssl unattended-upgrades
sudo git clone https://github.com/JorgeLucas2003/bot-wpp /opt/bot-wpp
sudo ln -s /opt/bot-wpp/servidor/bot /usr/local/bin/bot
```

Ou deixe o servidor se preparar sozinho: ao criar a máquina, cole o conteúdo de [`servidor/nuvem.yaml`](../servidor/nuvem.yaml) no campo de inicialização do provedor. Leva uns 10 minutos, e `cloud-init status` mostra quando terminou.

Entre no servidor com chave SSH, e não com senha. No firewall do provedor, deixe aberta só a porta 22. **Na Oracle Cloud, não use o `ufw`:** segundo a [documentação dela](https://docs.oracle.com/en-us/iaas/Content/Compute/known-issues.htm#ufw), a máquina pode não ligar mais.

### Na Oracle Cloud gratuita

- Fique em uma máquina **VM.Standard.A1.Flex** com a imagem **Ubuntu 24.04** (a comum, não a "Minimal"). O limite gratuito é de 2 processadores e 12 GB somados, só na região principal da conta, que não pode ser trocada depois.
- Para um escritório, use **1 processador e 2 GB**. A Oracle pode retirar máquinas ociosas, e [uma das condições](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) é usar menos de 20% da memória. Em uma máquina maior, o bot ficaria abaixo disso.
- Crie a rede antes da máquina, em **Networking → Virtual cloud networks → Start VCN Wizard**. Sem ela, a tela de criação pode não deixar ligar o IP público.
- "Out of capacity" quer dizer que não há vaga gratuita na região naquele momento. Salve a configuração com **Save as stack** e tente de novo em outros horários.
- O risco não some: não há garantia de serviço no plano gratuito. Mantenha uma cópia da pasta do escritório fora de lá.

## 2. Criar um escritório

O nome é um apelido curto, só com letras minúsculas, números e hífens.

```bash
sudo bot novo silva
sudo nano /srv/bot-wpp/silva/.env
sudo nano /srv/bot-wpp/silva/negocio.md
```

As senhas internas já vêm criadas. No `.env`, preencha:

| Campo | O que colocar |
|---|---|
| `ALLOWED_PHONES` | seus números de teste. Só troque por `*` (todos) quando os testes passarem |
| `GEMINI_API_KEY` | a chave do Gemini, de preferência uma por escritório e no plano pago |
| `ADMIN_WHATSAPP` | quem recebe os pedidos de atendimento humano |
| `GOOGLE_CLIENT_ID` e `GOOGLE_CLIENT_SECRET` | do Google Cloud, como no passo 5 do [README](../README.md) |

Depois ligue tudo:

```bash
sudo bot subir silva
sudo bot conectar silva
sudo bot agenda silva
```

- `conectar` mostra o QR code no próprio terminal. Leia com o celular do bot.
- `agenda` mostra um endereço para abrir no seu navegador. No fim, a página dá erro, e isso é esperado: copie o endereço dela e cole no terminal.

Para outro escritório, repita este passo com outro nome.

## 3. No dia a dia

| Comando | Para que serve |
|---|---|
| `sudo bot status` | ver o que está no ar |
| `sudo bot logs silva` | acompanhar o bot |
| `sudo bot subir silva` | aplicar uma mudança no `.env` ou no `negocio.md` |
| `sudo bot apagar-cliente silva 5581999999999` | apagar os dados de um cliente |
| `sudo bot parar silva` | desligar, sem apagar nada |
| `sudo bot atualizar` | baixar a versão nova, copiar os bancos e reiniciar todos |

Se o bot cair ou o servidor reiniciar, tudo volta sozinho. A exceção é o que foi desligado com `parar`.

Se o WhatsApp desconectar, o bot não consegue avisar. O sinal é o resumo das 08:00 não chegar ao `ADMIN_WHATSAPP` em um dia de atendimento. Para reconectar, use `sudo bot conectar silva`.

## 4. Cópias de segurança

Toda madrugada o bot copia o banco para `backups/` e apaga as cópias com mais de 7 dias (`BACKUP_KEEP_DAYS`).

**Elas ficam no mesmo servidor.** Para não perder tudo com ele, ligue as cópias automáticas do provedor ou, de vez em quando, baixe a pasta do escritório para um lugar seguro. Ela contém senhas e dados de clientes.

Para voltar a uma cópia:

```bash
sudo bot restaurar silva /srv/bot-wpp/silva/backups/bot-2026-12-24.db
```

O banco atual é guardado antes. A cópia não inclui a sessão do WhatsApp: em um servidor novo, leia o QR code de novo.

Se um cliente pediu a exclusão depois da data da cópia, os dados dele voltam. Apague de novo.

## 5. Trazer o bot que estava no computador

1. Desligue o bot no computador e, no celular, remova o aparelho conectado. **Os dois ligados ao mesmo tempo responderiam em dobro.**
2. Crie o escritório no servidor, copiando do `.env` antigo as chaves e a configuração. Mantenha `EVOLUTION_API_KEY`, `WEBHOOK_SECRET` e `EVOLUTION_DB_PASSWORD` do novo.
3. Para manter o histórico e os lembretes, copie o arquivo `dev.db` para o servidor e rode `sudo bot restaurar silva dev.db`.
