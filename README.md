# ZACBOT: avisos por WhatsApp

Servidor Node.js que liga o WhatsApp de cada empresa (via [Baileys](https://github.com/WhiskeySockets/Baileys)) e envia mensagens por HTTP. As sessões ficam no Redis e sobrevivem a reinícios.

Há dois modos por sessão:

- **`notify`** (usado pelo Ordemfy): só envia avisos de texto. Não abre, não registra e não repassa mensagens recebidas.
- **com webhook** (sem `mode`): recebe mensagens, repassa ao `LOVABLE_WEBHOOK_URL` e responde. Detalhes no fim.

A conexão não é oficial da Meta: o WhatsApp pode bloquear números novos ou que enviem em massa.

## API do modo notify

Tudo em `/session` exige o header `x-api-key`. Erros têm sempre o formato `{ "error": "codigo", "message": "texto" }`. `userId` casa com `^[a-zA-Z0-9_-]{3,64}$` (UUID serve).

### `POST /session/start`

```json
{ "userId": "uuid-da-conexao", "mode": "notify" }
```

`200` com o estado (abaixo). Pode ser chamado de novo a qualquer momento: devolve o estado atual, adianta a próxima tentativa se a sessão caiu e gera outro QR depois de `qr_expired` ou `logged_out`.

Erros: `400 invalid_userId`, `400 invalid_mode`, `409 mode_conflict`, `429 max_sessions_reached`, `503 shutting_down`.

### `GET /session/status/:userId`

```json
{
  "userId": "uuid-da-conexao",
  "mode": "notify",
  "status": "waiting_qr",
  "qr": "data:image/png;base64,...",
  "pairingCode": null,
  "phone": null,
  "lastError": null,
  "reconnectAttempts": 0
}
```

| `status` | Significado | O que fazer |
|---|---|---|
| `not_started` | Não existe sessão nem credencial | `start` |
| `connecting` | Abrindo conexão | esperar |
| `waiting_qr` | QR (`qr`) ou código (`pairingCode`) na tela | ler no celular |
| `qr_expired` | Ninguém leu a tempo; parou de tentar | `start` |
| `connected` | Pronta para enviar; `phone` é o número | |
| `reconnecting` | Queda curta. Com `"restoring": true`, há credencial no Redis e o servidor ainda vai conectar (boot ou troca de versão) | esperar |
| `disconnected` | Fora há muito tempo; segue tentando a cada 15 min | esperar ou `start` |
| `logged_out` | Aparelho removido no celular; credenciais apagadas | `start` |

`lastError`: `null` ou `logged_out`, `qr_expired`, `forbidden`, `client_outdated`, `timed_out`, `multidevice_mismatch`, `connection_closed`, `connection_replaced`, `bad_session`, `service_unavailable`, `connection_failed`, `credentials_missing`, `code_NNN`.

### `POST /session/pairing-code`

Para quem usa o sistema no mesmo celular do WhatsApp e não tem como ler o QR. Dispensa o `start`.

```json
{ "userId": "uuid-da-conexao", "phone": "11987654321" }
```

`200 { "code": "ABCD1234" }`. No celular: Aparelhos conectados → Conectar um aparelho → Conectar com número de telefone. Repetir em menos de 1 min devolve o mesmo código. O código vence com a janela de pareamento (cerca de 2 min e meio) e o estado passa a `qr_expired`.

Erros: `400 missing_fields`, `400 invalid_phone`, `409 already_paired`, `409 mode_conflict`, `429 max_sessions_reached`, `503 shutting_down`, `503 try_again`, `504 pairing_code_timeout`.

### `POST /session/status-batch`

```json
{ "userIds": ["uuid-1", "uuid-2"] }
```

Até 200 por chamada, sem QR, na mesma ordem: `200 { "sessions": [{ "userId", "status", "phone", "lastError" }] }`. Erros: `400 invalid_userIds`, `400 invalid_userId`.

### `POST /session/send`

```json
{ "userId": "uuid-da-conexao", "number": "(11) 98765-4321", "message": "Sua OS está pronta", "idempotencyKey": "os-123:pronta" }
```

`number` aceita com ou sem 55 e com ou sem o 9º dígito; número estrangeiro deve começar com `+`. `idempotencyKey`: até 200 caracteres entre letras, números e `_ . : -`; vale por 7 dias e por `userId`. Sem ela, o servidor cria uma e devolve.

| HTTP | Corpo | Significado |
|---|---|---|
| `200` | `{ ok: true, status: "sent", to, id, idempotencyKey, replayed }` | O WhatsApp confirmou. `replayed: true` = era repetição, nada saiu de novo |
| `202` | `{ ok: false, status: "queued", idempotencyKey, replayed }` | Aceito e ainda na fila. **Repita o mesmo pedido, com a mesma chave e o mesmo `userId`**, para saber o resultado |
| `400` | `missing_fields`, `invalid_message` (até 4096), `invalid_number`, `invalid_idempotencyKey`, `invalid_userId` | Corrigir o pedido |
| `409` | `session_not_connected` | Não saiu; a chave continua livre |
| `409` | `idempotency_key_conflict` | A chave já foi usada com outro número ou texto. `state` diz o que houve com o primeiro pedido: `sent` (com `id`), `failed` ou `queued` |
| `410` | `expired` | Passou de 30 min na fila e foi descartado |
| `422` | `number_not_on_whatsapp` | Definitivo para esta chave |
| `429` | `queue_full` | 200 avisos na fila deste número |
| `502` | `message_rejected` (com `providerCode`), `send_failed` | Recusado, ou sem confirmação depois de 5 tentativas (pode ter chegado) |
| `503` | `shutting_down` | Reiniciando; repita |

Depois de um `202`, não troque de número: o aviso pode sair pelo primeiro e o cliente receberia dois. Espere um resultado definitivo.

O tempo limite do cliente HTTP deve passar de `NOTIFY_HTTP_WAIT_MS` (20 s); 30 s é uma boa escolha.

### `POST /session/stop`

`{ "userId" }` → `200 { ok: true, userId }`. Remove o servidor da lista de aparelhos conectados do celular (se estiver conectado), apaga as credenciais e descarta a fila.

### `GET /health`

Público: `{ "ok": true }`, ou `503` com o Redis fora. Com `x-api-key`, inclui memória, sessões por estado e tamanho da fila morta. `GET /session/list` lista as sessões desta instância.

## Como funciona

- **Privacidade.** No modo notify, os manipuladores do Baileys que descriptografam mensagens são trocados por um que só confirma o recebimento. Passam apenas mensagens de serviço do próprio celular (chaves e fim do pareamento). Telefone e texto não vão para o log.
- **O que fica no Redis.** O texto do aviso, por 72 h, porque o WhatsApp pede reenvio quando o aparelho do cliente não consegue descriptografar; sem ele o cliente vê "Aguardando mensagem". O resultado do envio (com o telefone de destino), por 7 dias. As credenciais, até o `stop`.
- **Ritmo.** Uma fila por número conectado, com intervalo aleatório de 4 a 12 s.
- **Queda no meio do envio.** O ID da mensagem é calculado a partir da chave de idempotência, então a nova tentativa sai com o mesmo ID.
- **Duas instâncias.** Cada sessão tem uma trava no Redis (30 s, renovada a cada 10 s). A segunda instância responde consultas e aceita envios, mas só conecta quando a primeira solta a trava ou some.
- **Desligamento (SIGTERM).** Quem espera recebe `202`, o envio em curso termina, a fila fica no Redis e a próxima instância continua.

## Variáveis de ambiente

| Variável | Padrão | |
|---|---|---|
| `API_KEY` | obrigatória | `openssl rand -hex 32` |
| `REDIS_URL` | obrigatória | Use persistência (AOF): perder o Redis é perder os pareamentos |
| `PORT` | `3000` | O Railway define |
| `LOG_LEVEL` | `info` | |
| `MAX_SESSIONS_PER_INSTANCE` | `300` | Teto para sessões novas; as já pareadas sempre são restauradas |
| `RESTORE_STAGGER_MS` | `250` | Espera entre sessões restauradas no boot |
| `RECONNECT_INITIAL_MS` / `RECONNECT_MAX_MS` | `3000` / `60000` | Espera crescente |
| `RECONNECT_MAX_ATTEMPTS` | `10` | Depois disso, notify passa ao intervalo longo |
| `NOTIFY_RECONNECT_LONG_MS` | `900000` | |
| `NOTIFY_RECONNECT_GRACE_MS` | `60000` | Queda mais curta que isso ainda aceita avisos |
| `NOTIFY_SEND_INTERVAL_MIN_MS` / `_MAX_MS` | `4000` / `12000` | Ritmo por número |
| `NOTIFY_HTTP_WAIT_MS` | `20000` | Espera do `send` antes do `202` |
| `NOTIFY_ACK_TIMEOUT_MS` | `15000` | Espera da confirmação do WhatsApp |
| `NOTIFY_MAX_ATTEMPTS` / `NOTIFY_RETRY_DELAY_MS` | `5` / `5000` | |
| `NOTIFY_QUEUE_MAX` / `NOTIFY_QUEUE_MAX_AGE_MIN` | `200` / `30` | |
| `NOTIFY_IDEMPOTENCY_DAYS` | `7` | |
| `NOTIFY_RETRY_STORE_HOURS` | `72` | |
| `NOTIFY_LOCK_TTL_MS` / `NOTIFY_LOCK_RENEW_MS` / `NOTIFY_RECONCILE_MS` | `30000` / `10000` / `5000` | Trava entre instâncias |
| `NOTIFY_CONNECT_TIMEOUT_MS` / `NOTIFY_QR_WINDOW_MS` | `90000` / `200000` | |
| `SHUTDOWN_GRACE_MS` | `10000` | Precisa ser menor que a drenagem do Railway |
| `LEGACY_CLEANUP` | vazia | `simular` ou `apagar`; veja abaixo |
| `WEBHOOK_SECRET` | vazia | Só o modo com webhook |
| `LOVABLE_WEBHOOK_URL`, `WEBHOOK_RETRY_ATTEMPTS`, `RESPONSE_DELAY_MIN_MS`, `RESPONSE_DELAY_MAX_MS`, `MESSAGE_DEBOUNCE_MS` | | Só o modo com webhook |

## Railway

O `Dockerfile` basta; não há `railway.json`. Configure no painel do serviço:

| Onde | Valor |
|---|---|
| Build | Dockerfile, sem Custom Start Command |
| Healthcheck Path | `/health` |
| Healthcheck Timeout | `60` s |
| Restart Policy | On Failure, 10 tentativas |
| Réplicas | `1` |
| Overlap | `0` a `10` s (a trava impede disputa, mas a nova só conecta quando a antiga sai) |
| Draining | `20` s. **Sem isso o padrão é 0**: o processo é morto junto com o SIGTERM, e a nova instância espera a trava vencer (30 s) |

Os dois últimos também existem como variáveis: `RAILWAY_DEPLOYMENT_OVERLAP_SECONDS` e `RAILWAY_DEPLOYMENT_DRAINING_SECONDS`.

### Limpeza do modo com webhook

Apaga sessões antigas, credenciais e a fila morta (que guarda conversas de clientes). Nunca toca em conexões notify.

```bash
node scripts/limpar-legado.js            # só mostra
node scripts/limpar-legado.js --apagar   # apaga, sem volta
```

Sem terminal: defina `LEGACY_CLEANUP=simular`, faça o deploy e leia o log; depois `apagar`, e remova a variável em seguida, porque ela age a cada boot.

## Desenvolvimento

```bash
cp .env.example .env   # preencha API_KEY e REDIS_URL
npm ci && npm run dev
npm test
```

Os testes usam o Baileys real ligado a um servidor de WhatsApp de mentira (`test/helpers/fakeWhatsApp.js`) e um Redis em memória. Nenhum número real. Com `TEST_REDIS_URL=redis://127.0.0.1:6379/15` rodam contra um Redis de verdade (**o banco indicado é apagado**).

Memória por sessão: `REDIS_URL=... npm run bench:memoria -- 130`.

```
src/
├── server.js, app.js, config.js
├── routes/session.js
├── services/
│   ├── notify/            # modo notify: manager (conexão), queue (envio), socket (Baileys)
│   ├── sessionManager.js  # modo com webhook
│   ├── whatsappClient.js
│   ├── redisAuthState.js
│   └── legacyCleanup.js
└── utils/
```

## Modo com webhook

`POST /session/start { userId }` sem `mode`. Além de `send`, aceita `send-audio`, `send-image`, `presence`, `mark-read` e `GET contact-presence/:userId/:jid`. `idempotencyKey` não vale aqui.

Cada mensagem recebida vira um `POST` em `LOVABLE_WEBHOOK_URL`, com `x-api-key`, `x-webhook-signature` (HMAC-SHA256 do corpo com `WEBHOOK_SECRET`, em hex) e `x-idempotency-key` (igual ao `messageId`). Se a resposta for `{ "response": "texto" }`, o texto é enviado ao contato. Falhas definitivas vão para a fila morta no Redis (`wa:webhook:dlq`).

## Licença

MIT
