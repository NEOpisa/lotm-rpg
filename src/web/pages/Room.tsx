import { useEffect, useMemo, useState, useSyncExternalStore, type FormEvent } from 'react';
import type { Session } from '@supabase/supabase-js';
import type { AckMessage, ActionInput } from '../../shared/protocol';
import type { Character, Item, Rarity } from '../../shared/state';
import { api, createSessionClient, getSupabase } from '../api';
import type { SessionClient } from '../realtime/client';

interface Member {
  user_id: string;
  role: 'master' | 'player';
  revoked_at: string | null;
  profiles: { display_name: string } | null;
}

function useClient(campaignId: string) {
  const client = useMemo(() => createSessionClient(campaignId), [campaignId]);
  useEffect(() => {
    client.start();
    return () => client.stop();
  }, [client]);
  // re-render a cada mudança do cliente
  const version = useSyncExternalStore(
    (cb) => client.subscribe(cb),
    () => `${client.status}:${client.seq}:${client.lastPersistedSeq}:${client.pending.size}:${client.presence.length}:${client.persistWarning}`,
  );
  return { client, version };
}

const STATUS_LABEL: Record<string, string> = {
  idle: 'iniciando',
  connecting: 'conectando…',
  syncing: 'sincronizando…',
  live: 'ao vivo',
  reconnecting: 'reconectando…',
  revoked: 'acesso revogado',
  stopped: 'desconectado',
};

export function RoomPage({ campaignId, session }: { campaignId: string; session: Session }) {
  const { client } = useClient(campaignId);
  const [members, setMembers] = useState<Member[]>([]);
  const [campaign, setCampaign] = useState<{ name: string; invite_code: string } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const me = session.user.id;
  const isMaster = client.role === 'master';
  const s = client.state;

  useEffect(() => {
    void (async () => {
      const sb = await getSupabase();
      const [c, m] = await Promise.all([
        sb.from('campaigns').select('name, invite_code').eq('id', campaignId).single(),
        sb.from('campaign_members').select('user_id, role, revoked_at, profiles(display_name)').eq('campaign_id', campaignId),
      ]);
      if (c.data) setCampaign(c.data);
      if (m.data) setMembers(m.data as unknown as Member[]);
    })();
  }, [campaignId]);

  const nameOf = (uid: string | null) => members.find((m) => m.user_id === uid)?.profiles?.display_name || (uid ? uid.slice(0, 8) : '—');

  async function act(action: ActionInput) {
    const ack: AckMessage = await client.perform(action);
    if (ack.status === 'rejected') setToast(`Recusado: ${ack.message ?? ack.code}`);
    else if (ack.status === 'pending') setToast('Operação crítica reservada — aguardando confirmação do banco.');
    return ack;
  }

  const chars = Object.values(s.characters).sort((a, b) => a.name.localeCompare(b.name));
  const itemsOf = (cid: string) => Object.values(s.items).filter((i) => i.characterId === cid);
  const unsaved = client.seq - client.lastPersistedSeq;

  return (
    <main className="page">
      <header className="bar">
        <a href="#/" className="ghost">←</a>
        <h1>{campaign?.name ?? 'Campanha'}</h1>
        <span className={`pill ${client.status}`}>{STATUS_LABEL[client.status]}</span>
      </header>
      <div className="meta muted">
        {isMaster ? 'Mestre' : 'Jogador'} · evento #{client.seq} ·{' '}
        {unsaved > 0 ? `${unsaved} alteração(ões) aguardando o banco` : 'tudo salvo'}
        {client.persistWarning && <span className="warn"> · {client.persistWarning}</span>}
        {isMaster && campaign && <> · convite: <code>{campaign.invite_code}</code></>}
      </div>
      {toast && (
        <p className="notice" onClick={() => setToast(null)}>
          {toast}
        </p>
      )}

      <section>
        <h2>Presentes</h2>
        <ul className="chips">
          {client.presence.map((p) => (
            <li key={p.userId}>
              {nameOf(p.userId)} {p.role === 'master' && '★'} {p.connections > 1 && `(${p.connections} dispositivos)`}
            </li>
          ))}
        </ul>
      </section>

      <section>
        <h2>Personagens</h2>
        <div className="cards">
          {chars.map((c) => (
            <CharacterCard
              key={c.id}
              c={c}
              items={itemsOf(c.id)}
              others={chars.filter((o) => o.id !== c.id)}
              ownerName={nameOf(c.ownerId)}
              canEdit={isMaster || c.ownerId === me}
              isMaster={isMaster}
              act={act}
            />
          ))}
          {chars.length === 0 && <p className="muted">Nenhum personagem.</p>}
        </div>
      </section>

      {isMaster && <MasterPanel client={client} members={members} chars={chars} act={act} nameOf={nameOf} campaignId={campaignId} onToast={setToast} />}

      <section>
        <h2>Registro de investigação</h2>
        <ul className="log">
          {s.log.map((l) => (
            <li key={l.id}>
              <b>{nameOf(l.authorId)}:</b> {l.body}
            </li>
          ))}
        </ul>
        <TextForm placeholder="Nova pista ou anotação pública" onSubmit={(body) => act({ kind: 'log.add', body })} />
      </section>
    </main>
  );
}

