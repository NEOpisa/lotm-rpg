// SessionHub — núcleo do coordenador de uma campanha.
// Roda dentro do Durable Object (uma instância por campanha), mas não
// depende do runtime: recebe armazenamento, banco, relógio e agendador
// por injeção. Responsável por:
//   * ordem total dos eventos (seq), idempotência por actionId;
//   * validação de permissões (decide.ts) e aplicação ao estado;
//   * fila durável de saída (outbox) para o Supabase, com retry e backoff;
//   * distribuição filtrada por papel (segredos só para o mestre);
//   * recuperação (sync incremental ou snapshot) após reconexão/reinício.
import {
  ClientMessageSchema,
  MAX_MESSAGE_BYTES,
  type AckMessage,
  type Action,
  type ClientMessage,
  type RejectCode,
  type ServerMessage,
} from '../../shared/protocol';
import {
  applyEvent,
  emptyState,
  replay,
  viewFor,
  visibilityOf,
  type CampaignEvent,
  type Role,
  type SessionState,
} from '../../shared/state';
import { decide, type Decision } from './decide';
import {
  PersistenceError,
  SessionError,
  type Clock,
  type Connection,
  type DurableStore,
  type Logger,
  type Persistence,
  type PersistBatch,
  type Scheduler,
  type TokenVerifier,
} from './ports';

export interface HubConfig {
  checkpointEvery: number;
  retainEvents: number;
  maxCatchUp: number;
  membershipTtlMs: number;
  dbTimeoutMs: number;
  flushDelayMs: number;
  maxBackoffMs: number;
}

export const DEFAULT_CONFIG: HubConfig = {
  checkpointEvery: 50,
  retainEvents: 2000,
  maxCatchUp: 500,
  membershipTtlMs: 60_000,
  dbTimeoutMs: 8_000,
  flushDelayMs: 250,
  maxBackoffMs: 60_000,
};

export interface Meta {
  campaignId: string;
  seq: number;
  lastPersistedSeq: number;
  lastCheckpointSeq: number;
  persistFailures: number;
  lastPersistError: string | null;
  /** operações críticas aplicadas aguardando confirmação do Supabase */
  pendingCritical: { actionId: string; seq: number; actorId: string }[];
}

export interface OpRecord {
  actionId: string;
  hash: string;
  seq: number;
  status: 'applied' | 'committed' | 'pending';
  critical: boolean;
  actorId: string;
  ts: number;
}

export interface HubDeps {
  store: DurableStore;
  db: Persistence;
  clock: Clock;
  scheduler: Scheduler;
  logger: Logger;
  verifyToken: TokenVerifier;
  newId: () => string;
  config?: Partial<HubConfig>;
}

export const evKey = (seq: number) => `ev:${String(seq).padStart(12, '0')}`;
const opKey = (actionId: string) => `op:${actionId}`;

export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(',')}}`;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new PersistenceError('unavailable', `timeout after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

export class SessionHub {
  readonly cfg: HubConfig;
  private state!: SessionState;
  private meta!: Meta;
  private initPromise: Promise<void> | null = null;
  private readonly conns = new Map<string, Connection>();
  private readonly membership = new Map<string, { role: Role; revoked: boolean; checkedAt: number }>();
  private chain: Promise<unknown> = Promise.resolve();
  private flushing: Promise<boolean> | null = null;

  constructor(
    readonly campaignId: string,
    private readonly deps: HubDeps,
  ) {
    this.cfg = { ...DEFAULT_CONFIG, ...deps.config };
  }

  // ------------------------------------------------------------------
  // Inicialização / recuperação
  // ------------------------------------------------------------------

