// Protocolo WebSocket v1 (documentado em docs/PROTOCOL.md).
// Mensagens do cliente são validadas no servidor com zod; nada vindo do
// cliente é confiável além da *intenção* (a ação). Permissões, papel,
// ator, seq e resultados são sempre definidos pelo servidor.
import { z } from 'zod';
import type { CampaignEvent, Role, SessionState } from './state';

export const PROTOCOL_VERSION = 1 as const;
export const MAX_MESSAGE_BYTES = 64 * 1024;

const uuid = z.string().uuid();
const rarity = z.enum(['common', 'rare', 'artifact']);
const attrValue = z.number().int().min(0).max(30);
const attributes = z.record(z.string().min(1).max(24), attrValue).refine((r) => Object.keys(r).length <= 16, 'too_many_attributes');

export const ActionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('character.create'),
    characterId: uuid,
    ownerId: uuid.nullable(),
    name: z.string().trim().min(1).max(80),
    pathway: z.string().trim().max(60).default(''),
    sequence: z.number().int().min(0).max(9).default(9),
    attributes: attributes.default({}),
    maxHp: z.number().int().min(1).max(999),
    maxSanity: z.number().int().min(1).max(999),
  }),
  z.object({
    kind: z.literal('character.update'),
    characterId: uuid,
    expectedVersion: z.number().int().positive().optional(),
    changes: z
      .object({
        hp: z.number().int().min(0).max(999).optional(),
        sanity: z.number().int().min(0).max(999).optional(),
        publicNotes: z.string().max(4000).optional(),
        name: z.string().trim().min(1).max(80).optional(),
        pathway: z.string().trim().max(60).optional(),
        attributes: attributes.optional(),
        maxHp: z.number().int().min(1).max(999).optional(),
        maxSanity: z.number().int().min(1).max(999).optional(),
      })
      .strict()
      .refine((c) => Object.keys(c).length > 0, 'empty_changes'),
  }),
  z.object({
    kind: z.literal('character.set_sequence'),
    characterId: uuid,
    sequence: z.number().int().min(0).max(9),
    expectedVersion: z.number().int().positive().optional(),
  }),
  z.object({
    kind: z.literal('item.add'),
    characterId: uuid,
    itemId: uuid,
    name: z.string().trim().min(1).max(80),
    quantity: z.number().int().min(1).max(999),
    rarity,
  }),
  z.object({ kind: z.literal('item.consume'), itemId: uuid, quantity: z.number().int().min(1).max(999) }),
  z.object({
    kind: z.literal('item.transfer'),
    itemId: uuid,
    toCharacterId: uuid,
    quantity: z.number().int().min(1).max(999),
  }),
  z.object({ kind: z.literal('log.add'), body: z.string().trim().min(1).max(4000) }),
  z.object({ kind: z.literal('master.note'), body: z.string().trim().min(1).max(8000), characterId: uuid.nullable().default(null) }),
]);
export type Action = z.infer<typeof ActionSchema>;
export type ActionInput = z.input<typeof ActionSchema>;

export const ClientMessageSchema = z.discriminatedUnion('type', [
  z.object({ v: z.literal(1), type: z.literal('sync'), lastSeq: z.number().int().min(0) }),
  z.object({ v: z.literal(1), type: z.literal('action'), actionId: uuid, campaignId: uuid, action: ActionSchema }),
  z.object({ v: z.literal(1), type: z.literal('ping'), t: z.number().optional() }),
  z.object({ v: z.literal(1), type: z.literal('reauth'), token: z.string().min(10).max(8192) }),
]);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;

/**
 * Status de confirmação de uma ação:
 *  - applied:   aceita e gravada de forma durável no Durable Object (ordem garantida);
 *               gravação no Supabase ainda em andamento (vira 'persisted' via broadcast).
 *  - committed: confirmada pelo Supabase (operações críticas só chegam a este estado
 *               depois do commit no banco).
 *  - pending:   operação crítica aceita e reservada, aguardando confirmação do banco.
 *               NÃO é sucesso definitivo.
 *  - rejected:  nada foi alterado. `retryable` indica se pode tentar de novo (mesmo actionId).
 */
export type AckStatus = 'applied' | 'committed' | 'pending' | 'rejected';

export type RejectCode =
  | 'invalid_message'
  | 'unsupported_version'
  | 'wrong_campaign'
  | 'forbidden'
  | 'not_found'
  | 'invalid_state'
  | 'stale_version'
  | 'action_id_conflict'
  | 'auth_expired'
  | 'access_revoked'
  | 'persistence_unavailable'
  | 'internal';

export interface AckMessage {
  v: 1;
  type: 'ack';
  actionId: string;
  status: AckStatus;
  seq?: number;
  code?: RejectCode;
  message?: string;
  retryable?: boolean;
  duplicate?: boolean;
}

export type ServerMessage =
  | {
      v: 1;
      type: 'welcome';
      campaignId: string;
      userId: string;
      role: Role;
      connectionId: string;
      serverSeq: number;
      lastPersistedSeq: number;
    }
  | { v: 1; type: 'snapshot'; seq: number; lastPersistedSeq: number; state: SessionState }
  | { v: 1; type: 'event'; event: CampaignEvent; durability: 'durable_local' | 'pending_db' }
  | { v: 1; type: 'tick'; seq: number }
  | { v: 1; type: 'synced'; seq: number; lastPersistedSeq: number }
  | AckMessage
  | { v: 1; type: 'persisted'; upToSeq: number }
  | { v: 1; type: 'persist_status'; ok: boolean; pendingEvents: number; error?: string }
  | { v: 1; type: 'presence'; members: { userId: string; role: Role; connections: number }[] }
  | { v: 1; type: 'pong'; t?: number; serverTime: number }
  | { v: 1; type: 'reauth_ok'; expiresAt: number }
  | { v: 1; type: 'error'; code: RejectCode | 'session_unavailable'; message: string };

/** Ações críticas exigem confirmação do Supabase antes de serem consideradas definitivas. */
export function isCriticalAction(action: Action, rarityOfItem?: string): boolean {
  switch (action.kind) {
    case 'character.set_sequence':
      return true;
    case 'item.consume':
    case 'item.transfer':
      return rarityOfItem !== undefined && rarityOfItem !== 'common';
    default:
      return false;
  }
}
