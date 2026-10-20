# Mesa LOTM — infraestrutura em tempo real

RPG de mesa presencial (Lord of the Mysteries): cada participante usa o próprio celular/computador.

**Arquitetura**

```
Navegador (React/Vite)
  ├─ lê dados permanentes direto do Supabase (protegido por RLS)
  └─ POST /api/campaigns/:id/ticket  →  WebSocket /api/campaigns/:id/ws?ticket=…
                                          │
Cloudflare Worker (src/worker/index.ts) ─┤ valida JWT do Supabase, participação, ticket
                                          ▼
Durable Object CampaignRoom (1 por campanha, SQLite, WebSocket Hibernation)
  ├─ autoridade do estado da sessão, ordem total de eventos (seq)
  ├─ valida permissões/regras (src/worker/engine/decide.ts)
  ├─ grava evento+estado de forma atômica no storage durável ANTES de responder
  ├─ distribui eventos filtrados por papel (segredos só para o mestre)
  └─ outbox durável → Supabase (RPC persist_session_batch), alarme com backoff
Supabase PostgreSQL + Auth (supabase/migrations)
```

Supabase Realtime **não** é usado: toda comunicação em tempo real passa pelo Durable Object.

## Estrutura

| Caminho | Conteúdo |
|---|---|
| `src/shared/state.ts` | modelo de estado + redutor determinístico (`applyEvent`, `replay`, `viewFor`) |
| `src/shared/protocol.ts` | protocolo WebSocket v1 tipado e validado com zod |
| `src/worker/engine/hub.ts` | núcleo da sessão: seq, idempotência, outbox, sync/snapshot, revogação |
| `src/worker/engine/decide.ts` | permissões e regras de jogo no servidor |
| `src/worker/campaign-room.ts` | Durable Object (adaptador do hub, hibernação, alarmes, tickets de uso único) |
| `src/worker/auth.ts` | verificação de JWT (JWKS/ES256 ou HS256 legado) e tickets HMAC |
| `src/worker/supabase.ts` | gateway PostgREST com classificação de erros |
| `src/web/realtime/client.ts` | cliente: reconexão com backoff+jitter, buffer de ordem, reenvio idempotente |
| `supabase/migrations/*.sql` | esquema, RLS e RPCs (versionadas, não destrutivas) |
| `test/` | testes unitários, SQL (PostgreSQL real via PGlite) e integração no runtime real (workerd/Miniflare) |

## Protocolo (v1)

Todas as mensagens têm `v: 1` e `type`. Detalhes em `docs/PROTOCOL.md`.

Cliente → servidor: `sync {lastSeq}`, `action {actionId, campaignId, action}`, `ping`, `reauth {token}`.
Servidor → cliente: `welcome`, `snapshot`, `event {event, durability}`, `tick {seq}`, `synced`, `ack`, `persisted {upToSeq}`, `persist_status`, `presence`, `pong`, `error`.

Envelope de evento: `{ v, seq, eventId, actionId, campaignId, actorId, type, visibility, payload, ts }`.

## Política de confirmação

| Classe | Exemplos | Comportamento |
|---|---|---|
| Reversível | PV, sanidade, notas, item comum, pistas | Gravada atomicamente no storage durável do DO → `ack applied`. Vai ao Supabase pela outbox; quando confirma, todos recebem `persisted {upToSeq}`. Se o banco cair, continua aceitando (a fila é durável, sobrevive a reinícios). |
| Crítica | mudar Sequência, consumir item raro/artefato, transferir raro/artefato | Exige banco acessível e sem pendências **antes**; se não, `rejected persistence_unavailable` (nada muda, pode repetir com o mesmo actionId). Depois de aplicada, só vira `committed` quando o Supabase confirma; se a resposta se perder, fica `pending` e o cliente recebe `ack committed` assim que a outbox confirmar. |

Nunca se indica sucesso definitivo sem confirmação. Operações pendentes nunca ficam só na memória: estão no storage do DO.

## Segurança

