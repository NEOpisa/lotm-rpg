// Cliente de sessão em tempo real (independente de framework).
// - Reconexão automática com backoff exponencial + jitter ("full jitter").
// - Réplica local do estado: aplica eventos estritamente em ordem de seq,
//   guarda eventos adiantados e pede ressincronização ao detectar lacunas.
// - Ações têm actionId (UUID) estável: reenvio após timeout/reconexão é
//   seguro porque o servidor é idempotente.
// - Nunca presume sucesso: o status vem do ack explícito do servidor.
import type { AckMessage, ActionInput, ClientMessage, ServerMessage } from '../../shared/protocol';
import { applyEvent, applyTick, emptyState, type Role, type SessionState } from '../../shared/state';

export interface SocketLike {
  readonly readyState: number; // 1 = OPEN
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export type ConnectionStatus = 'idle' | 'connecting' | 'syncing' | 'live' | 'reconnecting' | 'revoked' | 'stopped';
export type ActionStatus = 'sending' | 'applied' | 'pending' | 'committed' | 'rejected' | 'unknown';

export interface PendingAction {
  actionId: string;
  msg: Extract<ClientMessage, { type: 'action' }>;
  status: ActionStatus;
  seq?: number;
  lastAck?: AckMessage;
  sentAt: number;
  createdAt: number;
  attempts: number;
}

export interface SessionClientOptions {
  campaignId: string;
  /** Obtém um ticket e abre o WebSocket. */
  openSocket: () => Promise<SocketLike>;
  /** Token atual do Supabase (para reauth quando o JWT expira). */
  getToken?: () => Promise<string>;
  baseDelayMs?: number;
  maxDelayMs?: number;
  ackTimeoutMs?: number;
  giveUpAfterMs?: number;
  pingIntervalMs?: number;
  gapSyncDelayMs?: number;
  random?: () => number;
  now?: () => number;
  newId?: () => string;
}

type Listener = (c: SessionClient) => void;

export class SessionClient {
  state: SessionState;
  role: Role | null = null;
  userId: string | null = null;
  status: ConnectionStatus = 'idle';
  lastPersistedSeq = 0;
  persistWarning: string | null = null;
  presence: { userId: string; role: Role; connections: number }[] = [];
  readonly pending = new Map<string, PendingAction>();
  /** Eventos/ticks recebidos fora de ordem aguardando os anteriores. */
  private readonly buffer = new Map<number, ServerMessage>();
  private socket: SocketLike | null = null;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private gapTimer: ReturnType<typeof setTimeout> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private lastMessageAt = 0;
  private lastPingAt = 0;
  private readonly listeners = new Set<Listener>();
  private readonly waiters = new Map<string, (a: AckMessage) => void>();
  private stopped = false;
  private readonly o: Required<Omit<SessionClientOptions, 'getToken'>> & Pick<SessionClientOptions, 'getToken'>;

  constructor(opts: SessionClientOptions) {
    this.o = {
      baseDelayMs: 500,
      maxDelayMs: 30_000,
      ackTimeoutMs: 8_000,
      giveUpAfterMs: 5 * 60_000,
      pingIntervalMs: 20_000,
      gapSyncDelayMs: 1_000,
      random: Math.random,
      now: () => Date.now(),
      newId: () => crypto.randomUUID(),
      ...opts,
    };
    this.state = emptyState(opts.campaignId);
  }

  get seq() {
    return this.state.seq;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit() {
    for (const l of this.listeners) l(this);
  }

  start() {
    this.stopped = false;
    if (!this.tickTimer) this.tickTimer = setInterval(() => this.tick(), 1000);
    void this.connect();
  }

  stop() {
    this.stopped = true;
    this.status = 'stopped';
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.gapTimer) clearTimeout(this.gapTimer);
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    this.socket?.close(1000, 'client stop');
    this.socket = null;
    this.emit();
  }