  init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.doInit().catch((e) => {
        this.initPromise = null; // permite nova tentativa
        throw e;
      });
    }
    return this.initPromise;
  }

  private async doInit(): Promise<void> {
    const { store, db, logger } = this.deps;
    const meta = await store.get<Meta>('meta');
    if (meta) {
      const state = await store.get<SessionState>('state');
      if (!state) throw new SessionError('internal', 'estado local corrompido: meta sem state');
      this.meta = meta;
      this.state = state;
      logger.info('session.restored_from_do_storage', { seq: meta.seq, lastPersistedSeq: meta.lastPersistedSeq });
      if (meta.lastPersistedSeq < meta.seq) await this.deps.scheduler.scheduleAt(this.deps.clock.now());
      return;
    }
    // Primeira ativação (ou armazenamento local perdido): reconstrói do Supabase.
    let loaded;
    try {
      loaded = await withTimeout(db.loadSession(this.campaignId), this.cfg.dbTimeoutMs);
    } catch (e) {
      logger.error('session.bootstrap_failed', { error: String(e) });
      throw new SessionError('session_unavailable', 'banco indisponível para carregar a campanha; tente novamente');
    }
    if (!loaded) throw new SessionError('not_found', 'campanha não encontrada');
    const base = loaded.checkpoint?.state ?? emptyState(this.campaignId);
    const state = replay(base, loaded.events);
    const meta2: Meta = {
      campaignId: this.campaignId,
      seq: state.seq,
      lastPersistedSeq: state.seq,
      lastCheckpointSeq: loaded.checkpoint?.seq ?? 0,
      persistFailures: 0,
      lastPersistError: null,
      pendingCritical: [],
    };
    const entries: Record<string, unknown> = { meta: meta2, state };
    for (const ev of loaded.events.slice(-100)) entries[evKey(ev.seq)] = ev;
    await this.putChunked(entries);
    this.meta = meta2;
    this.state = state;
    logger.info('session.bootstrapped_from_db', { seq: state.seq, checkpointSeq: meta2.lastCheckpointSeq, events: loaded.events.length });
  }

  /** put atômico até 128 chaves por chamada (limite do Durable Object). meta/state vão por último. */
  private async putChunked(entries: Record<string, unknown>) {
    const keys = Object.keys(entries).filter((k) => k !== 'meta' && k !== 'state');
    for (let i = 0; i < keys.length; i += 100) {
      const chunk: Record<string, unknown> = {};
      for (const k of keys.slice(i, i + 100)) chunk[k] = entries[k];
      await this.deps.store.put(chunk);
    }
    await this.deps.store.put({ meta: entries.meta, state: entries.state });
  }

  get currentSeq() {
    return this.meta.seq;
  }
  get lastPersistedSeq() {
    return this.meta.lastPersistedSeq;
  }
  /** Para testes e diagnóstico. */
  get debugState(): SessionState {
    return this.state;
  }
  get debugMeta(): Meta {
    return this.meta;
  }

  // ------------------------------------------------------------------
  // Conexões
  // ------------------------------------------------------------------

  /** Reanexa conexão já existente (ex.: DO acordou da hibernação). Não envia nada. */
  attach(conn: Connection) {
    this.conns.set(conn.id, conn);
  }

  async connect(conn: Connection): Promise<void> {
    await this.init();
    const cached = this.membership.get(conn.userId);
    if (cached?.revoked) {
      conn.close(4003, 'access_revoked');
      return;
    }
    // O Worker acabou de validar a participação no Supabase ao emitir o ticket.
    this.membership.set(conn.userId, { role: conn.role, revoked: false, checkedAt: this.deps.clock.now() });
    this.conns.set(conn.id, conn);
    this.deps.logger.info('ws.connected', { userId: conn.userId, role: conn.role, connId: conn.id, conns: this.conns.size });
    conn.send({
      v: 1,
      type: 'welcome',
      campaignId: this.campaignId,
      userId: conn.userId,
      role: conn.role,
      connectionId: conn.id,
      serverSeq: this.meta.seq,
      lastPersistedSeq: this.meta.lastPersistedSeq,
    });
    this.broadcastPresence();
  }

  disconnect(connId: string) {
    const c = this.conns.get(connId);
    if (!c) return;
    this.conns.delete(connId);
    this.deps.logger.info('ws.disconnected', { userId: c.userId, connId, conns: this.conns.size });
    this.broadcastPresence();
  }

  private broadcastPresence() {
    const by = new Map<string, { userId: string; role: Role; connections: number }>();
    for (const c of this.conns.values()) {
      const e = by.get(c.userId) ?? { userId: c.userId, role: c.role, connections: 0 };
      e.connections++;
      by.set(c.userId, e);
    }
    this.broadcast({ v: 1, type: 'presence', members: [...by.values()] });
  }

  private broadcast(msg: ServerMessage, filter?: (c: Connection) => boolean) {
    for (const c of this.conns.values()) {
      if (filter && !filter(c)) continue;
      this.safeSend(c, msg);
    }
  }

  private safeSend(c: Connection, msg: ServerMessage) {
    try {
      c.send(msg);
    } catch (e) {
      this.deps.logger.warn('ws.send_failed', { connId: c.id, error: String(e) });
      this.conns.delete(c.id);
    }
  }

  /** Envia um evento respeitando a visibilidade: segredos viram 'tick' para jogadores. */
  private sendEvent(c: Connection, ev: CampaignEvent, durability: 'durable_local' | 'pending_db') {
    if (ev.visibility === 'master' && c.role !== 'master') this.safeSend(c, { v: 1, type: 'tick', seq: ev.seq });
    else this.safeSend(c, { v: 1, type: 'event', event: ev, durability });
  }

  // ------------------------------------------------------------------
  // Mensagens
  // ------------------------------------------------------------------

  async handleRaw(conn: Connection, raw: string | ArrayBuffer): Promise<void> {
    const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
    if (text.length > MAX_MESSAGE_BYTES) {
      this.safeSend(conn, { v: 1, type: 'error', code: 'invalid_message', message: 'mensagem muito grande' });
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      this.safeSend(conn, { v: 1, type: 'error', code: 'invalid_message', message: 'JSON inválido' });
      return;
    }
    if (typeof json === 'object' && json !== null && 'v' in json && (json as { v: unknown }).v !== 1) {
      this.safeSend(conn, { v: 1, type: 'error', code: 'unsupported_version', message: 'versão de protocolo não suportada' });
      return;
    }
    const parsed = ClientMessageSchema.safeParse(json);
    if (!parsed.success) {
      const actionId = (json as { actionId?: unknown })?.actionId;
      const message = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 300);
      if (typeof actionId === 'string') this.safeSend(conn, this.rejectAck(actionId, 'invalid_message', message, false));
      else this.safeSend(conn, { v: 1, type: 'error', code: 'invalid_message', message });
      return;
    }
    await this.init();
    await this.handle(conn, parsed.data);
  }

  private async handle(conn: Connection, msg: ClientMessage) {
    switch (msg.type) {
      case 'ping':
        this.safeSend(conn, { v: 1, type: 'pong', t: msg.t, serverTime: this.deps.clock.now() });
        return;
      case 'sync':
        await this.locked(() => this.handleSync(conn, msg.lastSeq));
        return;
      case 'reauth':
        await this.handleReauth(conn, msg.token);
        return;
      case 'action': {
        const ack = await this.handleAction(conn, msg.actionId, msg.campaignId, msg.action);
        this.safeSend(conn, ack);
        // a resposta sai antes de fechar as conexões do usuário revogado
        if (ack.code === 'access_revoked') this.revokeLocal(conn.userId);
        return;
      }
    }
  }

  private async handleReauth(conn: Connection, token: string) {
    try {
      const v = await this.deps.verifyToken(token);
      if (v.userId !== conn.userId) throw new Error('user mismatch');
      const m = await this.checkMembership(conn.userId, true);
      if (!m || m.revoked) {
        this.revokeLocal(conn.userId);
        return;
      }
      conn.authExp = v.exp;
      this.safeSend(conn, { v: 1, type: 'reauth_ok', expiresAt: v.exp });
    } catch (e) {
      this.deps.logger.warn('ws.reauth_failed', { userId: conn.userId, error: String(e) });
      this.safeSend(conn, { v: 1, type: 'error', code: 'auth_expired', message: 'token inválido' });
    }
  }

  private async handleSync(conn: Connection, lastSeq: number) {
    const seq = this.meta.seq;
    if (lastSeq === seq) {
      this.safeSend(conn, { v: 1, type: 'synced', seq, lastPersistedSeq: this.meta.lastPersistedSeq });
      return;
    }
    if (lastSeq > seq || seq - lastSeq > this.cfg.maxCatchUp) {
      // cliente divergente (à frente do servidor) ou muito atrasado: snapshot completo
      this.sendSnapshot(conn);
      return;
    }
    const evs = await this.deps.store.list<CampaignEvent>({ prefix: 'ev:', start: evKey(lastSeq + 1), end: evKey(seq + 1) });
    if (evs.size !== seq - lastSeq) {
      this.sendSnapshot(conn); // eventos já podados do armazenamento local
      return;
    }
    for (const ev of evs.values()) {
      const pending = this.meta.pendingCritical.some((p) => p.seq === ev.seq);
      this.sendEvent(conn, ev, pending ? 'pending_db' : 'durable_local');
    }
    this.safeSend(conn, { v: 1, type: 'synced', seq, lastPersistedSeq: this.meta.lastPersistedSeq });
  }

  private sendSnapshot(conn: Connection) {
    this.safeSend(conn, {
      v: 1,
      type: 'snapshot',
      seq: this.meta.seq,
      lastPersistedSeq: this.meta.lastPersistedSeq,
      state: viewFor(this.state, conn.role),
    });
  }

  private rejectAck(actionId: string, code: RejectCode, message: string, retryable: boolean): AckMessage {
    return { v: 1, type: 'ack', actionId, status: 'rejected', code, message, retryable };
  }

  /** Serializa operações que leem/alteram o estado (ordem total). */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async checkMembership(userId: string, force = false) {
    const now = this.deps.clock.now();
    const cached = this.membership.get(userId);
    if (cached && (cached.revoked || (!force && now - cached.checkedAt < this.cfg.membershipTtlMs))) return cached;
    try {
      const m = await withTimeout(this.deps.db.getMembership(this.campaignId, userId), this.cfg.dbTimeoutMs);
      const entry = m ? { role: m.role, revoked: m.revoked, checkedAt: now } : { role: 'player' as Role, revoked: true, checkedAt: now };
      this.membership.set(userId, entry);
      return entry;
    } catch (e) {
      // Banco fora do ar: mantém a última confirmação conhecida (revogações imediatas
      // continuam funcionando pelo endpoint /revoke, que fala direto com o DO).
      this.deps.logger.warn('membership.check_failed_using_cache', { userId, error: String(e) });
      return cached ?? null;
    }
  }

  private revokeLocal(userId: string) {
    const prev = this.membership.get(userId);
    this.membership.set(userId, { role: prev?.role ?? 'player', revoked: true, checkedAt: this.deps.clock.now() });
    let closed = 0;
    for (const c of [...this.conns.values()]) {
      if (c.userId !== userId) continue;
      this.safeSend(c, { v: 1, type: 'error', code: 'access_revoked', message: 'seu acesso a esta campanha foi revogado' });
      try {
        c.close(4003, 'access_revoked');
      } catch {
        /* já fechado */
      }
      this.conns.delete(c.id);
      closed++;
    }
    this.deps.logger.info('membership.revoked', { userId, closedConnections: closed });
    if (closed) this.broadcastPresence();
  }

  /** Chamado pelo Worker depois de gravar a revogação no Supabase. */
  async revokeUser(userId: string) {
    await this.init();
    this.revokeLocal(userId);
  }

  // ------------------------------------------------------------------
  // Ações
  // ------------------------------------------------------------------

  async handleAction(conn: Connection, actionId: string, campaignId: string, action: Action): Promise<AckMessage> {
    if (campaignId !== this.campaignId) return this.rejectAck(actionId, 'wrong_campaign', 'campanha incorreta', false);
    if (this.deps.clock.now() >= conn.authExp) {
      return this.rejectAck(actionId, 'auth_expired', 'sessão expirada; renove o token (reauth)', true);
    }
    const m = await this.checkMembership(conn.userId);
    if (!m || m.revoked) return this.rejectAck(actionId, 'access_revoked', 'acesso revogado', false);
    const principal = { userId: conn.userId, role: m.role };
    const hash = stableStringify(action);

    const dup = await this.findDuplicate(actionId, hash);
    if (dup) return dup;

    // Pré-verificação para ações críticas: o banco precisa estar acessível e sem
    // pendências antes de aceitar (consumir item raro, mudar Sequência, transferir artefato).
    const peek = this.decideWith(principal, action, true);
    if (peek.ok && peek.critical) {
      const healthy = await this.flushUntil(this.meta.seq);
      if (!healthy) {
        return this.rejectAck(
          actionId,
          'persistence_unavailable',
          'operação crítica exige confirmação do banco, que está indisponível agora; nada foi alterado',
          true,
        );
      }
    }

    const result = await this.locked(async () => {
      const again = await this.findDuplicate(actionId, hash);
      if (again) return { ack: again };
      let ownerIsMember: boolean | undefined;
      if (action.kind === 'character.create' && action.ownerId) {
        const om = await this.checkMembership(action.ownerId, true);
        ownerIsMember = !!om && !om.revoked;
      }
      const decision = this.decideWith(principal, action, false, ownerIsMember);
      if (!decision.ok) return { ack: this.rejectAck(actionId, decision.code, decision.message, false) };
      if (decision.critical && (this.meta.persistFailures > 0 || this.meta.lastPersistedSeq < this.meta.seq)) {
        return {
          ack: this.rejectAck(actionId, 'persistence_unavailable', 'banco indisponível para operação crítica; nada foi alterado', true),
        };
      }
      try {
        const ev = await this.commit(principal.userId, actionId, hash, decision);
        return { ev, critical: decision.critical };
      } catch (e) {
        this.deps.logger.error('action.commit_failed', { actionId, error: String(e) });
        return { ack: this.rejectAck(actionId, 'internal', 'falha ao gravar; nada foi alterado, tente novamente', true) };
      }
    });

    if ('ack' in result && result.ack) return result.ack;
    const ev = result.ev!;
    if (!result.critical) {
      await this.scheduleFlush(this.cfg.flushDelayMs);
      return { v: 1, type: 'ack', actionId, status: 'applied', seq: ev.seq };
    }
    const ok = await this.flushUntil(ev.seq);
    if (ok) return { v: 1, type: 'ack', actionId, status: 'committed', seq: ev.seq };
    return {
      v: 1,
      type: 'ack',
      actionId,
      status: 'pending',
      seq: ev.seq,
      message: 'aceita e reservada; aguardando confirmação do banco',
    };
  }

  private decideWith(principal: { userId: string; role: Role }, action: Action, peek: boolean, ownerIsMember?: boolean): Decision {
    return decide(
      { state: this.state, principal, ownerIsMember: peek ? true : ownerIsMember, newId: this.deps.newId },
      action,
    );
  }

  private async findDuplicate(actionId: string, hash: string): Promise<AckMessage | null> {
    const op = await this.deps.store.get<OpRecord>(opKey(actionId));
    if (!op) return null;
    if (op.hash !== hash) {
      return this.rejectAck(actionId, 'action_id_conflict', 'actionId já usado com outro conteúdo', false);
    }
    return { v: 1, type: 'ack', actionId, status: op.status, seq: op.seq, duplicate: true };
  }

  /** Grava o evento de forma atômica e durável no DO e só então distribui. */
  private async commit(actorId: string, actionId: string, hash: string, d: Extract<Decision, { ok: true }>) {
    const seq = this.meta.seq + 1;
    const ev = {
      ...d.event,
      v: 1,
      seq,
      eventId: this.deps.newId(),
      actionId,
      campaignId: this.campaignId,
      actorId,
      visibility: visibilityOf(d.event.type),
      ts: this.deps.clock.now(),
    } as CampaignEvent;
    const state = applyEvent(this.state, ev);
    const meta: Meta = {
      ...this.meta,
      seq,
      pendingCritical: d.critical ? [...this.meta.pendingCritical, { actionId, seq, actorId }] : this.meta.pendingCritical,
    };
    const op: OpRecord = { actionId, hash, seq, status: d.critical ? 'pending' : 'applied', critical: d.critical, actorId, ts: ev.ts };
    await this.deps.store.put({ meta, state, [evKey(seq)]: ev, [opKey(actionId)]: op });
    this.meta = meta;
    this.state = state;
    for (const c of this.conns.values()) this.sendEvent(c, ev, d.critical ? 'pending_db' : 'durable_local');
    return ev;
  }

  // ------------------------------------------------------------------
  // Outbox -> Supabase
  // ------------------------------------------------------------------

  private async scheduleFlush(delayMs: number) {
    try {
      await this.deps.scheduler.scheduleAt(this.deps.clock.now() + delayMs);
    } catch (e) {
      this.deps.logger.error('alarm.schedule_failed', { error: String(e) });
    }
  }

  /** Alarme durável: drena a fila de saída e reagenda com backoff se falhar. */
  async alarm(): Promise<void> {
    await this.init();
    if (this.meta.lastPersistedSeq < this.meta.seq) await this.flushUntil(this.meta.seq);
  }

  /** Tenta persistir até `target`. Retorna true se o banco confirmou tudo até lá. */
  async flushUntil(target: number): Promise<boolean> {
    for (let i = 0; i < 5 && this.meta.lastPersistedSeq < target; i++) {
      const ok = await this.flush();
      if (!ok) return false;
    }
    return this.meta.lastPersistedSeq >= target;
  }

  flush(): Promise<boolean> {
    if (!this.flushing) {
      this.flushing = this.doFlush().finally(() => {
        this.flushing = null;
      });
    }
    return this.flushing;
  }

  private buildBatch(events: CampaignEvent[], snap: SessionState, withCheckpoint: boolean): PersistBatch {
    const chars = new Set<string>();
    const items = new Set<string>();
    const masterNotes: PersistBatch['masterNotes'] = [];
    const log: PersistBatch['log'] = [];
    for (const ev of events) {
      switch (ev.type) {
        case 'character.created':
          chars.add(ev.payload.character.id);
          break;
        case 'character.updated':
        case 'character.sequence_changed':
          chars.add(ev.payload.characterId);
          break;
        case 'item.added':
          items.add(ev.payload.item.id);
          break;
        case 'item.consumed':
          items.add(ev.payload.itemId);
          break;
        case 'item.transferred':
          items.add(ev.payload.itemId);
          if (ev.payload.newItemId) items.add(ev.payload.newItemId);
          break;
        case 'log.added':
          log.push({ ...ev.payload.entry, seq: ev.seq });
          break;
        case 'master.note_added':
          masterNotes.push({ ...ev.payload.note, seq: ev.seq });
          break;
      }
    }
    const itemRows = [...items].map((id) => snap.items[id]).filter((x) => !!x);
    // itens de personagens referenciados também precisam existir no banco
    for (const it of itemRows) chars.add(it.characterId);
    return {
      campaignId: this.campaignId,
      events,
      characters: [...chars].map((id) => snap.characters[id]).filter((x) => !!x),
      items: itemRows,
      itemDeletes: [...items].filter((id) => !snap.items[id]).map((id) => ({ id, seq: snap.seq })),
      masterNotes,
      log,
      checkpoint: withCheckpoint ? { seq: snap.seq, state: snap } : null,
    };
  }

  private async doFlush(): Promise<boolean> {
    const { store, db, logger } = this.deps;
    const from = this.meta.lastPersistedSeq;
    const snap = this.state; // estado é imutável: esta referência é um snapshot consistente
    const to = snap.seq;
    if (to <= from) return true;
    const evMap = await store.list<CampaignEvent>({ prefix: 'ev:', start: evKey(from + 1), end: evKey(to + 1) });
    const events = [...evMap.values()];
    if (events.length !== to - from) {
      logger.error('outbox.missing_local_events', { from, to, found: events.length });
      await this.recordPersistFailure('eventos locais ausentes', to - from);
      return false;
    }
    const withCheckpoint = to - this.meta.lastCheckpointSeq >= this.cfg.checkpointEvery;
    const batch = this.buildBatch(events, snap, withCheckpoint);
    const started = this.deps.clock.now();
    try {
      const res = await withTimeout(db.persistBatch(batch), this.cfg.dbTimeoutMs);
      // o RPC só retorna sucesso se tudo até `to` está no banco (ou já estava)
      const persistedTo = to;
      const committed = this.meta.pendingCritical.filter((p) => p.seq <= persistedTo);
      const meta: Meta = {
        ...this.meta,
        lastPersistedSeq: Math.max(this.meta.lastPersistedSeq, persistedTo),
        lastCheckpointSeq: withCheckpoint ? to : this.meta.lastCheckpointSeq,
        persistFailures: 0,
        lastPersistError: null,
        pendingCritical: this.meta.pendingCritical.filter((p) => p.seq > persistedTo),
      };
      const entries: Record<string, unknown> = { meta };
      for (const p of committed) {
        const op = await store.get<OpRecord>(opKey(p.actionId));
        if (op) entries[opKey(p.actionId)] = { ...op, status: 'committed' };
      }
      const hadFailures = this.meta.persistFailures > 0;
      await store.put(entries);
      this.meta = meta;
      logger.info('outbox.persisted', { from: from + 1, to, events: events.length, checkpoint: withCheckpoint, ms: this.deps.clock.now() - started });
      this.broadcast({ v: 1, type: 'persisted', upToSeq: persistedTo });
      for (const p of committed) {
        this.broadcast({ v: 1, type: 'ack', actionId: p.actionId, status: 'committed', seq: p.seq }, (c) => c.userId === p.actorId);
      }
      if (hadFailures) this.broadcast({ v: 1, type: 'persist_status', ok: true, pendingEvents: this.meta.seq - this.meta.lastPersistedSeq });
      await this.prune();
      if (this.meta.lastPersistedSeq < this.meta.seq) await this.scheduleFlush(this.cfg.flushDelayMs);
      return true;
    } catch (e) {
      if (e instanceof PersistenceError && e.kind === 'gap' && typeof e.dbLastPersistedSeq === 'number' && e.dbLastPersistedSeq < from) {
        // O banco está atrás do que achávamos (ex.: restauração de backup). Reenvia a partir dele, se ainda tivermos os eventos.
        const oldest = await store.list<CampaignEvent>({ prefix: 'ev:', start: evKey(e.dbLastPersistedSeq + 1), limit: 1 });
        const first = [...oldest.values()][0];
        if (first && first.seq === e.dbLastPersistedSeq + 1) {
          logger.warn('outbox.rewind', { from, dbLast: e.dbLastPersistedSeq });
          this.meta = { ...this.meta, lastPersistedSeq: e.dbLastPersistedSeq };
          await store.put({ meta: this.meta });
        }
      }
      logger.error('outbox.persist_failed', {
        from: from + 1,
        to,
        kind: e instanceof PersistenceError ? e.kind : 'unknown',
        error: String(e),
        failures: this.meta.persistFailures + 1,
      });
      await this.recordPersistFailure(String(e), to - from);
      return false;
    }
  }

  private async recordPersistFailure(error: string, pending: number) {
    const failures = this.meta.persistFailures + 1;
    this.meta = { ...this.meta, persistFailures: failures, lastPersistError: error.slice(0, 500) };
    try {
      await this.deps.store.put({ meta: this.meta });
    } catch (e) {
      this.deps.logger.error('meta.save_failed', { error: String(e) });
    }
    const base = Math.min(this.cfg.maxBackoffMs, 1000 * 2 ** Math.min(failures - 1, 10));
    const delay = Math.floor(base / 2 + Math.random() * (base / 2));
    await this.scheduleFlush(delay);
    this.broadcast(
      { v: 1, type: 'persist_status', ok: false, pendingEvents: pending, error: 'banco indisponível; alterações guardadas no servidor da sessão e serão reenviadas' },
      (c) => c.role === 'master',
    );
  }

  /** Remove do armazenamento local eventos antigos JÁ persistidos no Supabase. */
  private async prune() {
    const cutoff = this.meta.lastPersistedSeq - this.cfg.retainEvents;
    if (cutoff <= 0) return;
    const old = await this.deps.store.list<CampaignEvent>({ prefix: 'ev:', end: evKey(cutoff + 1), limit: 60 });
    if (old.size === 0) return;
    const keys: string[] = [];
    for (const [k, ev] of old) {
      keys.push(k, opKey(ev.actionId));
    }
    await this.deps.store.delete(keys);
  }
}