function CharacterCard(props: {
  c: Character;
  items: Item[];
  others: Character[];
  ownerName: string;
  canEdit: boolean;
  isMaster: boolean;
  act: (a: ActionInput) => Promise<AckMessage>;
}) {
  const { c, items, canEdit, isMaster, act } = props;
  const upd = (changes: { hp?: number; sanity?: number }) => act({ kind: 'character.update', characterId: c.id, changes, expectedVersion: c.version });
  return (
    <article className="card char">
      <h3>
        {c.name} <small className="muted">— {c.pathway || 'sem Trilha'} · Sequência {c.sequence}</small>
      </h3>
      <p className="muted">Jogador: {props.ownerName}</p>
      <Stat label="PV" value={c.hp} max={c.maxHp} canEdit={canEdit} onChange={(hp) => upd({ hp })} />
      <Stat label="Sanidade" value={c.sanity} max={c.maxSanity} canEdit={canEdit} onChange={(sanity) => upd({ sanity })} />
      {Object.keys(c.attributes).length > 0 && (
        <p className="attrs">
          {Object.entries(c.attributes).map(([k, v]) => (
            <span key={k}>
              {k} {v}
            </span>
          ))}
        </p>
      )}
      <h4>Inventário</h4>
      <ul className="inv">
        {items.map((it) => (
          <li key={it.id} className={it.rarity}>
            {it.name} ×{it.quantity} {it.rarity !== 'common' && <em>({it.rarity === 'rare' ? 'raro' : 'artefato'})</em>}
            {canEdit && (
              <>
                <button className="small" onClick={() => act({ kind: 'item.consume', itemId: it.id, quantity: 1 })}>usar</button>
                {props.others.length > 0 && (
                  <select
                    className="small"
                    value=""
                    onChange={(e) => e.target.value && act({ kind: 'item.transfer', itemId: it.id, toCharacterId: e.target.value, quantity: 1 })}
                  >
                    <option value="">dar →</option>
                    {props.others.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.name}
                      </option>
                    ))}
                  </select>
                )}
              </>
            )}
          </li>
        ))}
      </ul>
      {canEdit && <AddItem characterId={c.id} allowRare={isMaster} act={act} />}
    </article>
  );
}

function Stat({ label, value, max, canEdit, onChange }: { label: string; value: number; max: number; canEdit: boolean; onChange: (v: number) => void }) {
  return (
    <div className="stat">
      <span>{label}</span>
      {canEdit && <button className="small" onClick={() => onChange(Math.max(0, value - 1))} disabled={value <= 0}>−</button>}
      <meter min={0} max={max} value={value} />
      <b>
        {value}/{max}
      </b>
      {canEdit && <button className="small" onClick={() => onChange(Math.min(max, value + 1))} disabled={value >= max}>+</button>}
    </div>
  );
}

function AddItem({ characterId, allowRare, act }: { characterId: string; allowRare: boolean; act: (a: ActionInput) => Promise<AckMessage> }) {
  const [name, setName] = useState('');
  const [rarity, setRarity] = useState<Rarity>('common');
  return (
    <form
      className="row"
      onSubmit={async (e) => {
        e.preventDefault();
        const ack = await act({ kind: 'item.add', characterId, itemId: crypto.randomUUID(), name, quantity: 1, rarity });
        if (ack.status !== 'rejected') setName('');
      }}
    >
      <input placeholder="Novo item" value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} />
      {allowRare && (
        <select value={rarity} onChange={(e) => setRarity(e.target.value as Rarity)}>
          <option value="common">comum</option>
          <option value="rare">raro</option>
          <option value="artifact">artefato</option>
        </select>
      )}
      <button className="small">+</button>
    </form>
  );
}

