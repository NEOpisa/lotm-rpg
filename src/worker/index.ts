// Worker HTTP: API + encaminhamento para o Durable Object da campanha.
// Arquivos estáticos do frontend são servidos pelo binding ASSETS
// (run_worker_first apenas para /api/*).
import { AuthError, bearer, signTicket, verifySupabaseJwt, verifyTicket } from './auth';
import type { Env } from './env';
import { PersistenceError } from './engine/ports';
import { SupabaseGateway } from './supabase';

export { CampaignRoom } from './campaign-room';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(data, { status, headers: { 'cache-control': 'no-store', ...headers } });

function room(env: Env, campaignId: string) {
  return env.CAMPAIGN_ROOM.get(env.CAMPAIGN_ROOM.idFromName(campaignId));
}

async function requireMember(env: Env, req: Request, campaignId: string) {
  const user = await verifySupabaseJwt(bearer(req), env);
  let m;
  try {
    m = await new SupabaseGateway(env).getMembership(campaignId, user.userId);
  } catch (e) {
    if (e instanceof PersistenceError && e.kind === 'unavailable') throw new HttpError(503, 'db_unavailable', 'banco indisponível');
    throw e;
  }
  if (!m || m.revoked) throw new HttpError(403, 'forbidden', 'você não participa desta campanha');
  return { user, membership: m };
}

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]

  if (parts[1] === 'health') return json({ ok: true, env: env.ENVIRONMENT });

  if (parts[1] === 'config' && req.method === 'GET') {
    // Somente valores públicos.
    return json({ supabaseUrl: env.SUPABASE_URL, supabasePublishableKey: env.SUPABASE_PUBLISHABLE_KEY, environment: env.ENVIRONMENT });
  }

  if (parts[1] === 'campaigns' && parts[2]) {
    const campaignId = parts[2];
    if (!UUID_RE.test(campaignId)) throw new HttpError(400, 'bad_request', 'id de campanha inválido');
    const sub = parts.slice(3).join('/');

    // POST /api/campaigns/:id/ticket  -> ticket de uso único para o WebSocket
    if (sub === 'ticket' && req.method === 'POST') {
      const { user, membership } = await requireMember(env, req, campaignId);
      const ticket = await signTicket({ cid: campaignId, uid: user.userId, role: membership.role, tokExp: user.exp }, env);
      return json({ ticket, role: membership.role, wsPath: `/api/campaigns/${campaignId}/ws` });
    }

    // GET /api/campaigns/:id/ws?ticket=...  (upgrade WebSocket)
    if (sub === 'ws') {
      if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') throw new HttpError(426, 'upgrade_required', 'use WebSocket');
      const claims = await verifyTicket(url.searchParams.get('ticket') ?? '', env);
      if (claims.cid !== campaignId) throw new HttpError(403, 'forbidden', 'ticket de outra campanha');
      return room(env, campaignId).fetch('https://room/ws', {
        headers: { upgrade: 'websocket', 'x-campaign-id': campaignId, 'x-principal': JSON.stringify(claims) },
      });
    }

    // GET /api/campaigns/:id/status  (diagnóstico, participantes)
    if (sub === 'status' && req.method === 'GET') {
      await requireMember(env, req, campaignId);
      return room(env, campaignId).fetch('https://room/internal/status', { headers: { 'x-campaign-id': campaignId } });
    }

    // POST /api/campaigns/:id/members/:userId/revoke  (somente mestre)
    if (parts[3] === 'members' && parts[5] === 'revoke' && req.method === 'POST') {
      const target = parts[4] ?? '';
      if (!UUID_RE.test(target)) throw new HttpError(400, 'bad_request', 'usuário inválido');
      const { membership } = await requireMember(env, req, campaignId);
      if (membership.role !== 'master') throw new HttpError(403, 'forbidden', 'apenas o mestre revoga acessos');
      const changed = await new SupabaseGateway(env).revokeMember(campaignId, target);
      if (!changed) throw new HttpError(404, 'not_found', 'participante não encontrado, já revogado ou é o mestre');
      await room(env, campaignId).fetch('https://room/internal/revoke', {
        method: 'POST',
        headers: { 'x-campaign-id': campaignId, 'content-type': 'application/json' },
        body: JSON.stringify({ userId: target }),
      });
      return json({ ok: true });
    }
  }
  throw new HttpError(404, 'not_found', 'rota não encontrada');
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS ? env.ASSETS.fetch(req) : new Response('not found', { status: 404 });
    }
    const requestId = req.headers.get('cf-ray') ?? crypto.randomUUID();
    try {
      return await route(req, env);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.code, message: e.message, requestId }, e.status);
      if (e instanceof AuthError) return json({ error: 'unauthorized', message: e.message, requestId }, e.status);
      if (e instanceof PersistenceError) {
        console.error(JSON.stringify({ level: 'error', msg: 'api.db_error', kind: e.kind, error: e.message, path: url.pathname, requestId }));
        return json({ error: 'db_error', message: 'erro no banco de dados', requestId }, e.kind === 'unavailable' ? 503 : 500);
      }
      console.error(JSON.stringify({ level: 'error', msg: 'api.unhandled', error: String(e), stack: (e as Error)?.stack, path: url.pathname, requestId }));
      return json({ error: 'internal', message: 'erro interno', requestId }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
