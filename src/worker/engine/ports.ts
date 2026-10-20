// Interfaces que isolam o núcleo da sessão do runtime (Durable Object) e
// do banco (Supabase). Os testes usam implementações em memória.
import type { RejectCode, ServerMessage } from '../../shared/protocol';
import type { CampaignEvent, Character, Item, Role, SessionState } from '../../shared/state';

/** Armazenamento durável local (ctx.storage do Durable Object). `put` com várias chaves é atômico. */
export interface DurableStore {
  get<T>(key: string): Promise<T | undefined>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(keys: string[]): Promise<void>;
  list<T>(opts: { prefix: string; start?: string; end?: string; limit?: number }): Promise<Map<string, T>>;
}

export interface PersistBatch {
  campaignId: string;
  events: CampaignEvent[];
  characters: (Character & { campaignId?: string })[];
  items: Item[];
  itemDeletes: { id: string; seq: number }[];
  masterNotes: { id: string; characterId: string | null; body: string; seq: number }[];
  log: { id: string; authorId: string | null; body: string; seq: number }[];
  checkpoint: { seq: number; state: SessionState } | null;
}

export interface LoadedSession {
  checkpoint: { seq: number; state: SessionState } | null;
  events: CampaignEvent[];
  lastPersistedSeq: number;
}

export interface Membership {
  role: Role;
  revoked: boolean;
  displayName?: string;
}

export type PersistenceErrorKind = 'unavailable' | 'gap' | 'rejected';

export class PersistenceError extends Error {
  constructor(
    public readonly kind: PersistenceErrorKind,
    message: string,
    public readonly dbLastPersistedSeq?: number,
  ) {
    super(message);
    this.name = 'PersistenceError';
  }
}

/** Banco persistente (Supabase PostgreSQL). Todas as chamadas devem ser idempotentes. */
export interface Persistence {
  persistBatch(batch: PersistBatch): Promise<{ lastPersistedSeq: number }>;
  /** null => campanha não existe. */
  loadSession(campaignId: string): Promise<LoadedSession | null>;
  /** null => não é participante. */
  getMembership(campaignId: string, userId: string): Promise<Membership | null>;
}

/** Uma conexão de cliente (WebSocket). */
export interface Connection {
  readonly id: string;
  readonly userId: string;
  readonly role: Role;
  /** epoch ms em que o token de acesso expira */
  authExp: number;
  send(msg: ServerMessage): void;
  close(code: number, reason: string): void;
}

export interface Clock {
  now(): number;
}

export interface Scheduler {
  /** Agenda (ou antecipa) um alarme durável para `at` (epoch ms). */
  scheduleAt(at: number): Promise<void>;
}

export interface Logger {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export type TokenVerifier = (token: string) => Promise<{ userId: string; exp: number }>;

export class SessionError extends Error {
  constructor(
    public readonly code: RejectCode | 'session_unavailable',
    message: string,
  ) {
    super(message);
  }
}

export const jsonLogger = (base: Record<string, unknown> = {}): Logger => ({
  info: (msg, data) => console.log(JSON.stringify({ level: 'info', msg, ...base, ...data })),
  warn: (msg, data) => console.warn(JSON.stringify({ level: 'warn', msg, ...base, ...data })),
  error: (msg, data) => console.error(JSON.stringify({ level: 'error', msg, ...base, ...data })),
});