function TextForm({ placeholder, onSubmit }: { placeholder: string; onSubmit: (v: string) => Promise<AckMessage> }) {
  const [v, setV] = useState('');
  return (
    <form
      className="row"
      onSubmit={async (e: FormEvent) => {
        e.preventDefault();
        const ack = await onSubmit(v);
        if (ack.status !== 'rejected') setV('');
      }}
    >
      <input placeholder={placeholder} value={v} onChange={(e) => setV(e.target.value)} required />
      <button className="small">Enviar</button>
    </form>
  );
}

function MasterPanel(props: {
  client: SessionClient;
  members: Member[];
  chars: Character[];
  campaignId: string;
  act: (a: ActionInput) => Promise<AckMessage>;
  nameOf: (uid: string | null) => string;
  onToast: (s: string) => void;
}) {
  const { client, members, chars, act } = props;
  const [name, setName] = useState('');
  const [pathway, setPathway] = useState('');
  const [owner, setOwner] = useState('');
  const [hp, setHp] = useState(10);
  const players = members.filter((m) => m.role === 'player' && !m.revoked_at);

  return (
    <section className="master">
      <h2>Painel do mestre</h2>
      <form
        className="card"
        onSubmit={async (e) => {
          e.preventDefault();
          const ack = await act({
            kind: 'character.create',
            characterId: crypto.randomUUID(),
            ownerId: owner || null,
            name,
            pathway,
            maxHp: hp,
            maxSanity: 10,
          });
          if (ack.status !== 'rejected') setName('');
        }}
      >
        <h3>Novo personagem</h3>
        <input placeholder="Nome" value={name} onChange={(e) => setName(e.target.value)} required />
        <input placeholder="Trilha (ex.: Vidente)" value={pathway} onChange={(e) => setPathway(e.target.value)} />
        <label>
          PV máx. <input type="number" min={1} max={999} value={hp} onChange={(e) => setHp(Number(e.target.value))} />
        </label>
        <select value={owner} onChange={(e) => setOwner(e.target.value)}>
          <option value="">PNJ (sem jogador)</option>
          {players.map((p) => (
            <option key={p.user_id} value={p.user_id}>
              {props.nameOf(p.user_id)}
            </option>
          ))}
        </select>
        <button>Criar</button>
      </form>

      <div className="card">
        <h3>Sequência (operação crítica)</h3>
        {chars.map((c) => (
          <div className="row" key={c.id}>
            <span>{c.name}</span>
            <select
              value={c.sequence}
              onChange={(e) => act({ kind: 'character.set_sequence', characterId: c.id, sequence: Number(e.target.value), expectedVersion: c.version })}
            >
              {[9, 8, 7, 6, 5, 4, 3, 2, 1, 0].map((n) => (
                <option key={n} value={n}>
                  Sequência {n}
                </option>
              ))}
            </select>
          </div>
        ))}
      </div>

      <div className="card secret">
        <h3>Notas secretas (só você recebe)</h3>
        <ul>
          {client.state.masterNotes.map((n) => (
            <li key={n.id}>{n.body}</li>
          ))}
        </ul>
        <TextForm placeholder="Segredo da trama" onSubmit={(body) => act({ kind: 'master.note', body, characterId: null })} />
      </div>

      <div className="card">
        <h3>Participantes</h3>
        <ul>
          {players.map((p) => (
            <li key={p.user_id} className="row">
              {props.nameOf(p.user_id)}
              <button
                className="small danger"
                onClick={async () => {
                  if (!confirm('Revogar o acesso deste jogador?')) return;
                  try {
                    await api(`/api/campaigns/${props.campaignId}/members/${p.user_id}/revoke`, { method: 'POST' });
                    props.onToast('Acesso revogado.');
                  } catch (e) {
                    props.onToast(String((e as Error).message));
                  }
                }}
              >
                revogar
              </button>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
