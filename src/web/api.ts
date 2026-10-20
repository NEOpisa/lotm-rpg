// Configuração pública vinda do Worker (/api/config) + cliente Supabase do navegador.
// Só a chave PUBLICÁVEL chega aqui; a secret key fica no Worker.
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { SessionClient, type SocketLike } from './realtime/client';

let client: SupabaseClient | null = null;

export async function getSupabase(): Promise<SupabaseClient> {
  if (client) return client;
  const res = await fetch('/api/config');
  if (!res.ok) throw new Error('não foi possível carregar a configuração');
  const cfg = (await res.json()) as { supabaseUrl: string; supabasePublishableKey: string };
  client = createClient(cfg.supabaseUrl, cfg.supabasePublishableKey, {
    auth: { persistSession: true, autoRefreshToken: true },
  });
  return client;
}

export async function accessToken(): Promise<string> {
  const sb = await getSupabase();
  const { data } = await sb.auth.getSession();
  if (!data.session) throw new Error('não autenticado');
  return data.session.access_token;
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { ...(init.headers ?? {}), authorization: `Bearer ${await accessToken()}` },
  });
  const body = (await res.json().catch(() => ({}))) as T & { message?: string };
  if (!res.ok) throw new Error(body.message ?? `erro ${res.status}`);
  return body;
}

export function createSessionClient(campaignId: string): SessionClient {
  return new SessionClient({
    campaignId,
    openSocket: async () => {
      const t = await api<{ ticket: string; wsPath: string }>(`/api/campaigns/${campaignId}/ticket`, { method: 'POST' });
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      return new WebSocket(`${proto}//${location.host}${t.wsPath}?ticket=${encodeURIComponent(t.ticket)}`) as unknown as SocketLike;
    },
    getToken: accessToken,
  });
}