  /** Atraso da próxima tentativa: exponencial com "full jitter". */
  nextDelay(attempt: number): number {
    const cap = Math.min(this.o.maxDelayMs, this.o.baseDelayMs * 2 ** Math.min(attempt, 16));
    return Math.floor(this.o.random() * cap);
  }

  private async connect() {
    if (this.stopped) return;
    this.status = this.attempt === 0 ? 'connecting' : 'reconnecting';
    this.emit();
    let ws: SocketLike;
    try {
      ws = await this.o.openSocket();
    } catch {
      this.scheduleReconnect();
      return;
    }
    if (this.stopped) {
      ws.close(1000, 'stopped');
      return;
    }
    this.socket = ws;
    ws.onmessage = (ev) => this.onMessage(String(ev.data));
    ws.onclose = (ev) => {
      if (this.socket !== ws) return;
      this.socket = null;
      if (ev.code === 4003) {
        this.status = 'revoked';
        this.emit();
        return;
      }
      this.scheduleReconnect();
    };
    ws.onerror = () => {
      /* onclose cuida da reconexão */
    };
  }

  private scheduleReconnect() {
    if (this.stopped || this.status === 'revoked') return;
    this.status = 'reconnecting';
    const delay = this.nextDelay(this.attempt++);
    this.emit();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => void this.connect(), delay);
  }

  /** Força queda/reconexão (ex.: rede trocou). */
  reconnectNow() {
    this.socket?.close(4000, 'client reconnect');
  }

