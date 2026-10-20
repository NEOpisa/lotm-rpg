// Acesso ao Supabase a partir do Worker/Durable Object via PostgREST (fetch).
// Usa a secret key (sb_secret_...) ou a service_role legada — NUNCA enviada ao cliente.
import type { CampaignEvent } from '../shared/state';
import {
  PersistenceError,
  type LoadedSession,
  type Membership,
  type Persistence,
  type PersistBatch,
} from './engine/ports';

export interface SupabaseEnv {
  SUPABASE_URL: string;
  SUPABASE_SECRET_KEY: string;
}

export class SupabaseGateway implements Persistence {
  constructor(
    private readonly env: SupabaseEnv,
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
  ) {}

  private headers(): Record<string, string> {
    const key = this.env.SUPABASE_SECRET_KEY;
    const h: Record<string, string> = { apikey: key, 'content-type': 'application/json', accept: 'application/json' };
    // Chaves legadas (JWT) também vão no Authorization; chaves novas sb_secret_ somente em `apikey`.
    if (key.startsWith('eyJ')) h.authorization = `Bearer ${key}`;
    return h;
  }

  async rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/rpc/${fn}`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(args),
      });
    } catch (e) {
      throw new PersistenceError('unavailable', `network: ${String(e)}`);
    }
    const text = await res.text();
    if (res.ok) return (text ? JSON.parse(text) : null) as T;
    let body: { message?: string; code?: string } = {};
    try {
      body = JSON.parse(text);
    } catch {
      /* corpo não-JSON */
    }
    const message = body.message ?? text.slice(0, 300);
    if (message.startsWith('seq_gap')) {
      const m = /last=(\d+)/.exec(message);
      throw new PersistenceError('gap', message, m ? Number(m[1]) : undefined);
    }
    // 5xx, 408, 429 e erros de conexão do PostgREST são transitórios
    if (res.status >= 500 || res.status === 408 || res.status === 429 || body.code === 'PGRST000' || body.code === 'PGRST001') {
      throw new PersistenceError('unavailable', `http ${res.status}: ${message}`);
    }
    throw new PersistenceError('rejected', `http ${res.status} ${body.code ?? ''}: ${message}`);
  }

  async persistBatch(b: PersistBatch): Promise<{ lastPersistedSeq: number }> {
    const r = await this.rpc<{ last_persisted_seq: number }>('persist_session_batch', {
      p_campaign_id: b.campaignId,
      p_events: b.events,
      p_characters: b.characters,
      p_items: b.items,
      p_item_deletes: b.itemDeletes,
      p_master_notes: b.masterNotes,
      p_log: b.log,
      p_checkpoint: b.checkpoint,
    });
    return { lastPersistedSeq: Number(r.last_persisted_seq) };
  }

  async loadSession(campaignId: string): Promise<LoadedSession | null> {
    const r = await this.rpc<{
      checkpoint: LoadedSession['checkpoint'];
      events: CampaignEvent[];
      last_persisted_seq: number;
    } | null>('load_session', { p_campaign_id: campaignId });
    if (!r) return null;
    const events = r.events.map((e) => ({ ...e, v: 1 as const, campaignId, seq: Number(e.seq), ts: Number(e.ts) }));
    return {
      checkpoint: r.checkpoint ? { seq: Number(r.checkpoint.seq), state: r.checkpoint.state } : null,
      events,
      lastPersistedSeq: Number(r.last_persisted_seq),
    };
  }

  async getMembership(campaignId: string, userId: string): Promise<Membership | null> {
    const r = await this.rpc<{ role: 'master' | 'player'; revoked: boolean; display_name: string } | null>('get_membership', {
      p_campaign_id: campaignId,
      p_user_id: userId,
    });
    return r ? { role: r.role, revoked: r.revoked, displayName: r.display_name } : null;
  }

  async revokeMember(campaignId: string, userId: string): Promise<boolean> {
    return this.rpc<boolean>('revoke_member', { p_campaign_id: campaignId, p_user_id: userId });
  }
}
