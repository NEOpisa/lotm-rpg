// Durable Object: um por campanha. Autoridade sobre o estado da sessão ativa.
// Usa a WebSocket Hibernation API: o DO pode hibernar com sockets abertos;
// ao acordar, o construtor reanexa as conexões a partir dos "attachments".
import { DurableObject } from 'cloudflare:workers';
import type { Role } from '../shared/state';
import { verifySupabaseJwt, type TicketClaims } from './auth';
import type { Env } from './env';
import { SessionHub } from './engine/hub';
import { SessionError, jsonLogger, type Connection, type DurableStore } from './engine/ports';
import { SupabaseGateway } from './supabase';

interface Attachment {
  id: string;
  userId: string;
  role: Role;
  authExp: number;
}

class WsConnection implements Connection {
  private att: Attachment;
  constructor(private readonly ws: WebSocket) {
    this.att = ws.deserializeAttachment() as Attachment;
  }
  get id() {
    return this.att.id;
  }
  get userId() {
    return this.att.userId;
  }
  get role() {
    return this.att.role;
  }
  get authExp() {
    return this.att.authExp;
  }
  set authExp(v: number) {
    this.att = { ...this.att, authExp: v };
    this.ws.serializeAttachment(this.att);
  }
  send(msg: unknown) {
    this.ws.send(JSON.stringify(msg));
  }
  close(code: number, reason: string) {
    this.ws.close(code, reason);
  }
}

function doStore(storage: DurableObjectStorage): DurableStore {
  return {
    get: (k) => storage.get(k),
    put: (entries) => storage.put(entries),
    delete: async (keys) => {
      for (let i = 0; i < keys.length; i += 128) await storage.delete(keys.slice(i, i + 128));
    },
    list: (opts) => storage.list(opts),
  };
}

export class CampaignRoom extends DurableObject<Env> {
  private hub: SessionHub | null = null;
  private readonly conns = new Map<WebSocket, WsConnection>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const cid = await ctx.storage.get<string>('cid');
      if (cid) this.ensureHub(cid);
      for (const ws of ctx.getWebSockets()) {
        const c = this.connFor(ws);
        this.hub?.attach(c);
      }
    });
  }

  private connFor(ws: WebSocket): WsConnection {
    let c = this.conns.get(ws);
    if (!c) {
      c = new WsConnection(ws);
      this.conns.set(ws, c);
    }
    return c;
  }

  private ensureHub(campaignId: string): SessionHub {
    if (this.hub) {
      if (this.hub.campaignId !== campaignId) throw new SessionError('wrong_campaign', 'DO pertence a outra campanha');
      return this.hub;
    }
    const env = this.env;
    const storage = this.ctx.storage;
    this.hub = new SessionHub(campaignId, {
      store: doStore(storage),
      db: new SupabaseGateway(env),
      clock: { now: () => Date.now() },
      scheduler: {
        scheduleAt: async (at) => {
          const cur = await storage.getAlarm();
          if (cur === null || at < cur) await storage.setAlarm(at);
        },
      },
      logger: jsonLogger({ component: 'campaign-room', campaignId, env: env.ENVIRONMENT }),
      verifyToken: (t) => verifySupabaseJwt(t, env),
      newId: () => crypto.randomUUID(),
      config: env.CHECKPOINT_EVERY ? { checkpointEvery: Number(env.CHECKPOINT_EVERY) } : undefined,
    });
    return this.hub;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const campaignId = req.headers.get('x-campaign-id');
    if (!campaignId) return new Response('missing campaign', { status: 400 });
    if (!(await this.ctx.storage.get('cid'))) await this.ctx.storage.put('cid', campaignId);
    let hub: SessionHub;
    try {
      hub = this.ensureHub(campaignId);
      await hub.init();
    } catch (e) {
      const code = e instanceof SessionError ? e.code : 'internal';
      const status = code === 'not_found' ? 404 : code === 'session_unavailable' ? 503 : 500;
      return Response.json({ error: code, message: (e as Error).message }, { status });
    }

    switch (url.pathname) {
      case '/ws':
        return this.acceptSocket(req, hub);
      case '/internal/revoke': {
        const { userId } = (await req.json()) as { userId: string };
        await hub.revokeUser(userId);
        return Response.json({ ok: true });
      }
      case '/internal/status':
        return Response.json({
          seq: hub.currentSeq,
          lastPersistedSeq: hub.lastPersistedSeq,
          persistFailures: hub.debugMeta.persistFailures,
          pendingCritical: hub.debugMeta.pendingCritical.length,
          connections: this.ctx.getWebSockets().length,
        });
      default:
        return new Response('not found', { status: 404 });
    }
  }

  private async acceptSocket(req: Request, hub: SessionHub): Promise<Response> {
    if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('expected websocket', { status: 426 });
    const claims = JSON.parse(req.headers.get('x-principal') ?? 'null') as TicketClaims | null;
    if (!claims) return new Response('missing principal', { status: 401 });
    // Ticket de uso único: o nonce fica registrado até expirar.
    const nonceKey = `nonce:${claims.nonce}`;
    if (await this.ctx.storage.get(nonceKey)) return new Response('ticket já utilizado', { status: 401 });
    await this.ctx.storage.put(nonceKey, claims.exp);
    void this.cleanupNonces();

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server, [claims.uid]);
    const att: Attachment = { id: crypto.randomUUID(), userId: claims.uid, role: claims.role, authExp: claims.tokExp };
    server.serializeAttachment(att);
    await hub.connect(this.connFor(server));
    return new Response(null, { status: 101, webSocket: client });
  }

  private async cleanupNonces() {
    const now = Date.now();
    const list = await this.ctx.storage.list<number>({ prefix: 'nonce:', limit: 100 });
    const expired = [...list].filter(([, exp]) => exp < now).map(([k]) => k);
    if (expired.length) await this.ctx.storage.delete(expired);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (!this.hub) {
      ws.close(1011, 'session not initialized');
      return;
    }
    const c = this.connFor(ws);
    this.hub.attach(c);
    try {
      await this.hub.handleRaw(c, message);
    } catch (e) {
      console.error(JSON.stringify({ level: 'error', msg: 'ws.message_failed', error: String(e) }));
      c.send({ v: 1, type: 'error', code: 'internal', message: 'erro interno' });
    }
  }

  async webSocketClose(ws: WebSocket, code: number) {
    const c = this.connFor(ws);
    this.hub?.disconnect(c.id);
    this.conns.delete(ws);
    try {
      ws.close(code === 1005 ? 1000 : code, 'closing');
    } catch {
      /* já fechado */
    }
  }

  async webSocketError(ws: WebSocket) {
    const c = this.connFor(ws);
    this.hub?.disconnect(c.id);
    this.conns.delete(ws);
  }

  async alarm() {
    const cid = await this.ctx.storage.get<string>('cid');
    if (!cid) return;
    await this.ensureHub(cid).alarm();
    await this.cleanupNonces();
  }
}
