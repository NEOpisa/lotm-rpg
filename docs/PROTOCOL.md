# Protocolo WebSocket v1

Fonte da verdade: `src/shared/protocol.ts` (tipos + validação zod) e `src/shared/state.ts` (eventos).

## Conexão
1. `POST /api/campaigns/:id/ticket` com `Authorization: Bearer <access_token do Supabase>` → `{ ticket, role, wsPath }`.
2. `GET wsPath?ticket=…` (upgrade). Ticket: HMAC, 30 s, uso único.
3. Servidor envia `welcome {campaignId, userId, role, connectionId, serverSeq, lastPersistedSeq}`.
4. Cliente envia `sync {lastSeq}` → servidor responde com eventos `(lastSeq, serverSeq]` + `synced`, ou `snapshot` (cliente divergente, muito atrasado ou eventos já podados).

## Cliente → servidor
| type | campos |
|---|---|
| `sync` | `lastSeq` |
| `action` | `actionId` (UUID, reutilizado em reenvios), `campaignId`, `action` |
| `ping` | `t?` |
| `reauth` | `token` (novo JWT após expiração) |

Ações: `character.create` (mestre), `character.update` (dono: PV/sanidade/notas; mestre: tudo; `expectedVersion?`), `character.set_sequence` (mestre, crítica), `item.add` (dono: comum; mestre: qualquer), `item.consume` / `item.transfer` (dono ou mestre; crítica se raro/artefato), `log.add` (qualquer participante), `master.note` (mestre, secreta).

## Servidor → cliente
| type | significado |
|---|---|
| `event` | `{event: envelope, durability: durable_local \| pending_db}` |
| `tick` | `{seq}` — evento invisível para este papel (mantém a sequência contínua) |
| `ack` | `{actionId, status: applied \| committed \| pending \| rejected, seq?, code?, retryable?, duplicate?}` |
| `persisted` | `{upToSeq}` — Supabase confirmou até aqui |
| `persist_status` | só mestre: banco indisponível / recuperado |
| `presence` | participantes e nº de conexões |
| `snapshot`, `synced`, `welcome`, `pong`, `reauth_ok`, `error` | ver código |

Envelope: `{v:1, seq, eventId, actionId, campaignId, actorId, type, visibility, payload, ts}`.

Códigos de rejeição: `invalid_message, unsupported_version, wrong_campaign, forbidden, not_found, invalid_state, stale_version, action_id_conflict, auth_expired, access_revoked, persistence_unavailable, internal`.

Códigos de fechamento: `4003` acesso revogado (cliente não reconecta); `4001` heartbeat (cliente reconecta).