  private raw(msg: ClientMessage) {
    const ws = this.socket;
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  requestSync() {
    this.status = 'syncing';
    this.raw({ v: 1, type: 'sync', lastSeq: this.state.seq });
  }

  /**
   * Envia uma ação. Resolve com o primeiro ack definitivo:
   * 'applied' | 'committed' | 'pending' (crítica aguardando banco) | 'rejected'.
   */
  perform(action: ActionInput, actionId = this.o.newId()): Promise<AckMessage> {
    const msg = { v: 1, type: 'action', actionId, campaignId: this.state.campaignId, action } as Extract<ClientMessage, { type: 'action' }>;
    const now = this.o.now();
    this.pending.set(actionId, { actionId, msg, status: 'sending', sentAt: now, createdAt: now, attempts: 1 });
    this.raw(msg);
    this.emit();
    return new Promise((resolve) => this.waiters.set(actionId, resolve));
  }

  private resend(p: PendingAction) {
    p.sentAt = this.o.now();
    p.attempts++;
    this.raw(p.msg);
  }

  private tick() {
    const now = this.o.now();
    // timeouts de ack: reenviar com o MESMO actionId (idempotente)
    for (const p of this.pending.values()) {
      if (p.status !== 'sending') continue;
      if (now - p.createdAt > this.o.giveUpAfterMs) {
        p.status = 'unknown';
        const ack: AckMessage = { v: 1, type: 'ack', actionId: p.actionId, status: 'rejected', code: 'internal', message: 'sem confirmação do servidor', retryable: true };
        this.waiters.get(p.actionId)?.(ack);
        this.waiters.delete(p.actionId);
        this.emit();
      } else if (now - p.sentAt > this.o.ackTimeoutMs) {
        this.resend(p);
      }
    }
    // heartbeat
    if (this.socket && this.socket.readyState === 1) {
      if (now - this.lastPingAt >= this.o.pingIntervalMs) {
        this.lastPingAt = now;
        this.raw({ v: 1, type: 'ping', t: now });
      }
      if (this.lastMessageAt && now - this.lastMessageAt > this.o.pingIntervalMs * 2.5) {
        this.socket.close(4001, 'heartbeat timeout');
      }
    }
  }

  // ------------------------------------------------------------------

  onMessage(data: string) {
    this.lastMessageAt = this.o.now();
    let msg: ServerMessage;
    try {
      msg = JSON.parse(data) as ServerMessage;
    } catch {
      return;
    }
    switch (msg.type) {
      case 'welcome': {
        this.attempt = 0;
        this.role = msg.role;
        this.userId = msg.userId;
        this.lastPersistedSeq = msg.lastPersistedSeq;
        this.requestSync();
        // reenviar ações sem confirmação (mesmo actionId)
        for (const p of this.pending.values()) if (p.status === 'sending') this.resend(p);
        break;
      }
      case 'snapshot': {
        this.state = msg.state;
        this.lastPersistedSeq = msg.lastPersistedSeq;
        for (const k of [...this.buffer.keys()]) if (k <= msg.seq) this.buffer.delete(k);
        this.drain();
        this.status = 'live';
        break;
      }
      case 'event':
      case 'tick': {
        const seq = msg.type === 'event' ? msg.event.seq : msg.seq;
        if (seq <= this.state.seq) break; // duplicado/antigo
        this.buffer.set(seq, msg);
        this.drain();
        if (this.buffer.size > 0) this.scheduleGapSync();
        break;
      }
      case 'synced':
        this.lastPersistedSeq = msg.lastPersistedSeq;
        if (msg.seq === this.state.seq) this.status = 'live';
        else this.requestSync();
        break;
      case 'ack':
        this.onAck(msg);
        break;
      case 'persisted':
        this.lastPersistedSeq = Math.max(this.lastPersistedSeq, msg.upToSeq);
        this.persistWarning = null;
        for (const p of this.pending.values()) {
          if (p.status === 'applied' && p.seq !== undefined && p.seq <= msg.upToSeq) {
            p.status = 'committed';
            this.pending.delete(p.actionId);
          }
        }
        break;
      case 'persist_status':
        this.persistWarning = msg.ok ? null : (msg.error ?? 'persistência atrasada');
        break;
      case 'presence':
        this.presence = msg.members;
        break;
      case 'error':
        if (msg.code === 'access_revoked') {
          this.status = 'revoked';
          this.stopped = true;
        } else if (msg.code === 'auth_expired') {
          void this.reauth();
        }
        break;
      case 'pong':
      case 'reauth_ok':
        break;
    }
    this.emit();
  }

  private drain() {
    for (;;) {
      const next = this.buffer.get(this.state.seq + 1);
      if (!next) break;
      this.buffer.delete(this.state.seq + 1);
      if (next.type === 'event') this.state = applyEvent(this.state, next.event);
      else if (next.type === 'tick') this.state = applyTick(this.state, next.seq);
    }
    if (this.buffer.size === 0 && this.gapTimer) {
      clearTimeout(this.gapTimer);
      this.gapTimer = null;
    }
  }

  private scheduleGapSync() {
    if (this.gapTimer) return;
    this.gapTimer = setTimeout(() => {
      this.gapTimer = null;
      if (this.buffer.size > 0) this.requestSync();
    }, this.o.gapSyncDelayMs);
  }

  private async reauth() {
    if (!this.o.getToken) return;
    try {
      const token = await this.o.getToken();
      this.raw({ v: 1, type: 'reauth', token });
    } catch {
      /* tentará novamente no próximo erro */
    }
  }

  private onAck(a: AckMessage) {
    const p = this.pending.get(a.actionId);
    if (!p) return;
    p.lastAck = a;
    if (a.status === 'rejected' && a.code === 'auth_expired') {
      // renova o token e reenvia a mesma ação
      void this.reauth().then(() => setTimeout(() => this.resend(p), 50));
      return;
    }
    p.seq = a.seq;
    p.status = a.status;
    if (a.status === 'rejected' || a.status === 'committed') this.pending.delete(a.actionId);
    if (a.status === 'applied' && a.seq !== undefined && a.seq <= this.lastPersistedSeq) this.pending.delete(a.actionId);
    const w = this.waiters.get(a.actionId);
    if (w) {
      this.waiters.delete(a.actionId);
      w(a);
    }
  }
}
