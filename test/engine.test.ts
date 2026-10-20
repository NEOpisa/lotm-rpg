// Testes do coordenador de sessão (SessionHub) com clientes reais (SessionClient),
// armazenamento durável simulado e Supabase = PostgreSQL real (PGlite) + migrações.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ActionInput } from '../src/shared/protocol';
import { applyEvent, emptyState, replay, type CampaignEvent, type Role } from '../src/shared/state';
import { SessionClient } from '../src/web/realtime/client';
import type { SessionHub } from '../src/worker/engine/hub';
import { FakeClock, MemorySocket, MemoryStore, flushTimers, makeHub, until } from './support/memory';
import { createFakeSupabase, seedCampaign, type FakeSupabase } from './support/supabase-fake';

interface Ctx {
  sb: FakeSupabase;
  seed: Awaited<ReturnType<typeof seedCampaign>>;
  store: MemoryStore;
  clock: FakeClock;
  hub: SessionHub;
  tokens: Map<string, { userId: string; exp: number }>;
  clients: SessionClient[];
  sockets: Map<SessionClient, MemorySocket>;
  restart(opts?: { wipeStore?: boolean }): Promise<void>;
  client(userId: string, role: Role, authExp?: number): Promise<SessionClient>;
}

let ctx: Ctx;

async function setup(players = 4, config = {}): Promise<Ctx> {
  const sb = await createFakeSupabase();
  const seed = await seedCampaign(sb, players);
  const store = new MemoryStore();
  const clock = new FakeClock();
  const tokens = new Map<string, { userId: string; exp: number }>();
  const c: Ctx = {
    sb,
    seed,
    store,
    clock,
    tokens,
    hub: makeHub(seed.campaignId, store, sb, clock, config, tokens).hub,
    clients: [],
    sockets: new Map(),
    async restart(opts) {
      // Simula reinício/eviction do Durable Object: memória perdida, ctx.storage preservado
      for (const s of c.sockets.values()) s.drop();
      if (opts?.wipeStore) c.store = new MemoryStore();
      c.hub = makeHub(seed.campaignId, c.store, sb, clock, config, tokens).hub;
    },
    async client(userId, role, authExp = clock.t + 3600_000) {
      const cl = new SessionClient({
        campaignId: seed.campaignId,
        random: () => 0, // reconexão imediata nos testes (o atraso real usa jitter)
        openSocket: async () => {
          const s = new MemorySocket(c.hub, userId, role, authExp);
          c.sockets.set(cl, s);
          setTimeout(() => void s.open(), 0);
          return s;
        },
        getToken: async () => {
          const t = `tok-${userId}-${clock.t}`;
          tokens.set(t, { userId, exp: clock.t + 3600_000 });
          return t;
        },
      });
      c.clients.push(cl);
      cl.start();
      await until(() => cl.status === 'live', 3000, `client ${userId} live`);
      return cl;
    },
  };
  return c;
}

const sameStates = (cs: SessionClient[]) => {
  const pub = (c: SessionClient) => JSON.stringify({ ...c.state, masterNotes: [] });
  return cs.every((c) => pub(c) === pub(cs[0]!));
};

async function createChar(master: SessionClient, ownerId: string | null, name = 'Klein') {
  const id = crypto.randomUUID();
  const ack = await master.perform({ kind: 'character.create', characterId: id, ownerId, name, pathway: 'Vidente', maxHp: 12, maxSanity: 10 });
  expect(ack.status).toBe('applied');
  return id;
}

afterEach(() => {
  for (const c of ctx?.clients ?? []) c.stop();
});

