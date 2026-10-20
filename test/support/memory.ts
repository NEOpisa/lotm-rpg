// Implementações em memória para testar o núcleo da sessão fora do runtime.
import type { ServerMessage } from '../../src/shared/protocol';
import type { Role } from '../../src/shared/state';
import { SessionHub, type HubConfig } from '../../src/worker/engine/hub';
import type { Connection, DurableStore, Logger } from '../../src/worker/engine/ports';
import { SupabaseGateway } from '../../src/worker/supabase';
import type { SocketLike } from '../../src/web/realtime/client';
import type { FakeSupabase } from './supabase-fake';

/** Simula ctx.storage: valores clonados (como serialização real), put atômico. Sobrevive a "reinícios". */
export class MemoryStore implements DurableStore {
  readonly data = new Map<string, string>();
  failPuts = 0;
  async get<T>(k: string) {
    const v = this.data.get(k);
    return v === undefined ? undefined : (JSON.parse(v) as T);
  }
  async put(entries: Record<string, unknown>) {
    if (this.failPuts > 0) {
      this.failPuts--;
      throw new Error('simulated storage failure');
    }
    const staged = Object.entries(entries).map(([k, v]) => [k, JSON.stringify(v)] as const);
    for (const [k, v] of staged) this.data.set(k, v);
  }
  async delete(keys: string[]) {
    for (const k of keys) this.data.delete(k);
  }
  async list<T>(o: { prefix: string; start?: string; end?: string; limit?: number }) {
    const keys = [...this.data.keys()]
      .filter((k) => k.startsWith(o.prefix) && (!o.start || k >= o.start) && (!o.end || k < o.end))
      .sort()
      .slice(0, o.limit ?? Infinity);
    return new Map(keys.map((k) => [k, JSON.parse(this.data.get(k)!) as T]));
  }
}

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

export class FakeClock {
  t = 1_800_000_000_000;
  now = () => this.t;
}

export function makeHub(
  campaignId: string,
  store: MemoryStore,
  sb: FakeSupabase,
  clock: FakeClock,
  config: Partial<HubConfig> = {},
  tokens: Map<string, { userId: string; exp: number }> = new Map(),
) {
  const alarms: number[] = [];
  const hub = new SessionHub(campaignId, {
    store,
    db: new SupabaseGateway({ SUPABASE_URL: sb.url, SUPABASE_SECRET_KEY: sb.secretKey }, sb.fetch),
    clock,
    scheduler: { scheduleAt: async (at) => void alarms.push(at) },
    logger: silentLogger,
    verifyToken: async (t) => {
      const v = tokens.get(t);
      if (!v) throw new Error('invalid token');
      return v;
    },
    newId: () => crypto.randomUUID(),
    config: { dbTimeoutMs: 2000, checkpointEvery: 5, ...config },
  });
  return { hub, alarms };
}

let connCounter = 0;

/**
 * Par "WebSocket em memória": lado cliente (SocketLike usado pelo SessionClient)
 * ligado a uma Connection do hub. Entregas são assíncronas, como na rede.
 */
export class MemorySocket implements SocketLike {
  readyState = 0;
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  readonly conn: Connection;
  /** Mensagens do servidor -> cliente (para inspeção). */
  readonly received: ServerMessage[] = [];
  /** Se definido, mensagens do servidor são descartadas (simula perda de pacotes). */
  dropIncoming = false;
  private clientClosed = false;

  constructor(
    private hub: SessionHub,
    userId: string,
    role: Role,
    authExp: number,
  ) {
    const self = this;
    this.conn = {
      id: `conn-${++connCounter}`,
      userId,
      role,
      authExp,
      send(msg) {
        if (self.readyState !== 1) throw new Error('socket closed');
        self.received.push(msg);
        if (self.dropIncoming) return;
        const data = JSON.stringify(msg);
        // como num WebSocket real, o que foi enviado antes do close do servidor ainda chega
        setTimeout(() => !self.clientClosed && self.onmessage?.({ data }), 0);
      },
      close(code, reason) {
        self.serverClosed(code, reason);
      },
    };
  }

  async open() {
    this.readyState = 1;
    await this.hub.connect(this.conn);
    this.onopen?.({});
  }

  send(data: string) {
    if (this.readyState !== 1) throw new Error('not open');
    setTimeout(() => void this.hub.handleRaw(this.conn, data), 0);
  }

  close(code = 1000, reason = '') {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.clientClosed = true;
    this.hub.disconnect(this.conn.id);
    setTimeout(() => this.onclose?.({ code, reason }), 0);
  }

  private serverClosed(code: number, reason: string) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    setTimeout(() => this.onclose?.({ code, reason }), 0);
  }

  /** Queda de rede abrupta. */
  drop() {
    this.close(1006, 'network drop');
  }
}

export const flushTimers = (ms = 5) => new Promise((r) => setTimeout(r, ms));

export async function until(cond: () => boolean, timeoutMs = 3000, msg = 'condition') {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${msg}`);
    await flushTimers(5);
  }
}
