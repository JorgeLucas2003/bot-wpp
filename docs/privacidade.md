# Privacidade e LGPD

O que o bot já faz, o que cada escritório precisa decidir e o que deve passar por um advogado. Este texto é um ponto de partida, não um parecer jurídico.

## O que o bot faz

- **Avisa:** junto da primeira resposta, o cliente fica sabendo que fala com uma assistente virtual, que a IA do Google processa as mensagens, os áudios, as imagens e os documentos, o que é guardado, por quanto tempo e que pode pedir a exclusão. O bot registra quando o aviso saiu.
- **Fila de espera:** guarda o período que o cliente quer e apaga o pedido quando ele passa. A exclusão de um cliente leva os pedidos junto.
- **Apaga no prazo:** mensagens e reuniões passadas saem do banco antes de completar `DATA_RETENTION_DAYS` (180 dias), já contando as cópias de segurança. Um contato sem mensagens nem reuniões sai junto.
- **Atende pedidos:** se o cliente pedir para ver, corrigir ou apagar os dados, a IA chama uma pessoa da equipe. Ela não apaga nada sozinha.
- **Lê fotos e PDFs sem guardá-los:** o arquivo vai para a IA do Google, e o bot grava só um resumo, instruído a deixar de fora nomes de pessoas, documentos, contas, endereços e dados de saúde. CPF, CNPJ, cartão, boleto e e-mail também são retirados pelo código. A IA pode falhar, então trate o resumo como dado do cliente. O original continua no celular do escritório. Para não enviar arquivos à IA, use `READ_FILES=false`.
- **Guarda pouco:** a Evolution não grava conversas, e os logs não trazem o telefone completo, o e-mail nem o que o cliente escreveu.

## Quando um cliente pede a exclusão

1. Confirme que o pedido veio do próprio cliente, pelo número dele.
2. Rode `sudo bot apagar-cliente silva 5581999999999` no servidor, ou `npm run cliente:apagar -- 5581999999999` no computador. O comando mostra o que encontrou e só apaga depois da confirmação.
3. Apague à mão os eventos no Google Calendar e a conversa no celular do escritório.
4. Responda ao cliente.

As cópias de segurança ainda têm os dados por até 8 dias.

## Onde o prazo não chega

O bot não apaga sozinho:

- as conversas no celular do escritório;
- os eventos no Google Calendar, com nome, e-mail e assunto, nem os convites enviados;
- os alertas e os resumos do dia que ele manda ao `ADMIN_WHATSAPP`;
- cópias da pasta do escritório feitas à mão ou pelo provedor do servidor.

## O que o escritório decide

- O prazo de guarda. Os 180 dias são só um valor inicial.
- O texto do aviso, com o nome do escritório (`PRIVACY_NOTICE`), e o endereço da política de privacidade (`PRIVACY_POLICY_URL`).
- Quem responde aos pedidos dos clientes, e por qual canal.
- **Ler ou não os arquivos.** Clientes mandam RG, contratos e laudos. Se o escritório não quiser isso na IA, desligue com `READ_FILES=false`.
- **Usar o Gemini pago.** No gratuito, o Google pode usar as conversas para melhorar os produtos dele, com leitura por pessoas, inclusive de fotos e documentos, e pede que não se envie dado pessoal ([termos](https://ai.google.dev/gemini-api/terms)).

## O que levar a um advogado

- **Os papéis:** em geral, o escritório é o controlador dos dados, e quem instala e mantém o bot é o operador. Isso pede um contrato entre os dois, com as regras de uso, segurança e fim do serviço.
- **A base legal** para guardar as conversas, e se o texto do aviso basta.
- **A política de privacidade** do escritório, citando os serviços que recebem dados: Google (Gemini e Calendar), WhatsApp e o provedor do servidor.
- **O envio de dados ao exterior**, pelos serviços do Google e, se for o caso, pelo servidor. As regras estão na Resolução CD/ANPD nº 19/2024.
- **O encarregado de dados.** Agentes de pequeno porte podem ser dispensados de indicar um, mas precisam manter um canal com os clientes ([Resolução CD/ANPD nº 2/2022](https://www.normasbrasil.com.br/norma/resolucao-2-2022_426801.html)). A dispensa não vale para tratamento de alto risco.
- **Escritórios de saúde, advocacia e parecidos:** as conversas podem trazer dados sensíveis ou sob sigilo profissional. Consulte antes de ligar o bot.
- **O que fazer se houver um vazamento:** quem avisa quem, e em que prazo.