describe('sincronização em tempo real (Durable Object / SessionHub)', () => {
  beforeEach(async () => {
    ctx = await setup();
  });

  it('1) dois ou mais clientes recebem as mesmas alterações públicas', async () => {
    const { seed } = ctx;
    const m = await ctx.client(seed.masterId, 'master');
    const p0 = await ctx.client(seed.playerIds[0]!, 'player');
    const p1 = await ctx.client(seed.playerIds[1]!, 'player');
    const charId = await createChar(m, seed.playerIds[0]!);
    const ack = await p0.perform({ kind: 'character.update', characterId: charId, changes: { hp: 5 } });
    expect(ack.status).toBe('applied');
    await p1.perform({ kind: 'log.add', body: 'Pista: carta com selo de Hornacis' });
    await until(() => [m, p0, p1].every((c) => c.seq === 3));
    expect(sameStates([m, p0, p1])).toBe(true);
    expect(p1.state.characters[charId]!.hp).toBe(5);
    expect(p0.state.log[0]!.body).toContain('Hornacis');
  });

  it('2) jogador não altera a ficha de outro jogador (nem faz ações de mestre)', async () => {
    const { seed } = ctx;
    const m = await ctx.client(seed.masterId, 'master');
    const p1 = await ctx.client(seed.playerIds[1]!, 'player');
    const charOfP0 = await createChar(m, seed.playerIds[0]!);
    await until(() => p1.seq === 1);
    const r1 = await p1.perform({ kind: 'character.update', characterId: charOfP0, changes: { hp: 0 } });
    expect(r1).toMatchObject({ status: 'rejected', code: 'forbidden' });
    const r2 = await p1.perform({ kind: 'character.set_sequence', characterId: charOfP0, sequence: 5 });
    expect(r2).toMatchObject({ status: 'rejected', code: 'forbidden' });
    const charOfP1 = await createChar(m, seed.playerIds[1]!, 'Audrey');
    const r3 = await p1.perform({ kind: 'item.add', characterId: charOfP1, itemId: crypto.randomUUID(), name: 'Poção', quantity: 1, rarity: 'rare' });
    expect(r3).toMatchObject({ status: 'rejected', code: 'forbidden' });
    const r4 = await p1.perform({ kind: 'character.update', characterId: charOfP1, changes: { maxHp: 999 } });
    expect(r4).toMatchObject({ status: 'rejected', code: 'forbidden' });
    // dados inválidos também são barrados no servidor
    const r5 = await p1.perform({ kind: 'character.update', characterId: charOfP1, changes: { hp: 50 } });
    expect(r5).toMatchObject({ status: 'rejected', code: 'invalid_state' });
    expect(ctx.hub.debugState.characters[charOfP0]!.hp).toBe(12);
    expect(ctx.hub.currentSeq).toBe(2);
  });

  it('3) segredos do mestre nunca são enviados a jogadores', async () => {
    const { seed } = ctx;
    const SECRET = 'O-Sr-Azik-e-um-anjo-SEGREDO-123';
    const m = await ctx.client(seed.masterId, 'master');
    const p0 = await ctx.client(seed.playerIds[0]!, 'player');
    await m.perform({ kind: 'master.note', body: SECRET });
    await m.perform({ kind: 'log.add', body: 'nota pública' });
    await until(() => p0.seq === 2 && m.seq === 2);
    // jogador que entra depois recebe catch-up e snapshot filtrados
    const late = await ctx.client(seed.playerIds[2]!, 'player');
    late.stop();
    const fresh = new SessionClient({
      campaignId: seed.campaignId,
      openSocket: async () => {
        const s = new MemorySocket(ctx.hub, seed.playerIds[3]!, 'player', ctx.clock.t + 3600_000);
        ctx.sockets.set(fresh, s);
        setTimeout(() => void s.open(), 0);
        return s;
      },
    });
    ctx.clients.push(fresh);
    fresh.state = { ...fresh.state, seq: 0 };
    fresh.start();
    await until(() => fresh.status === 'live' && fresh.seq === 2);
    // força snapshot também
    ctx.sockets.get(p0)!.conn.send({ v: 1, type: 'snapshot', seq: 2, lastPersistedSeq: 0, state: (await import('../src/shared/state')).viewFor(ctx.hub.debugState, 'player') });

    for (const [cl, sock] of ctx.sockets) {
      const wire = JSON.stringify(sock.received);
      if (cl === m) expect(wire).toContain(SECRET);
      else expect(wire).not.toContain(SECRET);
    }
    expect(m.state.masterNotes).toHaveLength(1);
    expect(p0.state.masterNotes).toHaveLength(0);
    // no banco, jogadores também não leem
    await ctx.hub.alarm();
    expect(await ctx.sb.asUser(seed.playerIds[0]!, `select * from public.master_notes`)).toHaveLength(0);
  });

  it('4) repetir uma operação (mesmo actionId) não duplica efeitos', async () => {
    const { seed } = ctx;
    const m = await ctx.client(seed.masterId, 'master');
    const p0 = await ctx.client(seed.playerIds[0]!, 'player');
    const charId = await createChar(m, seed.playerIds[0]!);
    const itemId = crypto.randomUUID();
    await m.perform({ kind: 'item.add', characterId: charId, itemId, name: 'Pão', quantity: 3, rarity: 'common' });
    const actionId = crypto.randomUUID();
    const consume: ActionInput = { kind: 'item.consume', itemId, quantity: 1 };
    const a1 = await p0.perform(consume, actionId);
    const a2 = await p0.perform(consume, actionId); // reenvio (ex.: timeout)
    // reenvio "cru" pelo socket também
    ctx.sockets.get(p0)!.send(JSON.stringify({ v: 1, type: 'action', actionId, campaignId: seed.campaignId, action: consume }));
    await flushTimers(20);
    expect(a1.status).toBe('applied');
    expect(a2).toMatchObject({ status: 'applied', duplicate: true, seq: a1.seq });
    expect(ctx.hub.debugState.items[itemId]!.quantity).toBe(2);
    // mesmo actionId com conteúdo diferente é recusado
    const a3 = await p0.perform({ kind: 'item.consume', itemId, quantity: 2 }, actionId);
    expect(a3).toMatchObject({ status: 'rejected', code: 'action_id_conflict' });
    // e o banco também não duplica quando a resposta do commit se perde
    ctx.sb.dropResponses = 1;
    expect(await ctx.hub.flushUntil(ctx.hub.currentSeq)).toBe(false);
    expect(await ctx.hub.flushUntil(ctx.hub.currentSeq)).toBe(true);
    const rows = await ctx.sb.asService(`select seq from public.campaign_events where campaign_id = $1`, [seed.campaignId]);
    expect(rows).toHaveLength(ctx.hub.currentSeq);
    const [it] = await ctx.sb.asService<{ quantity: number }>(`select quantity from public.items where id = $1`, [itemId]);
    expect(it!.quantity).toBe(2);
  });

  it('5) eventos são aplicados na ordem correta (mesmo chegando fora de ordem)', async () => {
    const { seed } = ctx;
    const m = await ctx.client(seed.masterId, 'master');
    const charId = await createChar(m, null);
    // servidor: ações concorrentes recebem seq estritamente crescente e contíguo
    await Promise.all(Array.from({ length: 10 }, (_, i) => m.perform({ kind: 'character.update', characterId: charId, changes: { hp: i } })));
    const evs = [...(await ctx.store.list<CampaignEvent>({ prefix: 'ev:' })).values()];
    expect(evs.map((e) => e.seq)).toEqual(Array.from({ length: 11 }, (_, i) => i + 1));
    // cliente: recebe 4, 3, 2 (fora de ordem) e só aplica quando contíguo
    const base = emptyState(seed.campaignId);
    const viewer = new SessionClient({ campaignId: seed.campaignId, openSocket: async () => { throw new Error('offline'); } });
    const e = evs.slice(0, 4);
    viewer.onMessage(JSON.stringify({ v: 1, type: 'event', event: e[0], durability: 'durable_local' }));
    viewer.onMessage(JSON.stringify({ v: 1, type: 'event', event: e[3], durability: 'durable_local' }));
    viewer.onMessage(JSON.stringify({ v: 1, type: 'event', event: e[2], durability: 'durable_local' }));
    expect(viewer.seq).toBe(1); // aguardando o 2
    viewer.onMessage(JSON.stringify({ v: 1, type: 'event', event: e[1], durability: 'durable_local' }));
    expect(viewer.seq).toBe(4);
    viewer.onMessage(JSON.stringify({ v: 1, type: 'event', event: e[1], durability: 'durable_local' })); // duplicado: ignorado
    expect(viewer.state).toEqual(e.reduce(applyEvent, base));
    expect(() => applyEvent(base, e[2]!)).toThrow(/out_of_order/);
  });

  it('6) cliente reconectado recupera as alterações perdidas', async () => {
    const { seed } = ctx;
    const m = await ctx.client(seed.masterId, 'master');
    const p0 = await ctx.client(seed.playerIds[0]!, 'player');
    const charId = await createChar(m, seed.playerIds[0]!);
    await until(() => p0.seq === 1);
    ctx.sockets.get(p0)!.dropIncoming = true; // mensagens se perdem...
    await m.perform({ kind: 'character.update', characterId: charId, changes: { hp: 3 } });
    await m.perform({ kind: 'log.add', body: 'perdido 1' });
    ctx.sockets.get(p0)!.drop(); // ...e a conexão cai
    await m.perform({ kind: 'log.add', body: 'perdido 2' });
    await until(() => p0.status === 'live' && p0.seq === 4, 3000, 'p0 recovered');
    expect(sameStates([m, p0])).toBe(true);
    // ação enviada sem confirmação durante a queda é reenviada com o mesmo actionId
    const s = ctx.sockets.get(p0)!;
    s.dropIncoming = true;
    const pending = p0.perform({ kind: 'character.update', characterId: charId, changes: { hp: 7 } });
    await flushTimers(20);
    s.drop();
    const ack = await pending;
    expect(ack.status).toBe('applied');
    expect(ctx.hub.debugState.characters[charId]!.hp).toBe(7);
    expect(ctx.hub.currentSeq).toBe(5); // não duplicou
  });

  it('7) estado é recuperado após reinício do coordenador da sessão', async () => {
    const { seed } = ctx;
    const m = await ctx.client(seed.masterId, 'master');
    const p0 = await ctx.client(seed.playerIds[0]!, 'player');
    const charId = await createChar(m, seed.playerIds[0]!);
    await p0.perform({ kind: 'character.update', characterId: charId, changes: { hp: 4, publicNotes: 'ferido' } });
    const before = JSON.stringify(ctx.hub.debugState);
    await ctx.restart(); // DO reinicia/hiberna: memória perdida, storage durável mantido
    await until(() => ctx.hub.debugState !== undefined && ctx.sockets.get(p0)!.readyState === 1 && p0.status === 'live', 3000, 'reconnect after restart');
    expect(JSON.stringify(ctx.hub.debugState)).toBe(before);
    const ack = await p0.perform({ kind: 'character.update', characterId: charId, changes: { hp: 6 } });
    expect(ack).toMatchObject({ status: 'applied', seq: 3 });
    await until(() => m.seq === 3);
    expect(sameStates([m, p0])).toBe(true);
  });

  it('8) falha do Supabase não causa perda silenciosa de operações aceitas', async () => {
    const { seed, sb } = ctx;
    const m = await ctx.client(seed.masterId, 'master');
    const p0 = await ctx.client(seed.playerIds[0]!, 'player');
    const charId = await createChar(m, seed.playerIds[0]!);
    const rareId = crypto.randomUUID();
    await m.perform({ kind: 'item.add', characterId: charId, itemId: rareId, name: 'Poção de Vidente', quantity: 1, rarity: 'rare' });
    await ctx.hub.alarm();
    expect(ctx.hub.lastPersistedSeq).toBe(2);

    sb.down = true;
    const acks = [];
    for (let i = 0; i < 5; i++) acks.push(await p0.perform({ kind: 'log.add', body: `durante a queda ${i}` }));
    expect(acks.every((a) => a.status === 'applied')).toBe(true); // reversível: aceito com durabilidade local
    // crítica: não é aceita sem banco (nada muda; pode tentar de novo)
    const crit = await p0.perform({ kind: 'item.consume', itemId: rareId, quantity: 1 });
    expect(crit).toMatchObject({ status: 'rejected', code: 'persistence_unavailable', retryable: true });
    expect(ctx.hub.debugState.items[rareId]).toBeDefined();
    await ctx.hub.alarm(); // retry falha
    expect(ctx.hub.debugMeta.persistFailures).toBeGreaterThan(0);
    expect(ctx.sockets.get(m)!.received.some((x) => x.type === 'persist_status' && !x.ok)).toBe(true);

    await ctx.restart(); // e o DO ainda reinicia durante a queda
    sb.down = false;
    await ctx.hub.alarm(); // alarme durável dispara após o reinício
    expect(ctx.hub.lastPersistedSeq).toBe(7);
    const rows = await sb.asService<{ seq: number }>(`select seq from public.campaign_events where campaign_id = $1 order by seq`, [seed.campaignId]);
    expect(rows.map((r) => Number(r.seq))).toEqual([1, 2, 3, 4, 5, 6, 7]);

    // agora a crítica passa e só é "committed" após o banco confirmar
    await until(() => p0.status === 'live');
    const ok = await p0.perform({ kind: 'item.consume', itemId: rareId, quantity: 1 });
    expect(ok).toMatchObject({ status: 'committed', seq: 8 });
    expect(await sb.asService(`select * from public.items where id = $1`, [rareId])).toHaveLength(0);

    // resposta perdida após commit: fica 'pending' e vira 'committed' depois (sem duplicar)
    const s2 = crypto.randomUUID();
    const c2 = await createChar(m, null, 'NPC');
    await ctx.hub.alarm();
    sb.dropResponses = 1;
    const pend = await m.perform({ kind: 'character.set_sequence', characterId: c2, sequence: 8 }, s2);
    expect(pend.status).toBe('pending');
    await ctx.hub.alarm();
    await until(() => m.pending.get(s2) === undefined, 2000, 'committed ack');
    expect(ctx.sockets.get(m)!.received.some((x) => x.type === 'ack' && x.actionId === s2 && x.status === 'committed')).toBe(true);
  });

  it('9) checkpoint + eventos posteriores reproduzem o estado correto', async () => {
    const { seed, sb } = ctx;
    const m = await ctx.client(seed.masterId, 'master');
    const charId = await createChar(m, seed.playerIds[0]!);
    for (let i = 0; i < 6; i++) await m.perform({ kind: 'character.update', characterId: charId, changes: { hp: i } });
    await ctx.hub.alarm(); // seq 7 => checkpoint (checkpointEvery=5)
    const itemId = crypto.randomUUID();
    await m.perform({ kind: 'item.add', characterId: charId, itemId, name: 'Revólver', quantity: 1, rarity: 'common' });
    await m.perform({ kind: 'master.note', body: 'segredo', characterId: charId });
    await m.perform({ kind: 'character.update', characterId: charId, changes: { sanity: 3 } });
    await ctx.hub.alarm();
    const [cp] = await sb.asService<{ seq: number }>(`select seq from public.session_checkpoints where campaign_id = $1`, [seed.campaignId]);
    expect(Number(cp!.seq)).toBe(7);
    const original = ctx.hub.debugState;
    // perda total do armazenamento local: reconstrução a partir do Supabase
    await ctx.restart({ wipeStore: true });
    await ctx.hub.init();
    expect(ctx.hub.debugState).toEqual(original);
    // e o mesmo resultado aplicando manualmente checkpoint + eventos
    const evs = [...(await ctx.store.list<CampaignEvent>({ prefix: 'ev:' })).values()].filter((e) => e.seq > 7);
    const cpState = (await sb.asService<{ state: typeof original }>(`select state from public.session_checkpoints where campaign_id = $1`, [seed.campaignId]))[0]!.state;
    expect(replay(cpState, evs)).toEqual(original);
  });

  it('10) expiração ou revogação de acesso impede novas operações', async () => {
    const { seed, sb, clock } = ctx;
    const m = await ctx.client(seed.masterId, 'master');
    const p0 = await ctx.client(seed.playerIds[0]!, 'player', clock.t + 1000);
    const p1 = await ctx.client(seed.playerIds[1]!, 'player');
    clock.t += 5000; // token de p0 expirou
    const conn = ctx.sockets.get(p0)!.conn;
    const expired = await ctx.hub.handleAction(conn, crypto.randomUUID(), seed.campaignId, { kind: 'log.add', body: 'x' });
    expect(expired).toMatchObject({ status: 'rejected', code: 'auth_expired' });
    // o cliente renova o token automaticamente (reauth) e reenvia
    const ok = await p0.perform({ kind: 'log.add', body: 'depois do reauth' });
    expect(ok.status).toBe('applied');

    // revogação imediata (endpoint do mestre -> banco -> DO)
    await sb.asService(`select public.revoke_member($1, $2)`, [seed.campaignId, seed.playerIds[0]]);
    await ctx.hub.revokeUser(seed.playerIds[0]!);
    await until(() => p0.status === 'revoked');
    const denied = await ctx.hub.handleAction(conn, crypto.randomUUID(), seed.campaignId, { kind: 'log.add', body: 'y' });
    expect(denied).toMatchObject({ status: 'rejected', code: 'access_revoked' });

    // revogação feita só no banco é detectada na revalidação periódica
    await sb.asService(`select public.revoke_member($1, $2)`, [seed.campaignId, seed.playerIds[1]]);
    clock.t += 61_000;
    const r = await p1.perform({ kind: 'log.add', body: 'z' });
    expect(r).toMatchObject({ status: 'rejected', code: 'access_revoked' });
    await until(() => p1.status === 'revoked');
    expect(ctx.hub.debugState.log.map((l) => l.body)).toEqual(['depois do reauth']);
    void m;
  });
});

