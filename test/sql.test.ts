// Testes das migrações (PostgreSQL real via PGlite): RLS, RPCs, idempotência.
import { beforeAll, describe, expect, it } from 'vitest';
import { createFakeSupabase, seedCampaign, type FakeSupabase } from './support/supabase-fake';

const ev = (cid: string, seq: number, extra: Record<string, unknown> = {}) => ({
  v: 1,
  seq,
  eventId: crypto.randomUUID(),
  actionId: crypto.randomUUID(),
  campaignId: cid,
  actorId: null,
  type: 'log.added',
  visibility: 'all',
  payload: {},
  ts: Date.now(),
  ...extra,
});

describe('migrações Supabase', () => {
  let sb: FakeSupabase;
  let seed: Awaited<ReturnType<typeof seedCampaign>>;
  let outsider: string;

  beforeAll(async () => {
    sb = await createFakeSupabase();
    seed = await seedCampaign(sb, 2);
    outsider = await sb.createUser('fora@test.dev');
  });

  it('cria perfil ao cadastrar e mestre como participante ao criar campanha', async () => {
    const members = await sb.asService<{ user_id: string; role: string }>(
      `select user_id, role from public.campaign_members where campaign_id = $1 order by role`,
      [seed.campaignId],
    );
    expect(members.find((m) => m.role === 'master')?.user_id).toBe(seed.masterId);
    expect(members.filter((m) => m.role === 'player')).toHaveLength(2);
  });

  it('não participante não vê a campanha nem seus dados', async () => {
    expect(await sb.asUser(outsider, `select * from public.campaigns`)).toHaveLength(0);
    expect(await sb.asUser(outsider, `select * from public.campaign_members`)).toHaveLength(0);
  });

  it('anon não acessa nada', async () => {
    await expect(sb.pg.transaction(async (tx) => {
      await tx.exec('set local role anon');
      await tx.query('select * from public.campaigns');
    })).rejects.toThrow(/permission denied/);
  });

  it('jogadores não escrevem fichas diretamente (só o servidor)', async () => {
    await expect(
      sb.asUser(seed.playerIds[0]!, `insert into public.characters (id, campaign_id, name, hp, max_hp, sanity, max_sanity, updated_seq)
        values (gen_random_uuid(), $1, 'x', 1, 1, 1, 1, 1)`, [seed.campaignId]),
    ).rejects.toThrow(/permission denied/);
  });

  it('jogadores não podem chamar RPCs de servidor', async () => {
    await expect(sb.asUser(seed.playerIds[0]!, `select public.load_session($1)`, [seed.campaignId])).rejects.toThrow(/permission denied/);
    await expect(
      sb.asUser(seed.playerIds[0]!, `select public.revoke_member($1, $2)`, [seed.campaignId, seed.playerIds[1]]),
    ).rejects.toThrow(/permission denied/);
  });

  it('persist_session_batch é idempotente, ordenado e protege contra dados antigos', async () => {
    const cid = seed.campaignId;
    const charId = crypto.randomUUID();
    const char = (hp: number, updatedSeq: number) => ({
      id: charId, ownerId: seed.playerIds[0], name: 'Klein', pathway: 'Vidente', sequence: 9, attributes: { int: 5 },
      hp, maxHp: 10, sanity: 10, maxSanity: 10, publicNotes: '', version: updatedSeq, updatedSeq,
    });
    const e1 = ev(cid, 1, { type: 'character.created' });
    const e2 = ev(cid, 2);
    const call = (events: unknown[], characters: unknown[]) =>
      sb.asService<{ r: { last_persisted_seq: number } }>(
        `select public.persist_session_batch(p_campaign_id => $1, p_events => $2, p_characters => $3) as r`,
        [cid, JSON.stringify(events), JSON.stringify(characters)],
      );
    expect((await call([e1, e2], [char(7, 2)]))[0]!.r.last_persisted_seq).toBe(2);
    // reenvio (ex.: timeout) não duplica
    expect((await call([e1, e2], [char(7, 2)]))[0]!.r.last_persisted_seq).toBe(2);
    expect(await sb.asService(`select * from public.campaign_events where campaign_id = $1`, [cid])).toHaveLength(2);
    // lacuna é rejeitada
    await expect(call([ev(cid, 5)], [])).rejects.toThrow(/seq_gap/);
    // projeção antiga não sobrescreve a mais nova
    await call([ev(cid, 3)], [char(3, 1)]);
    const [row] = await sb.asService<{ hp: number }>(`select hp from public.characters where id = $1`, [charId]);
    expect(row!.hp).toBe(7);
  });

  it('eventos secretos e notas do mestre: só o mestre lê', async () => {
    const cid = seed.campaignId;
    const noteId = crypto.randomUUID();
    await sb.asService(
      `select public.persist_session_batch(p_campaign_id => $1, p_events => $2, p_master_notes => $3)`,
      [cid, JSON.stringify([ev(cid, 4, { type: 'master.note_added', visibility: 'master' })]), JSON.stringify([{ id: noteId, characterId: null, body: 'O culto está no porão', seq: 4 }])],
    );
    const player = seed.playerIds[0]!;
    expect(await sb.asUser(player, `select * from public.master_notes`)).toHaveLength(0);
    expect(await sb.asUser(player, `select * from public.campaign_events where visibility = 'master'`)).toHaveLength(0);
    expect(await sb.asUser(seed.masterId, `select * from public.master_notes`)).toHaveLength(1);
    expect(await sb.asUser(player, `select * from public.session_checkpoints`).catch((e) => String(e))).toMatch(/permission denied/);
  });

  it('load_session devolve checkpoint + eventos posteriores', async () => {
    const [r] = await sb.asService<{ r: { events: { seq: number }[]; last_persisted_seq: number } }>(
      `select public.load_session($1) as r`, [seed.campaignId],
    );
    expect(r!.r.last_persisted_seq).toBe(4);
    expect(r!.r.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
  });

  it('revogação impede novo join e remove acesso de leitura', async () => {
    const p = seed.playerIds[1]!;
    await sb.asService(`select public.revoke_member($1, $2)`, [seed.campaignId, p]);
    expect(await sb.asUser(p, `select * from public.campaigns`)).toHaveLength(0);
    await expect(sb.asUser(p, `select public.join_campaign($1)`, [seed.inviteCode])).rejects.toThrow(/access_revoked/);
  });
});