- **JWT do Supabase no Worker**: `jose` verifica assinatura (JWKS em `<SUPABASE_URL>/auth/v1/.well-known/jwks.json`, ou HS256 se `SUPABASE_JWT_SECRET` existir), `exp`, `iss = <SUPABASE_URL>/auth/v1`, `aud = authenticated`, `role = authenticated`.
- **Acesso ao DO**: o DO não é acessível pela internet. O Worker valida JWT + participação (`get_membership`) e emite um ticket HMAC de 30 s; no upgrade, o Worker valida o ticket e repassa a identidade ao DO, que impede reuso do ticket (nonce). Papel e ator vêm do servidor, nunca do cliente.
- **Expiração/revogação**: o DO bloqueia ações após o `exp` do JWT até `reauth`; revalida a participação a cada 60 s; o endpoint `/revoke` (só mestre) derruba conexões na hora.
- **Segredos do mestre**: eventos `visibility: master` viram `tick` para jogadores; snapshots de jogadores vêm com `masterNotes: []`; no banco, `master_notes` e eventos secretos têm RLS só para o mestre; checkpoints são só para `service_role`.
- **RLS**: jogadores só leem campanhas das quais participam; nenhuma escrita de estado de jogo pelo cliente (só pelo DO via service_role).
- A secret key do Supabase fica só como secret do Worker. `/api/config` expõe apenas URL e chave publicável.

## Recuperação de falhas

Queda de WS → reconexão com backoff exponencial e full jitter; `sync {lastSeq}` devolve os eventos faltantes ou um snapshot. Eventos fora de ordem ficam em buffer; lacuna persistente dispara nova sincronização. Ações sem ack são reenviadas com o mesmo `actionId` (idempotência por `op:<actionId>` no DO e `unique(campaign_id, action_id)` no banco). Reinício/hibernação do DO → estado relido do storage durável; storage perdido → checkpoint + eventos do Supabase. Supabase fora → outbox durável com retry por alarme; o mestre recebe `persist_status`. Vários dispositivos do mesmo usuário recebem os mesmos eventos (presença conta conexões). Cliente com versão divergente (à frente do servidor) recebe snapshot. Atualização com `expectedVersion` antiga → `stale_version`; no banco, `updated_seq` impede que dados antigos sobrescrevam novos.

## Rodar localmente

```bash
npm install
cp .dev.vars.example .dev.vars      # preencha com seu projeto Supabase
npm run dev                         # build do frontend + wrangler dev em http://localhost:8787
# ou, com hot reload do frontend: em um terminal `npx wrangler dev`, em outro `npm run dev:web`
```

## Testes

```bash
npm test            # 28 testes: unitários, SQL (PGlite) e integração no workerd (Miniflare)
npm run typecheck
```

Cobertura dos requisitos: `test/engine.test.ts` (1–10 + cinco clientes), `test/integration.test.ts` (runtime real: cinco clientes por WebSocket, tickets, segredos, reinício, revogação), `test/sql.test.ts` (RLS, idempotência, ordem, guarda de versão), `test/auth.test.ts` (JWT/tickets).

## Supabase

1. Crie o projeto (plano free). Em **Authentication → URL Configuration**, coloque a URL do Worker como Site URL.
2. Aplique as migrações em ordem (`supabase/migrations/`) pelo SQL Editor ou `supabase db push`.
3. Em **Project Settings → API Keys** copie a URL, a *publishable key* (pública) e a *secret key* (secreta).

## Cloudflare

1. Ajuste `SUPABASE_URL` e `SUPABASE_PUBLISHABLE_KEY` em `wrangler.jsonc` (valores públicos).
2. Defina o segredo: `npx wrangler secret put SUPABASE_SECRET_KEY` (ou no dashboard: Worker → Settings → Variables and Secrets → Add → Secret).
3. Deploy: `npm run deploy:production` — ou conecte o repositório no Workers Builds (build: `npm run build:web`, deploy: `npx wrangler deploy`).
4. Staging separado: `npx wrangler deploy --env staging` com outro projeto Supabase.

Logs: Workers Logs (observability habilitado), em JSON (`outbox.persist_failed`, `membership.revoked`, etc.).

## Limitações conhecidas

- Com o banco fora do ar por muito tempo, ações críticas ficam bloqueadas (por desenho) e a revalidação periódica de participação usa o último valor conhecido (a revogação imediata pelo endpoint continua funcionando).
- Para jogadores, a existência (não o conteúdo) de eventos secretos é visível como `tick`.
- Sem limitação de taxa por usuário ainda; mensagens >64 KB são recusadas.
- O frontend é mínimo (fichas, inventário, Sequência, notas secretas, pistas); as demais funcionalidades do RPG ficam para depois.