describe('integração: cinco clientes simultâneos na mesma campanha', () => {
  it('mestre + 4 jogadores convergem para o mesmo estado e tudo é persistido', async () => {
    ctx = await setup(4);
    const { seed } = ctx;
    const m = await ctx.client(seed.masterId, 'master');
    const players = await Promise.all(seed.playerIds.map((p) => ctx.client(p, 'player')));
    const all = [m, ...players];
    expect(ctx.sockets.get(m)!.received.filter((x) => x.type === 'presence').at(-1)).toMatchObject({ members: expect.arrayContaining([]) });
    const chars = [];
    for (const p of seed.playerIds) chars.push(await createChar(m, p, `PJ ${p.slice(0, 4)}`));
    await until(() => all.every((c) => c.seq === 4));
    // todos agem ao mesmo tempo
    const acks = await Promise.all(
      players.flatMap((p, i) =>
        Array.from({ length: 10 }, (_, k) =>
          k % 2 === 0
            ? p.perform({ kind: 'character.update', characterId: chars[i]!, changes: { hp: k } })
            : p.perform({ kind: 'log.add', body: `jogador ${i} pista ${k}` }),
        ),
      ).concat(Array.from({ length: 5 }, (_, k) => m.perform({ kind: 'master.note', body: `segredo ${k}` }))),
    );
    expect(acks.every((a) => a.status === 'applied')).toBe(true);
    const total = 4 + 40 + 5;
    await until(() => all.every((c) => c.seq === total), 5000, 'all converge');
    expect(sameStates(all)).toBe(true);
    expect(m.state.masterNotes).toHaveLength(5);
    expect(players.every((p) => p.state.masterNotes.length === 0)).toBe(true);
    const last = ctx.sockets.get(m)!.received.filter((x) => x.type === 'presence').at(-1);
    expect(last && last.type === 'presence' && last.members.length).toBe(5);
    await ctx.hub.alarm();
    expect(ctx.hub.lastPersistedSeq).toBe(total);
    const n = await ctx.sb.asService(`select 1 from public.campaign_events where campaign_id = $1`, [seed.campaignId]);
    expect(n).toHaveLength(total);
  });
});
